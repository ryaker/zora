import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { undoJob, realUndoEnv } from '../../../src/security/job-undo.js';
import { buildReversal, realReversalEnv, sha256Hex, parseSimpleMv } from '../../../src/security/reversal.js';
import { formatUndo } from '../../../src/cli/job-commands.js';
import { AuditLogHook } from '../../../src/hooks/built-in/audit-log.js';
import { resultLooksFailed } from '../../../src/hooks/built-in/reversal-settle.js';
import type { AuditEntry } from '../../../src/security/security-types.js';
import type { Reversal } from '../../../src/security/reversal.js';

const JOB = 'job-1';
const allow = async () => ({ allowed: true });
let n = 0;
let dir: string;

function applied(reversal: Reversal, id: string, ts: number): AuditEntry {
  return { entryId: `e${++n}`, jobId: JOB, eventType: 'grant_applied', timestamp: new Date(ts).toISOString(), provider: 'policy-engine', toolName: 'Write', parameters: { action: 'x', grantId: 'g', detail: 'd', reversal: { ...reversal, reversalId: id } }, result: {}, previousHash: '', hash: '' };
}
function result(id: string, applied: boolean, ts: number, commit?: string): AuditEntry {
  return { entryId: `e${++n}`, jobId: JOB, eventType: 'grant_result', timestamp: new Date(ts).toISOString(), provider: 'policy-engine', toolName: 'Write', parameters: { reversalId: id, applied, ...(commit ? { commit } : {}) }, result: {}, previousHash: '', hash: '' };
}
const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();

beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'undo-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

describe('file create', () => {
  it('dry run lists will-undo and changes nothing; apply deletes', async () => {
    const f = path.join(dir, 'a.txt'); await fs.writeFile(f, 'hi');
    const es = [applied({ kind: 'file_create', path: f, sha256: sha256Hex('hi') }, 'r1', 1), result('r1', true, 2)];
    const env = realUndoEnv(allow);
    expect((await undoJob(es, JOB, env, false))[0]!.status).toBe('will-undo');
    await expect(fs.access(f)).resolves.toBeUndefined();
    expect((await undoJob(es, JOB, env, true))[0]!.status).toBe('undone');
    await expect(fs.access(f)).rejects.toThrow();
  });
  it('a file changed since creation is blocked, named, and the rest carry on', async () => {
    const a = path.join(dir, 'a.txt'); const b = path.join(dir, 'b.txt');
    await fs.writeFile(a, 'owner edited'); await fs.writeFile(b, 'b');
    const es = [
      applied({ kind: 'file_create', path: a, sha256: sha256Hex('a') }, 'r1', 1), result('r1', true, 1),
      applied({ kind: 'file_create', path: b, sha256: sha256Hex('b') }, 'r2', 2), result('r2', true, 2),
    ];
    const out = await undoJob(es, JOB, realUndoEnv(allow), true);
    expect(out.map(i => i.status)).toEqual(['undone', 'blocked']); // newest first
    expect(out[1]!.target).toBe(a);
    expect(out[1]!.reason).toMatch(/changed/);
    expect(await fs.readFile(a, 'utf8')).toBe('owner edited');
  });
  it('applied:false skips the item', async () => {
    const f = path.join(dir, 'a.txt'); await fs.writeFile(f, 'hi');
    const es = [applied({ kind: 'file_create', path: f, sha256: sha256Hex('hi') }, 'r1', 1), result('r1', false, 2)];
    const out = await undoJob(es, JOB, realUndoEnv(allow), true);
    expect(out[0]!.status).toBe('not-reversible');
    await expect(fs.access(f)).resolves.toBeUndefined();
  });
  it('an inverse denied by the policy is reported once, not retried', async () => {
    const f = path.join(dir, 'a.txt'); await fs.writeFile(f, 'hi');
    let calls = 0;
    const env = realUndoEnv(async () => { calls++; return { allowed: false, reason: 'rm not allowed' }; });
    const out = await undoJob([applied({ kind: 'file_create', path: f, sha256: sha256Hex('hi') }, 'r1', 1), result('r1', true, 2)], JOB, env, true);
    expect(out[0]).toMatchObject({ status: 'denied', reason: 'rm not allowed' });
    expect(calls).toBe(1);
    await expect(fs.access(f)).resolves.toBeUndefined();
  });
});

describe('file move', () => {
  it('moves back when untouched; blocks when destination changed or source re-taken', async () => {
    const from = path.join(dir, 'src.txt'); const to = path.join(dir, 'dst.txt');
    await fs.writeFile(to, 'x');
    const rec: Reversal = { kind: 'file_move', from, to, sha256: sha256Hex('x') };
    const ok = await undoJob([applied(rec, 'r1', 1), result('r1', true, 2)], JOB, realUndoEnv(allow), true);
    expect(ok[0]!.status).toBe('undone');
    expect(await fs.readFile(from, 'utf8')).toBe('x');

    await fs.writeFile(to, 'changed'); await fs.rm(from);
    expect((await undoJob([applied(rec, 'r2', 1), result('r2', true, 2)], JOB, realUndoEnv(allow), true))[0]).toMatchObject({ status: 'blocked' });
    await fs.writeFile(to, 'x'); await fs.writeFile(from, 'new owner');
    const taken = await undoJob([applied(rec, 'r3', 1), result('r3', true, 2)], JOB, realUndoEnv(allow), true);
    expect(taken[0]!.reason).toMatch(/taken again/);
    expect(await fs.readFile(from, 'utf8')).toBe('new owner');
  });
});

describe('git commit', () => {
  beforeEach(() => {
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
  });
  const commit = async (name: string, body: string) => { await fs.writeFile(path.join(dir, name), body); git('add', '-A'); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };

  it('reverts only recorded commits, newest first, and leaves others alone', async () => {
    const base0 = await commit('base', '0');
    const mine1 = await commit('m1', '1');
    const theirsSha = await commit('theirs', '2'); // not recorded by the job
    const mine2 = await commit('m2', '3');
    const rec = (head: string): Reversal => ({ kind: 'git_commit', repo: dir, baseHead: head });
    const es = [
      applied(rec(base0), 'r1', 1), result('r1', true, 2, mine1),
      applied(rec(theirsSha), 'r2', 3), result('r2', true, 4, mine2),
    ];
    const out = await undoJob(es, JOB, realUndoEnv(allow), true);
    expect(out.map(i => i.status)).toEqual(['undone', 'undone']);
    await expect(fs.access(path.join(dir, 'm1'))).rejects.toThrow();
    await expect(fs.access(path.join(dir, 'm2'))).rejects.toThrow();
    await expect(fs.access(path.join(dir, 'theirs'))).resolves.toBeUndefined();
    expect(git('log', '--format=%s')).toMatch(/Revert "m2"/);
  });
  it('a conflicting revert is aborted, reported skipped, and the tree is untouched', async () => {
    const v1 = await commit('f', 'v1');
    const mine = await commit('f', 'v2');
    await commit('f', 'v3'); // reverting v2 now conflicts
    const before = git('rev-parse', 'HEAD');
    const out = await undoJob([applied({ kind: 'git_commit', repo: dir, baseHead: v1 }, 'r1', 1), result('r1', true, 2, mine)], JOB, realUndoEnv(allow), true);
    expect(out[0]!.status).toBe('skipped');
    expect(git('rev-parse', 'HEAD')).toBe(before);
    expect(git('status', '--porcelain')).toBe('');
    await expect(fs.access(path.join(dir, '.git', 'REVERT_HEAD'))).rejects.toThrow();
  });
  it('a commit no longer in HEAD history is blocked; a missing sha is not-reversible', async () => {
    await commit('base', '0');
    git('checkout', '-q', '-b', 'side'); const off = await commit('side', 's'); git('checkout', '-q', 'main');
    const rec: Reversal = { kind: 'git_commit', repo: dir, baseHead: 'x' };
    const out = await undoJob([applied(rec, 'r1', 1), result('r1', true, 2, off), applied(rec, 'r2', 3), result('r2', true, 4)], JOB, realUndoEnv(allow), false);
    expect(out.map(i => i.status)).toEqual(['not-reversible', 'blocked']);
  });
  it('a recorded sha equal to baseHead (a no-op commit) is blocked and never reverted', async () => {
    await commit('older', '0'); const head = await commit('base', '1');
    const out = await undoJob([applied({ kind: 'git_commit', repo: dir, baseHead: head }, 'r1', 1), result('r1', true, 2, head)], JOB, realUndoEnv(allow), true);
    expect(out[0]!.status).toBe('blocked');
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('log', '--format=%s')).not.toMatch(/Revert/);
  });
  it('a recorded sha whose parent is not baseHead is blocked', async () => {
    const b0 = await commit('base', '0'); await commit('x1', '1'); const mine = await commit('x2', '2');
    const out = await undoJob([applied({ kind: 'git_commit', repo: dir, baseHead: b0 }, 'r1', 1), result('r1', true, 2, mine)], JOB, realUndoEnv(allow), true);
    expect(out[0]!.status).toBe('blocked');
  });
  it('a denied git inverse is reported, not retried, and nothing runs', async () => {
    const b0 = await commit('base', '0'); const mine = await commit('m', '1');
    let calls = 0;
    const out = await undoJob([applied({ kind: 'git_commit', repo: dir, baseHead: b0 }, 'r1', 1), result('r1', true, 2, mine)], JOB, realUndoEnv(async () => { calls++; return { allowed: false, reason: 'no' }; }), true);
    expect(out[0]!.status).toBe('denied'); expect(calls).toBe(1);
    expect(git('rev-parse', 'HEAD')).toBe(mine);
  });
});

describe('dry run output', () => {
  it('lists will-undo, blocked with reason, and not-reversible', async () => {
    const f = path.join(dir, 'a'); await fs.writeFile(f, 'z');
    const es = [
      applied({ kind: 'not_reversible', reason: 'sends are never undone' }, 'r0', 1),
      applied({ kind: 'file_create', path: f, sha256: sha256Hex('other') }, 'r1', 2),
    ];
    const text = formatUndo(await undoJob(es, JOB, realUndoEnv(allow), false), false).join('\n');
    expect(text).toMatch(/blocked .*file_create/);
    expect(text).toMatch(/not-reversible/);
    expect(formatUndo([], false)[0]).toMatch(/No reversible/);
  });
  it('ignores other jobs and entries without a reversal', async () => {
    const e = applied({ kind: 'file_create', path: '/x', sha256: 'h' }, 'r1', 1); e.jobId = 'other';
    const old = applied({ kind: 'file_create', path: '/x', sha256: 'h' }, 'r2', 1); delete (old.parameters as Record<string, unknown>)['reversal'];
    expect(await undoJob([e, old], JOB, realUndoEnv(allow), true)).toEqual([]);
  });
});

describe('buildReversal (recorded before the action runs)', () => {
  const env = () => realReversalEnv(dir);
  it('write of a new file records path + content hash; overwrite is not reversible', async () => {
    const r = await buildReversal('write_file', 'Write', { file_path: 'n.txt', content: 'hello' }, env());
    expect(r).toEqual({ kind: 'file_create', path: path.join(dir, 'n.txt'), sha256: sha256Hex('hello') });
    await fs.writeFile(path.join(dir, 'n.txt'), 'old');
    expect((await buildReversal('write_file', 'Write', { file_path: 'n.txt', content: 'hello' }, env())).kind).toBe('not_reversible');
  });
  it('plain mv of a file is recorded; compound, dir, and existing-destination are not', async () => {
    await fs.writeFile(path.join(dir, 'a'), 'A');
    expect(await buildReversal('shell_exec', 'Bash', { command: 'mv a b' }, env())).toMatchObject({ kind: 'file_move', sha256: sha256Hex('A') });
    expect((await buildReversal('shell_exec', 'Bash', { command: 'mv a b; rm c' }, env())).kind).toBe('not_reversible');
    await fs.mkdir(path.join(dir, 'd'));
    expect((await buildReversal('shell_exec', 'Bash', { command: 'mv d e' }, env())).kind).toBe('not_reversible');
    await fs.writeFile(path.join(dir, 'b'), 'B');
    expect((await buildReversal('shell_exec', 'Bash', { command: 'mv a b' }, env())).kind).toBe('not_reversible');
    expect(parseSimpleMv('mv -f a b')).toBeNull();
  });
  it('git commit records HEAD; amend, push and edits are not reversible', async () => {
    const e = { ...env(), gitHead: async () => 'abc' };
    expect(await buildReversal('git_operation', 'Bash', { command: 'git commit -m x' }, e)).toEqual({ kind: 'git_commit', repo: dir, baseHead: 'abc' });
    expect((await buildReversal('git_operation', 'Bash', { command: 'git commit --amend' }, e)).kind).toBe('not_reversible');
    expect((await buildReversal('edit_file', 'Edit', { file_path: 'x' }, e)).kind).toBe('not_reversible');
    expect((await buildReversal('send_message', 'send', {}, e)).kind).toBe('not_reversible');
  });
});

describe('AuditLogHook settles reversals', () => {
  it('detects failures; passes the verdict on; a throwing settler never changes the outcome', async () => {
    expect(resultLooksFailed({ isError: true })).toBe(true);
    expect(resultLooksFailed('Error: nope')).toBe(true);
    expect(resultLooksFailed('ok')).toBe(false);
    const calls: boolean[] = [];
    const hook = new AuditLogHook(path.join(dir, 'audit.jsonl'), async (_t, _a, failed) => { calls.push(failed); throw new Error('boom'); });
    expect((await hook.run({ jobId: 'j', tool: 'Write', arguments: {}, result: { isError: true } })).allow).toBe(true);
    expect(calls).toEqual([true]);
  });
});

import { vi } from 'vitest';
import { PolicyEngine } from '../../../src/security/policy-engine.js';
import type { ZoraPolicy } from '../../../src/types.js';

describe('PolicyEngine records the reversal before the action and settles after (#310)', () => {
  const policy = (): ZoraPolicy => ({
    filesystem: { allowed_paths: [dir], denied_paths: [], resolve_symlinks: true, follow_symlinks: false },
    shell: { mode: 'allowlist', allowed_commands: [], denied_commands: [], split_chained_commands: true, max_execution_time: '1m' },
    actions: { reversible: [], irreversible: [], always_flag: ['write_file'] },
    network: { allowed_domains: [], denied_domains: [], max_request_size: '10mb' },
  });
  const signal = new AbortController().signal;

  it('writes grant_applied with a reversal (hash of the content), then grant_result with applied:false on failure', async () => {
    const engine = new PolicyEngine(policy());
    const log = vi.fn(async () => ({}));
    engine.setFlagCallback(async () => false);
    engine.setAuditLogger({ log } as never);
    const target = path.join(dir, 'new.txt');
    const input = { file_path: target, content: 'hello' };
    const res = await engine.createCanUseTool(() => [{ id: 'g', action: 'write_file' }])('Write', input, { signal });
    expect(res.behavior).toBe('allow');
    const first = log.mock.calls[0]![0] as { eventType: string; parameters: { reversal: { kind: string; sha256: string; reversalId: string } } };
    expect(first.eventType).toBe('grant_applied');
    expect(first.parameters.reversal).toMatchObject({ kind: 'file_create', sha256: sha256Hex('hello') });
    await expect(fs.access(target)).rejects.toThrow(); // recorded before the action ran

    await engine.settleReversal('Write', input, true);
    const second = log.mock.calls[1]![0] as { eventType: string; parameters: Record<string, unknown> };
    expect(second.eventType).toBe('grant_result');
    expect(second.parameters).toMatchObject({ reversalId: first.parameters.reversal.reversalId, applied: false });
    await engine.settleReversal('Write', input, false); // already settled: no second entry
    expect(log).toHaveBeenCalledTimes(2);
  });
});

describe('grant entries carry the originating job id, not the boot session id (#344)', () => {
  it('grant_applied and grant_result use the job id passed to createCanUseTool', async () => {
    const engine = new PolicyEngine({
      filesystem: { allowed_paths: [dir], denied_paths: [], resolve_symlinks: true, follow_symlinks: false },
      shell: { mode: 'allowlist', allowed_commands: [], denied_commands: [], split_chained_commands: true, max_execution_time: '1m' },
      actions: { reversible: [], irreversible: [], always_flag: ['write_file'] },
      network: { allowed_domains: [], denied_domains: [], max_request_size: '10mb' },
    } as ZoraPolicy);
    const log = vi.fn(async () => ({}));
    engine.setAuditLogger({ log } as never);
    engine.startSession('session_boot');
    const input = { file_path: path.join(dir, 'j.txt'), content: 'x' };
    const g = () => [{ id: 'g', action: 'write_file' }];
    const res = await engine.createCanUseTool(g, undefined, 'job_A')('Write', input, { signal: new AbortController().signal });
    expect(res.behavior).toBe('allow');
    await engine.settleReversal('Write', input, false);
    const calls = log.mock.calls.map(c => c[0] as { jobId: string; eventType: string });
    expect(calls.filter(c => c.eventType === 'grant_applied' || c.eventType === 'grant_result').map(c => c.jobId)).toEqual(['job_A', 'job_A']);
  });
});

describe('settleReversal does not record a commit that did nothing (#310)', () => {
  it('nothing staged: git commit fails to move HEAD, so no commit sha is recorded', async () => {
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(dir, 'a'), '1'); git('add', '-A'); git('commit', '-qm', 'a');
    const policy: ZoraPolicy = {
      filesystem: { allowed_paths: [dir], denied_paths: [], resolve_symlinks: true, follow_symlinks: false },
      shell: { mode: 'allowlist', allowed_commands: ['git'], denied_commands: [], split_chained_commands: true, max_execution_time: '1m' },
      actions: { reversible: [], irreversible: [], always_flag: ['git_operation'] },
      network: { allowed_domains: [], denied_domains: [], max_request_size: '10mb' },
    };
    const engine = new PolicyEngine(policy);
    const log = vi.fn(async () => ({}));
    engine.setFlagCallback(async () => false);
    engine.setAuditLogger({ log } as never);
    const spy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const input = { command: 'git commit -m nothing' };
      const res = await engine.createCanUseTool(() => [{ id: 'g', action: 'git_operation' }])('Bash', input, { signal: new AbortController().signal });
      expect(res.behavior).toBe('allow');
      try { git('commit', '-m', 'nothing'); } catch { /* nothing to commit: exit 1, tool result would not look failed to the hook */ }
      await engine.settleReversal('Bash', input, false);
    } finally { spy.mockRestore(); }
    const settle = log.mock.calls.map(c => c[0] as { eventType: string; parameters: Record<string, unknown> }).find(e => e.eventType === 'grant_result');
    expect(settle).toBeDefined();
    expect(settle!.parameters['commit']).toBeUndefined();
  });
});

describe('round 2 (#344)', () => {
  it('a missing grant_result is blocked as "outcome not recorded", never undone', async () => {
    const f = path.join(dir, 'a.txt'); await fs.writeFile(f, 'hi');
    const out = await undoJob([applied({ kind: 'file_create', path: f, sha256: sha256Hex('hi') }, 'r1', 1)], JOB, realUndoEnv(allow), true);
    expect(out[0]).toMatchObject({ status: 'blocked', reason: 'outcome not recorded' });
    await expect(fs.access(f)).resolves.toBeUndefined();
  });
  it('one item throwing does not stop the rest', async () => {
    const a = path.join(dir, 'a.txt'); const b = path.join(dir, 'b.txt');
    await fs.writeFile(a, 'a'); await fs.writeFile(b, 'b');
    const env = { ...realUndoEnv(allow), hashFile: async (p: string) => { if (p === b) throw new Error('EACCES'); return sha256Hex('a'); } };
    const es = [
      applied({ kind: 'file_create', path: a, sha256: sha256Hex('a') }, 'r1', 1), result('r1', true, 1),
      applied({ kind: 'file_create', path: b, sha256: sha256Hex('b') }, 'r2', 2), result('r2', true, 2),
    ];
    const out = await undoJob(es, JOB, env, true);
    expect(out.map(i => i.status)).toEqual(['failed', 'undone']);
  });
  it('only the requested job is undone', async () => {
    const a = path.join(dir, 'a.txt'); const b = path.join(dir, 'b.txt');
    await fs.writeFile(a, 'a'); await fs.writeFile(b, 'b');
    const other = (e: AuditEntry): AuditEntry => ({ ...e, jobId: 'job-2' });
    const es = [
      applied({ kind: 'file_create', path: a, sha256: sha256Hex('a') }, 'r1', 1), result('r1', true, 1),
      other(applied({ kind: 'file_create', path: b, sha256: sha256Hex('b') }, 'r2', 2)), other(result('r2', true, 2)),
    ];
    const out = await undoJob(es, JOB, realUndoEnv(allow), true);
    expect(out).toHaveLength(1);
    await expect(fs.access(a)).rejects.toThrow();
    await expect(fs.access(b)).resolves.toBeUndefined();
  });
  it('a revert already in progress is left untouched, never aborted', async () => {
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
    const c = async (body: string) => { await fs.writeFile(path.join(dir, 'f'), body); git('add', '-A'); git('commit', '-qm', body); return git('rev-parse', 'HEAD'); };
    const v1 = await c('v1'); const v2 = await c('v2'); await c('v3');
    try { git('revert', '--no-edit', v2); } catch { /* conflicts, leaving REVERT_HEAD: the owner's revert */ }
    await expect(fs.access(path.join(dir, '.git', 'REVERT_HEAD'))).resolves.toBeUndefined();
    const out = await undoJob([applied({ kind: 'git_commit', repo: dir, baseHead: v1 }, 'r1', 1), result('r1', true, 2, v2)], JOB, realUndoEnv(allow), true);
    expect(out[0]!.status).toBe('skipped');
    expect(out[0]!.reason).toMatch(/in progress/);
    await expect(fs.access(path.join(dir, '.git', 'REVERT_HEAD'))).resolves.toBeUndefined();
  });
});

describe('ordering (#345)', () => {
  it('entries with equal timestamps undo in reverse append order', async () => {
    const a = path.join(dir, 'a'); const b = path.join(dir, 'b'); const c = path.join(dir, 'c');
    await fs.writeFile(c, 'x');
    const h = sha256Hex('x');
    const es = [
      applied({ kind: 'file_move', from: a, to: b, sha256: h }, 'r1', 5), result('r1', true, 5),
      applied({ kind: 'file_move', from: b, to: c, sha256: h }, 'r2', 5), result('r2', true, 5),
    ];
    const out = await undoJob(es, JOB, realUndoEnv(allow), true);
    expect(out.map(i => i.status)).toEqual(['undone', 'undone']);
    expect(await fs.readFile(a, 'utf8')).toBe('x');
  });
});

describe('git revert authorises every touched path (#347)', () => {
  it('denies the revert when the commit touched a path policy forbids, though the repo root is allowed', async () => {
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(dir, 'base'), '0'); git('add', '-A'); git('commit', '-qm', 'base');
    const baseHead = git('rev-parse', 'HEAD');
    await fs.mkdir(path.join(dir, 'private')); await fs.writeFile(path.join(dir, 'private', 'data'), 's');
    git('add', '-A'); git('commit', '-qm', 'c'); const sha = git('rev-parse', 'HEAD');
    const seen: string[][] = [];
    const env = realUndoEnv(async (_c, paths) => { seen.push(paths); return paths.some(p => p.includes(path.sep + 'private' + path.sep)) ? { allowed: false, reason: 'private is denied' } : { allowed: true }; });
    const out = await undoJob([applied({ kind: 'git_commit', repo: dir, baseHead }, 'r1', 1), result('r1', true, 2, sha)], JOB, env, true);
    expect(out[0]).toMatchObject({ status: 'denied', reason: 'private is denied' });
    expect(seen[0]).toContain(path.join(dir, 'private', 'data'));
    expect(git('rev-parse', 'HEAD')).toBe(sha); // nothing reverted
  });
});

describe('dry run simulates planned file state (#346)', () => {
  it('create a, then move a->b: dry run and apply report the same statuses', async () => {
    const a = path.join(dir, 'a'); const b = path.join(dir, 'b');
    await fs.writeFile(b, 'x'); // the job created a, then moved it to b
    const h = sha256Hex('x');
    const es = [
      applied({ kind: 'file_create', path: a, sha256: h }, 'r1', 1), result('r1', true, 1),
      applied({ kind: 'file_move', from: a, to: b, sha256: h }, 'r2', 2), result('r2', true, 2),
    ];
    const dry = await undoJob(es, JOB, realUndoEnv(allow), false);
    await expect(fs.readFile(b, 'utf8')).resolves.toBe('x'); // dry run touched nothing
    await expect(fs.access(a)).rejects.toThrow();
    const real = await undoJob(es, JOB, realUndoEnv(allow), true);
    expect(dry.map(i => i.status)).toEqual(['will-undo', 'will-undo']);
    expect(real.map(i => i.status)).toEqual(['undone', 'undone']);
    await expect(fs.access(a)).rejects.toThrow();
    await expect(fs.access(b)).rejects.toThrow();
  });
});
