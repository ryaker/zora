/**
 * #357: the check before "done" and the IMPOSSIBLE list.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { checkDone, parseVerdict, buildVerifyPrompt, buildRevisionPrompt, shortfallNote } from '../../../src/orchestrator/done-check.js';
import { ImpossibleList, sweepImpossible, rerunPrompt, IMPOSSIBLE_RERUN_TOOLS, MAX_ENTRIES } from '../../../src/orchestrator/impossible-list.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: vi.fn().mockReturnThis() };
  return { createLogger: vi.fn(() => l), getLogger: vi.fn(() => l), initLogger: vi.fn(() => l), resetLogger: vi.fn(), logger: l };
});

describe('parseVerdict', () => {
  it('reads plain, decorated and JSON answers', () => {
    expect(parseVerdict('PASS')).toEqual({ verdict: 'pass' });
    expect(parseVerdict('FAIL: the second question is not answered')).toEqual({ verdict: 'fail', reason: 'the second question is not answered' });
    expect(parseVerdict('**FAIL** - no date given')).toEqual({ verdict: 'fail', reason: 'no date given' });
    expect(parseVerdict('Here is my verdict:\nPass.')).toEqual({ verdict: 'pass' });
    expect(parseVerdict('{"verdict": "fail", "reason": "empty"}')).toEqual({ verdict: 'fail', reason: 'empty' });
  });

  it('does not guess', () => {
    expect(parseVerdict('Looks good to me overall')).toBeNull();
    expect(parseVerdict('')).toBeNull();
    // The verdict word must lead the line, not appear inside prose.
    expect(parseVerdict('I would not say it will fail or pass')).toBeNull();
  });
});

describe('checkDone', () => {
  it('PASS from the main model needs no advisor', async () => {
    const advisor = vi.fn();
    const r = await checkDone('q', 'a', { verify: async () => 'PASS', consultAdvisor: advisor });
    expect(r).toEqual({ verdict: 'pass', checker: 'self' });
    expect(advisor).not.toHaveBeenCalled();
  });

  it('a FAIL stands on the main model when no advisor is configured', async () => {
    const r = await checkDone('q', 'a', { verify: async () => 'FAIL: missing part two' });
    expect(r).toEqual({ verdict: 'fail', reason: 'missing part two', checker: 'self' });
  });

  it('the advisor can overrule a false alarm', async () => {
    const r = await checkDone('q', 'a', {
      verify: async () => 'FAIL: unsure',
      consultAdvisor: async () => ({ advice: 'PASS' }),
    });
    expect(r).toEqual({ verdict: 'pass', checker: 'advisor' });
  });

  it('the advisor can confirm a FAIL with its own reason', async () => {
    const r = await checkDone('q', 'a', {
      verify: async () => 'FAIL: unsure',
      consultAdvisor: async () => ({ advice: 'FAIL: the date range is wrong' }),
    });
    expect(r).toEqual({ verdict: 'fail', reason: 'the date range is wrong', checker: 'advisor' });
  });

  it('an advisor that is out of budget or unavailable leaves the FAIL standing', async () => {
    for (const answer of [{ advice: 'x', budget_exhausted: true }, { advice: 'x', unavailable: true }, { error: 'withheld' }]) {
      const r = await checkDone('q', 'a', { verify: async () => 'FAIL: m', consultAdvisor: async () => answer });
      expect(r).toMatchObject({ verdict: 'fail', checker: 'self' });
    }
  });

  it('fails soft: an erroring or unreadable check is unchecked, never a FAIL', async () => {
    expect((await checkDone('q', 'a', { verify: async () => { throw new Error('timeout'); } })).verdict).toBe('unchecked');
    expect((await checkDone('q', 'a', { verify: async () => 'hmm' })).verdict).toBe('unchecked');
  });

  it('redacts what it sends to the advisor', async () => {
    const consult = vi.fn().mockResolvedValue({ advice: 'PASS' });
    await checkDone('use key sk-SECRET', 'done', {
      verify: async () => 'FAIL: it leaked sk-OTHER',
      consultAdvisor: consult,
      redact: (t) => t.replace(/sk-\w+/g, '[REDACTED]'),
    });
    expect(consult.mock.calls[0]![1]).not.toContain('sk-SECRET');
    expect(consult.mock.calls[0]![1]).toContain('[REDACTED]');
    expect(consult.mock.calls[0]![0]).not.toContain('sk-OTHER');
  });

  it('marks request and reply as data and clips huge replies', () => {
    const p = buildVerifyPrompt('ask', 'x'.repeat(50_000));
    expect(p).toContain('<request>');
    expect(p).toContain('<reply>');
    expect(p.length).toBeLessThan(20_000);
    expect(buildRevisionPrompt('ask', 'ans', 'no total')).toMatch(/Do not repeat actions that already succeeded/);
    expect(shortfallNote('a\nb')).toContain('a b');
  });
});

describe('IMPOSSIBLE list', () => {
  let base: string;
  let list: ImpossibleList;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-impossible-'));
    list = new ImpossibleList(base, (t) => t.replace(/sk-\w+/g, '[REDACTED]'));
  });
  afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });

  it('records a failure once per task, counts repeats and redacts', async () => {
    await list.record({ task: 'sum the sk-abc invoices', origin: 'cli', model: 'ollama/a', reason: 'no total' });
    await list.record({ task: 'sum the sk-abc invoices', origin: 'cli', model: 'ollama/a', reason: 'still no total' });
    const data = await list.load();
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0]).toMatchObject({ failures: 2, reason: 'still no total', failedOn: 'ollama/a' });
    expect(data.entries[0]!.task).not.toContain('sk-abc');
    const mode = (await fs.stat(list.path)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('is capped, dropping solved entries first', async () => {
    await list.update((d) => {
      for (let i = 0; i < MAX_ENTRIES; i++) {
        d.entries.push({ id: `e${i}`, task: `t${i}`, origin: 'cli', firstFailedAt: '', failures: 1, failedOn: 'm', reason: 'r', attempts: [], ...(i === 5 ? { solved: { model: 'm2', at: '', checker: 'self' } } : {}) });
      }
    });
    await list.record({ task: 'new one', origin: 'cli', model: 'm', reason: 'r' });
    const data = await list.load();
    expect(data.entries).toHaveLength(MAX_ENTRIES);
    expect(data.entries.find((e) => e.id === 'e5')).toBeUndefined();
    expect(data.entries.find((e) => e.id === 'e0')).toBeDefined();
  });

  it('reruns only when the main model changed, and marks what a new model solves', async () => {
    await list.record({ task: 'hard one', origin: 'cli', model: 'ollama/old', reason: 'r' });
    await list.record({ task: 'harder one', origin: 'cli', model: 'ollama/old', reason: 'r' });
    const run = vi.fn(async (e: { task: string }) => (e.task === 'hard one' ? 'good answer' : 'bad answer'));
    const check = vi.fn(async (_t: string, reply: string) => (reply === 'good answer' ? { verdict: 'pass' as const, checker: 'advisor' } : { verdict: 'fail' as const, reason: 'still wrong', checker: 'self' }));

    const first = await sweepImpossible({ list, model: 'ollama/new', run, check });
    expect(first.ran).toBe(2);
    expect(first.solved).toHaveLength(1);
    const data = await list.load();
    expect(data.lastSweepModel).toBe('ollama/new');
    expect(data.entries.find((e) => e.task === 'hard one')!.solved).toMatchObject({ model: 'ollama/new', checker: 'advisor' });
    expect(data.entries.find((e) => e.task === 'harder one')!.failedOn).toBe('ollama/new');

    const again = await sweepImpossible({ list, model: 'ollama/new', run, check });
    expect(again.skipped).toBe('same_model');
    expect(run).toHaveBeenCalledTimes(2);

    // force reruns open entries only
    const forced = await sweepImpossible({ list, model: 'ollama/new', run, check, force: true });
    expect(forced.ran).toBe(1);
  });

  it('a capped pass leaves the rest for the next unforced pass on the same model', async () => {
    for (let i = 0; i < 3; i++) await list.record({ task: `t${i}`, origin: 'cli', model: 'old', reason: 'r' });
    const run = vi.fn(async () => 'x');
    const check = vi.fn(async () => ({ verdict: 'fail' as const, reason: 'no', checker: 'self' }));
    expect((await sweepImpossible({ list, model: 'new', run, check, limit: 2 })).ran).toBe(2);
    expect((await list.load()).lastSweepModel).toBeUndefined();
    expect((await sweepImpossible({ list, model: 'new', run, check, limit: 2 })).ran).toBe(1);
    expect((await list.load()).lastSweepModel).toBe('new');
    expect((await sweepImpossible({ list, model: 'new', run, check, limit: 2 })).skipped).toBe('same_model');
  });

  it('a live failure recorded during a rerun is not marked solved by it', async () => {
    await list.record({ task: 't', origin: 'cli', model: 'old', reason: 'r' });
    const s = await sweepImpossible({
      list, model: 'new',
      run: async () => { await list.record({ task: 't', origin: 'cli', model: 'new', reason: 'failed live meanwhile' }); return 'x'; },
      check: async () => ({ verdict: 'pass' as const, checker: 'self' }),
    });
    expect(s.solved).toHaveLength(0);
    expect((await list.load()).entries[0]!.solved).toBeUndefined();
  });

  it('rerun reasons and errors are redacted', async () => {
    await list.record({ task: 't', origin: 'cli', model: 'old', reason: 'r' });
    await sweepImpossible({ list, model: 'new', run: async () => { throw new Error('bad key sk-LEAK'); }, check: vi.fn() });
    expect(JSON.stringify(await list.load())).not.toContain('sk-LEAK');
  });

  it('a rerun that throws is logged as an error attempt, not a pass', async () => {
    await list.record({ task: 't', origin: 'cli', model: 'm', reason: 'r' });
    const s = await sweepImpossible({ list, model: 'm2', run: async () => { throw new Error('provider down'); }, check: vi.fn() });
    expect(s.solved).toHaveLength(0);
    const e = (await list.load()).entries[0]!;
    expect(e.solved).toBeUndefined();
    expect(e.attempts.at(-1)).toMatchObject({ verdict: 'error', model: 'm2' });
  });

  it('reruns are read-only: no notify, no GitHub, no writes or shell', () => {
    expect(IMPOSSIBLE_RERUN_TOOLS).not.toContain('notify_user');
    expect(IMPOSSIBLE_RERUN_TOOLS.some((t) => t.endsWith('github_api'))).toBe(false);
    for (const t of ['Write', 'Edit', 'Bash', 'write_file', 'bash']) expect(IMPOSSIBLE_RERUN_TOOLS).not.toContain(t);
    expect(rerunPrompt('do x')).toMatch(/Do not change anything/);
  });
});
