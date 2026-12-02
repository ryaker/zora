/**
 * `zora-agent job undo` engine (#310).
 *
 * Reads a job's `grant_applied` entries (each carrying a `reversal` written
 * before the action ran) and the later `grant_result` entries, and plans or
 * performs the inverses, newest first.
 *
 * Rules (reviewer-approved on #310):
 *  - Only reversals this job recorded. Nothing is inferred from the file system.
 *  - A file that changed since the job wrote/moved it blocks that item (named in
 *    the output); the rest carry on. There is no --force.
 *  - Git: revert one commit at a time, newest first, only while it is still an
 *    ancestor of HEAD. A conflicting revert is aborted and reported as skipped.
 *    Never reset, force or push.
 *  - Every inverse is authorised through the policy first. A denial is reported
 *    and never retried; undo can only stay within what policy already allows.
 *  - An entry whose action failed (`grant_result` applied:false) is skipped.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { AuditEntry } from './security-types.js';
import { gitOut, sha256Hex, ownCommit } from './reversal.js';
import type { Reversal } from './reversal.js';

export type UndoStatus =
  | 'will-undo'       // dry run: would be undone
  | 'undone'
  | 'blocked'         // state changed since the job; left alone
  | 'not-reversible'
  | 'denied'          // inverse refused by policy; not retried
  | 'skipped'         // e.g. git revert conflict, aborted
  | 'failed';

export interface UndoItem {
  entryId: string;
  kind: string;
  target: string;
  status: UndoStatus;
  reason?: string;
}

export interface UndoEnv {
  /** Content hash of a file, or null when it does not exist (or is not a regular file). */
  hashFile(p: string): Promise<string | null>;
  exists(p: string): Promise<boolean>;
  move(from: string, to: string): Promise<void>;
  remove(p: string): Promise<void>;
  git(repo: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Policy check for one inverse. `command` is the shell form; `paths` are every path it touches. */
  authorize(command: string, paths: string[]): Promise<{ allowed: boolean; reason?: string }>;
}

export const realUndoEnv = (
  authorize: UndoEnv['authorize'],
): UndoEnv => ({
  hashFile: async (p) => {
    const st = await fs.stat(p).catch(() => null);
    if (!st?.isFile()) return null;
    return sha256Hex(await fs.readFile(p));
  },
  exists: async (p) => fs.access(p).then(() => true, () => false),
  move: (a, b) => fs.rename(a, b),
  remove: (p) => fs.unlink(p),
  git: gitOut,
  authorize,
});

interface Recorded {
  entry: AuditEntry;
  reversal: Reversal;
  reversalId: string;
  /** Position in the audit log (append order); breaks timestamp ties (#345). */
  seq: number;
}

function recorded(entries: AuditEntry[], jobId: string): { items: Recorded[]; results: Map<string, { applied: boolean; commit?: string }> } {
  const items: Recorded[] = [];
  const results = new Map<string, { applied: boolean; commit?: string }>();
  for (const [seq, e] of entries.entries()) {
    if (e.jobId !== jobId) continue;
    const p = e.parameters as Record<string, unknown>;
    if (e.eventType === 'grant_applied') {
      const r = p['reversal'] as (Reversal & { reversalId?: string }) | undefined;
      if (r && typeof r === 'object' && typeof r.kind === 'string' && typeof r.reversalId === 'string') {
        items.push({ entry: e, reversal: r, reversalId: r.reversalId, seq });
      }
    } else if (e.eventType === 'grant_result') {
      const id = p['reversalId'];
      if (typeof id === 'string') {
        const commit = p['commit'];
        results.set(id, { applied: p['applied'] === true, ...(typeof commit === 'string' ? { commit } : {}) });
      }
    }
  }
  // Newest first. Two entries can share a millisecond, so append order (#345) breaks ties: a->b then b->c must undo c->b first.
  items.sort((a, b) => b.entry.timestamp.localeCompare(a.entry.timestamp) || b.seq - a.seq);
  return { items, results };
}

/** Plan (apply=false) or perform (apply=true) the undo of one job. Never throws for an item-level problem. */
export async function undoJob(
  entries: AuditEntry[],
  jobId: string,
  env: UndoEnv,
  apply: boolean,
): Promise<UndoItem[]> {
  const { items, results } = recorded(entries, jobId);
  const out: UndoItem[] = [];
  // #346: a dry run changes nothing, so later items would see the real files and disagree with --apply
  // (create a then move a->b: apply restores a, then deletes it). Planned file state lives here: path -> hash, null = gone.
  const sim = new Map<string, string | null>();
  const hashOf = async (p: string) => (sim.has(p) ? sim.get(p)! : env.hashFile(p));
  const existsOf = async (p: string) => (sim.has(p) ? sim.get(p) !== null : env.exists(p));

  const handle = async ({ entry, reversal, reversalId }: Recorded): Promise<void> => {
    const id = entry.entryId;
    const res = results.get(reversalId);

    if (reversal.kind === 'not_reversible') {
      out.push({ entryId: id, kind: 'not_reversible', target: String((entry.parameters as Record<string, unknown>)['detail'] ?? entry.toolName), status: 'not-reversible', reason: reversal.reason });
      return;
    }
    // A missing grant_result is an unknown outcome (a later drift/dry-run/halt check may have denied the call), never "applied".
    if (!res) {
      out.push({ entryId: id, kind: reversal.kind, target: targetOf(reversal), status: 'blocked', reason: 'outcome not recorded' });
      return;
    }
    if (!res.applied) {
      out.push({ entryId: id, kind: reversal.kind, target: targetOf(reversal), status: 'not-reversible', reason: 'the action did not apply (applied:false)' });
      return;
    }

    if (reversal.kind === 'file_create') {
      const t = reversal.path;
      const h = await hashOf(t);
      if (h === null) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'blocked', reason: 'file is gone or is not a regular file' }); return; }
      if (h !== reversal.sha256) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'blocked', reason: 'file changed since the job created it' }); return; }
      const auth = await env.authorize(`rm ${t}`, [t]);
      if (!auth.allowed) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'denied', reason: auth.reason ?? 'denied by policy' }); return; }
      out.push(await perform(id, reversal.kind, t, apply, () => env.remove(t), () => { sim.set(t, null); }));
      return;
    }

    if (reversal.kind === 'file_move') {
      const t = `${reversal.to} -> ${reversal.from}`;
      const h = await hashOf(reversal.to);
      if (h === null) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'blocked', reason: `${reversal.to} is gone or is not a regular file` }); return; }
      if (h !== reversal.sha256) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'blocked', reason: `${reversal.to} changed since the job moved it` }); return; }
      if (await existsOf(reversal.from)) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'blocked', reason: `${reversal.from} is taken again` }); return; }
      const auth = await env.authorize(`mv ${reversal.to} ${reversal.from}`, [reversal.to, reversal.from]);
      if (!auth.allowed) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'denied', reason: auth.reason ?? 'denied by policy' }); return; }
      out.push(await perform(id, reversal.kind, t, apply, () => env.move(reversal.to, reversal.from), () => { sim.set(reversal.from, h); sim.set(reversal.to, null); }));
      return;
    }

    // git_commit
    const sha = res.commit;
    const t = sha ? `${sha.slice(0, 12)} in ${reversal.repo}` : reversal.repo;
    if (!sha) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'not-reversible', reason: 'no commit was recorded for this entry' }); return; }
    if (!(await ownCommit(env.git, reversal.repo, reversal.baseHead, sha))) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'blocked', reason: 'commit is not a single commit on top of the recorded base HEAD' }); return; }
    const anc = await env.git(reversal.repo, ['merge-base', '--is-ancestor', sha, 'HEAD']);
    if (anc.code !== 0) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'blocked', reason: 'commit is no longer an ancestor of HEAD' }); return; }
    const parents = await env.git(reversal.repo, ['rev-list', '--parents', '-n', '1', sha]);
    if (parents.code !== 0 || parents.stdout.trim().split(/\s+/).length !== 2) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'blocked', reason: 'not a single-parent commit' }); return; }
    // #347: a revert rewrites every file the commit touched, so authorise each of those paths, not only the repo root.
    const changed = await env.git(reversal.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--no-renames', '-z', sha]);
    if (changed.code !== 0) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'blocked', reason: 'could not list the files this commit changed' }); return; }
    const touched = changed.stdout.split('\0').filter(Boolean).map((f) => path.resolve(reversal.repo, f));
    const auth = await env.authorize(`git revert --no-edit ${sha}`, [reversal.repo, ...touched]);
    if (!auth.allowed) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'denied', reason: auth.reason ?? 'denied by policy' }); return; }
    if (!apply) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'will-undo' }); return; }
    // Someone else's revert/merge/cherry-pick/rebase in progress: leave it alone, and never --abort it.
    for (const ref of ['REVERT_HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD']) {
      if ((await env.git(reversal.repo, ['rev-parse', '-q', '--verify', ref])).code === 0) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'skipped', reason: `a ${ref.replace('_HEAD', '').toLowerCase()} is already in progress; left untouched` }); return; }
    }
    for (const dir of ['rebase-merge', 'rebase-apply']) {
      const g = await env.git(reversal.repo, ['rev-parse', '--git-path', dir]);
      if (g.code === 0 && await env.exists(g.stdout.trim())) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'skipped', reason: 'a rebase is already in progress; left untouched' }); return; }
    }
    const r = await env.git(reversal.repo, ['revert', '--no-edit', sha]);
    if (r.code === 0) { out.push({ entryId: id, kind: reversal.kind, target: t, status: 'undone' }); return; }
    await env.git(reversal.repo, ['revert', '--abort']);
    out.push({ entryId: id, kind: reversal.kind, target: t, status: 'skipped', reason: 'revert conflicted; aborted, tree left as it was' });
    };

  for (const item of items) {
    // One item failing (unreadable file, git error) never stops the rest of the run.
    try { await handle(item); } catch (err) {
      out.push({ entryId: item.entry.entryId, kind: item.reversal.kind, target: targetOf(item.reversal), status: 'failed', reason: (err as Error).message });
    }
  }
  return out;
}

function targetOf(r: Reversal): string {
  switch (r.kind) {
    case 'file_create': return r.path;
    case 'file_move': return `${r.to} -> ${r.from}`;
    case 'git_commit': return r.repo;
    default: return '';
  }
}

async function perform(entryId: string, kind: string, target: string, apply: boolean, run: () => Promise<void>, simulate: () => void): Promise<UndoItem> {
  if (!apply) { simulate(); return { entryId, kind, target, status: 'will-undo' }; }
  try {
    await run();
    return { entryId, kind, target, status: 'undone' };
  } catch (err) {
    return { entryId, kind, target, status: 'failed', reason: (err as Error).message };
  }
}
