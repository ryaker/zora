import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RoutineManager, type RoutineTaskSubmitter } from '../../../src/routines/routine-manager.js';
import type { RoutineDefinition } from '../../../src/types.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import cron from 'node-cron';

const { mockWarn } = vi.hoisted(() => {
  const mockWarn = vi.fn();
  return { mockWarn };
});

vi.mock('../../../src/utils/logger.js', () => {
  const mockLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: mockWarn,
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn().mockReturnThis(),
  };
  return {
    createLogger: vi.fn(() => mockLogger),
    getLogger: vi.fn(() => mockLogger),
    initLogger: vi.fn(() => mockLogger),
    resetLogger: vi.fn(),
    logger: mockLogger,
  };
});

/**
 * TEST-20: rewrite the watched file until the routine fires.
 *
 * The file watcher only reports a change once it has a previous mtime to
 * compare against, and it records that baseline on its first poll. Sleeping 80
 * ms and writing once assumes the baseline poll won that race — when it does
 * not, the write silently *becomes* the baseline, no change is ever reported,
 * and the (correctly deadline-bounded) wait that follows spins out and fails.
 * Rewriting until the routine fires removes the ordering assumption.
 */
async function touchUntilFired(
  filePath: string,
  fired: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let n = 0;
  while (!fired()) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${filePath} change to fire`);
    }
    await fs.writeFile(filePath, `change-${n++}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('RoutineManager', () => {
  // TEST-20: this was the fixed path `${tmpdir}/zora-routines-test`, shared by
  // every process on the machine. `beforeEach` rm -rf's it, so a second vitest
  // run — a parallel CI job, a second checkout, another agent's worktree —
  // deletes the directory out from under a test that is mid-write, which shows
  // up as an ENOENT on a file the test just created. Observed exactly that
  // while stress-running the suite alongside other work on the same box.
  const testDir = path.join(
    os.tmpdir(),
    `zora-routines-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
  );
  let manager: RoutineManager;
  let submitTaskMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    try {
      await fs.rm(testDir, { recursive: true, force: true });
    } catch {}
    await fs.mkdir(testDir, { recursive: true });

    submitTaskMock = vi.fn().mockResolvedValue('Task completed');
    manager = new RoutineManager(submitTaskMock, testDir);
  });

  afterEach(async () => {
    manager.stopAll();
    try {
      await fs.rm(testDir, { recursive: true, force: true });
    } catch {}
  });

  it('loads and schedules routines from TOML', async () => {
    const routinePath = path.join(testDir, 'routines', 'test.toml');
    await fs.mkdir(path.dirname(routinePath), { recursive: true });
    await fs.writeFile(routinePath, `
[routine]
name = "test-routine"
schedule = "* * * * *"
enabled = true

[task]
prompt = "say hello"
    `, 'utf8');

    await manager.init();
    expect(manager.scheduledCount).toBe(1);
  });

  it('stops all tasks', async () => {
    manager.scheduleRoutine({
      routine: { name: 'r1', schedule: '* * * * *' },
      task: { prompt: 'p1' },
    });
    expect(manager.scheduledCount).toBe(1);
    manager.stopAll();
    expect(manager.scheduledCount).toBe(0);
  });

  describe('until (#202)', () => {
    const def = (until: unknown): RoutineDefinition => ({
      routine: { name: 'r-until', schedule: '* * * * *', until } as RoutineDefinition['routine'],
      task: { prompt: 'poll' },
    });

    it('unloads after a run whose result contains the marker', async () => {
      manager.scheduleRoutine(def({ contains: 'DONE' }));
      submitTaskMock.mockResolvedValueOnce('still working');
      await manager.runRoutine(def({ contains: 'DONE' }));
      expect(manager.scheduledCount).toBe(1);
      submitTaskMock.mockResolvedValueOnce('all DONE here');
      await manager.runRoutine(def({ contains: 'DONE' }));
      expect(manager.scheduledCount).toBe(0);
    });

    it('unloads after max_runs successful runs', async () => {
      manager.scheduleRoutine(def({ max_runs: 2 }));
      await manager.runRoutine(def({ max_runs: 2 }));
      expect(manager.scheduledCount).toBe(1);
      await manager.runRoutine(def({ max_runs: 2 }));
      expect(manager.scheduledCount).toBe(0);
    });

    it('failed runs do not count toward max_runs', async () => {
      manager.scheduleRoutine(def({ max_runs: 1 }));
      submitTaskMock.mockRejectedValueOnce(new Error('boom'));
      await expect(manager.runRoutine(def({ max_runs: 1 }))).rejects.toThrow('boom');
      expect(manager.scheduledCount).toBe(1);
      await manager.runRoutine(def({ max_runs: 1 }));
      expect(manager.scheduledCount).toBe(0);
    });

    it('a stale run settling after a same-name reload does not affect the replacement', async () => {
      manager.scheduleRoutine(def({ contains: 'DONE' }));
      let resolveOld!: (v: string) => void;
      submitTaskMock.mockImplementationOnce(() => new Promise<string>((r) => { resolveOld = r; }));
      const old = manager.runRoutine(def({ contains: 'DONE' }));
      manager.scheduleRoutine(def(undefined)); // replacement, no until
      expect(manager.scheduledCount).toBe(1);
      resolveOld('DONE');
      await old;
      expect(manager.scheduledCount).toBe(1);
    });

    it('a stale run does not consume the replacement max_runs count', async () => {
      manager.scheduleRoutine(def({ max_runs: 1 }));
      let resolveOld!: (v: string) => void;
      submitTaskMock.mockImplementationOnce(() => new Promise<string>((r) => { resolveOld = r; }));
      const old = manager.runRoutine(def({ max_runs: 1 }));
      manager.scheduleRoutine(def({ max_runs: 1 }));
      resolveOld('x');
      await old;
      expect(manager.scheduledCount).toBe(1);
      await manager.runRoutine(def({ max_runs: 1 }));
      expect(manager.scheduledCount).toBe(0);
    });

    it('overlapping triggers cannot exceed max_runs; failures release capacity', async () => {
      manager.scheduleRoutine(def({ max_runs: 1 }));
      submitTaskMock.mockClear();
      let rejectFirst!: (e: Error) => void;
      submitTaskMock.mockImplementationOnce(() => new Promise<string>((_r, j) => { rejectFirst = j; }));
      const first = manager.runRoutine(def({ max_runs: 1 }));
      await manager.runRoutine(def({ max_runs: 1 })); // overlapping: skipped
      expect(submitTaskMock).toHaveBeenCalledTimes(1);
      rejectFirst(new Error('boom'));
      await expect(first).rejects.toThrow('boom');
      expect(manager.scheduledCount).toBe(1);
      await manager.runRoutine(def({ max_runs: 1 })); // capacity released
      expect(submitTaskMock).toHaveBeenCalledTimes(2);
      expect(manager.scheduledCount).toBe(0);
    });

    it('ignores cron callbacks delivered after replacement or stopAll', async () => {
      const schedule = vi.spyOn(cron, 'schedule');
      try {
        manager.scheduleRoutine(def({ max_runs: 5 }));
        manager.scheduleRoutine(def({ max_runs: 5 }));
        const [old, current] = schedule.mock.calls.map(([, callback]) => callback);
        expect(old).toBeTypeOf('function');
        expect(current).toBeTypeOf('function');
        if (typeof old !== 'function' || typeof current !== 'function') throw new Error('Expected cron callbacks');
        await old({} as Parameters<typeof old>[0]);
        expect(submitTaskMock).not.toHaveBeenCalled();
        await current({} as Parameters<typeof current>[0]);
        expect(submitTaskMock).toHaveBeenCalledTimes(1);

        manager.stopAll();
        await current({} as Parameters<typeof current>[0]);
        expect(submitTaskMock).toHaveBeenCalledTimes(1);
      } finally {
        schedule.mockRestore();
      }
    });

    it('routines without until are never unloaded', async () => {
      manager.scheduleRoutine(def(undefined));
      for (let i = 0; i < 3; i++) await manager.runRoutine(def(undefined));
      expect(manager.scheduledCount).toBe(1);
    });

    it.each([
      ['empty object', '{}'],
      ['empty contains', '{ contains = "" }'],
      ['non-string contains', '{ contains = 5 }'],
      ['zero max_runs', '{ max_runs = 0 }'],
      ['fractional max_runs', '{ max_runs = 1.5 }'],
      ['non-table', '"DONE"'],
    ])('rejects invalid until (%s) at load', async (_n, until) => {
      await fs.mkdir(path.join(testDir, 'routines'), { recursive: true });
      const toml = `[routine]\nname = "bad"\nschedule = "* * * * *"\nuntil = ${until}\n[task]\nprompt = "x"\n`;
      await fs.writeFile(path.join(testDir, 'routines', 'bad.toml'), toml, 'utf8');
      await manager.init();
      expect(manager.scheduledCount).toBe(0);
    });
  });

  describe('does (#202)', () => {
    it('notify routines submit with the notify tool allowlist; act/absent submit none', async () => {
      await manager.runRoutine({ routine: { name: 'n', schedule: '* * * * *', does: 'notify' }, task: { prompt: 'p' } });
      const notifyCall = submitTaskMock.mock.calls.at(-1)![0];
      expect(notifyCall.toolAllowlist).toEqual(expect.arrayContaining(['read', 'memory_search']));
      expect(notifyCall.toolAllowlist).not.toEqual(expect.arrayContaining(['bash']));
      for (const does of ['act', undefined] as const) {
        await manager.runRoutine({ routine: { name: 'a', schedule: '* * * * *', does }, task: { prompt: 'p' } });
        expect(submitTaskMock.mock.calls.at(-1)![0].toolAllowlist).toBeUndefined();
      }
    });

    it.each(['"nofity"', '"ACT"', '5'])('rejects invalid does (%s) at load', async (does) => {
      await fs.mkdir(path.join(testDir, 'routines'), { recursive: true });
      const toml = `[routine]\nname = "bad"\nschedule = "* * * * *"\ndoes = ${does}\n[task]\nprompt = "x"\n`;
      await fs.writeFile(path.join(testDir, 'routines', 'bad.toml'), toml, 'utf8');
      await manager.init();
      expect(manager.scheduledCount).toBe(0);
    });

    it('loads does = "notify" from toml', async () => {
      await fs.mkdir(path.join(testDir, 'routines'), { recursive: true });
      const toml = `[routine]\nname = "ok"\nschedule = "* * * * *"\ndoes = "notify"\n[task]\nprompt = "x"\n`;
      await fs.writeFile(path.join(testDir, 'routines', 'ok.toml'), toml, 'utf8');
      await manager.init();
      expect(manager.scheduledCount).toBe(1);
    });
  });

  describe('grants (#233)', () => {
    const toml = (g: string) => `[routine]\nname = "g"\nschedule = "* * * * *"\n${g}\n[task]\nprompt = "x"\n`;
    const load = async (body: string) => {
      await fs.mkdir(path.join(testDir, 'routines'), { recursive: true });
      await fs.writeFile(path.join(testDir, 'routines', 'g.toml'), toml(body), 'utf8');
      await manager.init();
    };

    it('passes a git_push grant with a derived id to submitTask', async () => {
      await load('[[routine.grants]]\naction = "git_push"\nbranches = ["agent/*"]\nremotes = ["origin"]');
      expect(manager.scheduledCount).toBe(1);
      await manager.runRoutine({ routine: { name: 'g', schedule: '* * * * *', grants: [{ action: 'git_push', branches: ['agent/*'], remotes: ['origin'] }] }, task: { prompt: 'p' } });
      expect(submitTaskMock.mock.calls.at(-1)![0].grants).toEqual([
        { id: 'routine:g:git_push:0', action: 'git_push', branches: ['agent/*'], remotes: ['origin'] },
      ]);
    });

    it('routines without grants submit none', async () => {
      await manager.runRoutine({ routine: { name: 'n', schedule: '* * * * *' }, task: { prompt: 'p' } });
      expect(submitTaskMock.mock.calls.at(-1)![0].grants).toBeUndefined();
    });

    it.each([
      ["send_message without destinations", '[[routine.grants]]\naction = "send_message"\nbranches = ["a"]\nremotes = ["o"]'],
      ["send_message wildcard destination", '[[routine.grants]]\naction = "send_message"\ndestinations = ["#ops*"]'],
      ['missing remotes', '[[routine.grants]]\naction = "git_push"\nbranches = ["agent/*"]'],
      ['missing branches', '[[routine.grants]]\naction = "git_push"\nremotes = ["origin"]'],
      ['bare wildcard branch', '[[routine.grants]]\naction = "git_push"\nbranches = ["*"]\nremotes = ["origin"]'],
      ['empty list', 'grants = []'],
      ['not a list', 'grants = "git_push"'],
    ])('rejects an invalid grant at load: %s', async (_n, body) => {
      await load(body);
      expect(manager.scheduledCount).toBe(0);
    });
  });

  it('passes model_preference to submitTask via runRoutine', async () => {
    const definition: RoutineDefinition = {
      routine: { name: 'r-model', schedule: '* * * * *', model_preference: 'claude-haiku' },
      task: { prompt: 'generate content' },
    };

    await manager.runRoutine(definition);

    expect(submitTaskMock).toHaveBeenCalledWith({
      prompt: 'generate content',
      model: 'claude-haiku',
      maxCostTier: undefined,
    });
  });

  it('passes max_cost_tier to submitTask via runRoutine', async () => {
    const definition: RoutineDefinition = {
      routine: { name: 'r-cost', schedule: '* * * * *', max_cost_tier: 'included' },
      task: { prompt: 'cheap task' },
    };

    await manager.runRoutine(definition);

    expect(submitTaskMock).toHaveBeenCalledWith({
      prompt: 'cheap task',
      model: undefined,
      maxCostTier: 'included',
    });
  });

  it('passes both model_preference and max_cost_tier together', async () => {
    const definition: RoutineDefinition = {
      routine: {
        name: 'r-both',
        schedule: '* * * * *',
        model_preference: 'ollama',
        max_cost_tier: 'free',
      },
      task: { prompt: 'local task' },
    };

    await manager.runRoutine(definition);

    expect(submitTaskMock).toHaveBeenCalledWith({
      prompt: 'local task',
      model: 'ollama',
      maxCostTier: 'free',
    });
  });

  it('loads routine with model_preference and max_cost_tier from TOML', async () => {
    const routinePath = path.join(testDir, 'routines', 'model-test.toml');
    await fs.mkdir(path.dirname(routinePath), { recursive: true });
    await fs.writeFile(routinePath, `
[routine]
name = "model-routine"
schedule = "* * * * *"
model_preference = "claude-haiku"
max_cost_tier = "free"

[task]
prompt = "budget task"
    `, 'utf8');

    await manager.init();
    expect(manager.scheduledCount).toBe(1);
  });

  it('warns on invalid max_cost_tier but still loads', async () => {
    mockWarn.mockClear();

    const routinePath = path.join(testDir, 'routines', 'bad-tier.toml');
    await fs.mkdir(path.dirname(routinePath), { recursive: true });
    await fs.writeFile(routinePath, `
[routine]
name = "bad-tier"
schedule = "* * * * *"
max_cost_tier = "ultra-cheap"

[task]
prompt = "test"
    `, 'utf8');

    await manager.init();
    expect(manager.scheduledCount).toBe(1);
    // After LOG-01 migration, warnings go through pino structured logger
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({ costTier: 'ultra-cheap' }),
      expect.stringContaining('Invalid max_cost_tier')
    );
  });

  it('skips disabled routines', async () => {
    const routinePath = path.join(testDir, 'routines', 'disabled.toml');
    await fs.mkdir(path.dirname(routinePath), { recursive: true });
    await fs.writeFile(routinePath, `
[routine]
name = "disabled-routine"
schedule = "* * * * *"
enabled = false

[task]
prompt = "should not run"
    `, 'utf8');

    await manager.init();
    expect(manager.scheduledCount).toBe(0);
  });

  // ─── Event-triggered routine tests ───────────────────────────────────

  it('registers file_change trigger routines via watchRoutine()', async () => {
    const watchDir = path.join(testDir, 'watched');
    await fs.mkdir(watchDir, { recursive: true });
    const watchFile = path.join(watchDir, 'trigger.txt');
    await fs.writeFile(watchFile, 'initial');

    manager = new RoutineManager(submitTaskMock, testDir, 30);
    manager.watchRoutine({
      routine: { name: 'file-watcher', trigger: 'file_change', watch_path: watchFile },
      task: { prompt: 'file changed' },
    });

    expect(manager.watchedCount).toBe(1);
    expect(manager.scheduledCount).toBe(0);

    await touchUntilFired(watchFile, () => submitTaskMock.mock.calls.length > 0);

    expect(submitTaskMock).toHaveBeenCalledWith({
      prompt: 'file changed',
      model: undefined,
      maxCostTier: undefined,
    });

    manager.stopAll();
    expect(manager.watchedCount).toBe(0);
  });

  it('loads file_change routines from TOML', async () => {
    const watchDir = path.join(testDir, 'watch-dir');
    await fs.mkdir(watchDir, { recursive: true });
    const watchFile = path.join(watchDir, 'signal.txt');
    await fs.writeFile(watchFile, 'v0');

    const routinePath = path.join(testDir, 'routines', 'event-routine.toml');
    await fs.mkdir(path.dirname(routinePath), { recursive: true });
    await fs.writeFile(routinePath, `
[routine]
name = "event-routine"
trigger = "file_change"
watch_path = "${watchFile}"
debounce = "0"

[task]
prompt = "handle change"
    `, 'utf8');

    manager = new RoutineManager(submitTaskMock, testDir, 30);
    await manager.init();

    expect(manager.watchedCount).toBe(1);
    expect(manager.scheduledCount).toBe(0);

    await touchUntilFired(watchFile, () => submitTaskMock.mock.calls.length > 0);

    expect(submitTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'handle change' }),
    );
  });

  it('stopAll() clears both cron tasks and file watchers', async () => {
    manager.scheduleRoutine({
      routine: { name: 'cron-r', schedule: '* * * * *' },
      task: { prompt: 'cron' },
    });

    const watchFile = path.join(testDir, 'stop-test.txt');
    await fs.writeFile(watchFile, 'x');
    manager.watchRoutine({
      routine: { name: 'event-r', trigger: 'file_change', watch_path: watchFile },
      task: { prompt: 'event' },
    });

    expect(manager.scheduledCount).toBe(1);
    expect(manager.watchedCount).toBe(1);

    manager.stopAll();

    expect(manager.scheduledCount).toBe(0);
    expect(manager.watchedCount).toBe(0);
  });

  it('rejects file_change routine without watch_path', async () => {
    const routinePath = path.join(testDir, 'routines', 'bad-event.toml');
    await fs.mkdir(path.dirname(routinePath), { recursive: true });
    await fs.writeFile(routinePath, `
[routine]
name = "bad-event"
trigger = "file_change"

[task]
prompt = "will not register"
    `, 'utf8');

    manager = new RoutineManager(submitTaskMock, testDir, 30);
    await manager.init();

    expect(manager.watchedCount).toBe(0);
    expect(manager.scheduledCount).toBe(0);
  });

  it('passes model_preference and max_cost_tier through watchRoutine callback', async () => {
    const watchFile = path.join(testDir, 'model-trigger.txt');
    await fs.writeFile(watchFile, 'init');

    manager = new RoutineManager(submitTaskMock, testDir, 30);
    manager.watchRoutine({
      routine: {
        name: 'model-event',
        trigger: 'file_change',
        watch_path: watchFile,
        model_preference: 'ollama',
        max_cost_tier: 'free',
      },
      task: { prompt: 'free event task' },
    });

    await touchUntilFired(watchFile, () => submitTaskMock.mock.calls.length > 0);

    expect(submitTaskMock).toHaveBeenCalledWith({
      prompt: 'free event task',
      model: 'ollama',
      maxCostTier: 'free',
    });

    manager.stopAll();
  });
});
