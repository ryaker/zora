/**
 * #391 — a routine run, or a recovered one, never exceeds what its definition
 * granted. Zora-written routines (created_by = "zora") are report-only; their
 * model-authored prompt must not reach exec, write, send or memory-write tools,
 * and a retry after a restart must restore the same limits, not the owner's.
 * Tightening only. Must not be weakened.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as smol from 'smol-toml';
import { RoutineManager } from '../../src/routines/routine-manager.js';
import { createRoutineTools } from '../../src/tools/routine-tools.js';
import { createCapabilityToken, enforceCapability } from '../../src/security/capability-tokens.js';
import { RetryQueue } from '../../src/orchestrator/retry-queue.js';
import { UNKNOWN_ORIGIN } from '../../src/memory/memory-provenance.js';
import { qualifyZoraToolName } from '../../src/tools/zora-mcp-server.js';
import type { RoutinePostTo, TaskContext, ZoraPolicy } from '../../src/types.js';

vi.mock('../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: vi.fn().mockReturnThis() };
  return { createLogger: vi.fn(() => l), getLogger: vi.fn(() => l), initLogger: vi.fn(() => l), resetLogger: vi.fn(), logger: l };
});

const HERE: RoutinePostTo = { adapter: 'slack', channel: 'C0CPJD1772A', user: 'U0CM78ZSRMW' };
const FORBIDDEN = ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'Agent', 'Task',
  qualifyZoraToolName('memory_save'), qualifyZoraToolName('create_routine'), 'mcp__google__send_gmail_message'];

const policy = {
  filesystem: { allowed_paths: [os.tmpdir()], denied_paths: [], resolve_symlinks: true, follow_symlinks: false },
  shell: { mode: 'allowlist', allowed_commands: ['ls'], denied_commands: [], split_chained_commands: true, max_execution_time: '1m' },
  actions: { reversible: [], irreversible: [], always_flag: [] },
  network: { allowed_domains: [], denied_domains: [], max_request_size: '1mb' },
} as unknown as ZoraPolicy;

let base: string;
let submit: ReturnType<typeof vi.fn>;
let manager: RoutineManager;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-391-'));
  submit = vi.fn().mockResolvedValue('ok');
  manager = new RoutineManager(submit, base);
  await manager.init();
});
afterEach(async () => {
  manager.stopAll();
  await fs.rm(base, { recursive: true, force: true });
});

async function zoraRoutineSubmission(extra: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tools = createRoutineTools({ manager, replyTarget: HERE });
  const create = tools.find((t) => t.name === 'create_routine')!;
  const res = await create.handler({ name: 'r', schedule: '0 8 * * *', prompt: 'x', ...extra }) as Record<string, unknown>;
  expect(res['ok']).toBe(true);
  const def = smol.parse(await fs.readFile(path.join(base, 'routines', 'r.toml'), 'utf8'));
  await manager.runRoutine(def as never);
  return submit.mock.calls.at(-1)![0] as Record<string, unknown>;
}

describe('#391 (a) a Zora-written routine runs with its own recorded limits', () => {
  for (const [label, extra] of [['plain', {}], ['read_gmail', { read_gmail: true }], ['label_gmail', { label_gmail: true }]] as const) {
    it(`${label}: scoped allowlist, no grants, no exec/write/send tools`, async () => {
      const sub = await zoraRoutineSubmission(extra);
      const allow = sub['toolAllowlist'] as string[] | undefined;
      expect(allow?.length).toBeGreaterThan(0);
      expect(sub['grants']).toBeUndefined();
      for (const bad of FORBIDDEN) expect(allow).not.toContain(bad);
    });

    it(`${label}: the capability token built from it denies the forbidden tools`, async () => {
      const sub = await zoraRoutineSubmission(extra);
      const token = createCapabilityToken('job-391', policy, { allowedTools: sub['toolAllowlist'] as string[] });
      for (const bad of FORBIDDEN) expect(enforceCapability(token, { type: 'tool', target: bad }).allowed).toBe(false);
      expect(token.grants).toBeUndefined();
    });
  }

  it('a routine with grants never lends them to a routine without', async () => {
    manager.stopAll();
    const withGrant = { routine: { name: 'g', schedule: '0 8 * * *', grants: [{ action: 'git_push', branches: ['agent/*'], remotes: ['origin'] }] }, task: { prompt: 'p' } };
    const without = { routine: { name: 'n', schedule: '0 8 * * *' }, task: { prompt: 'p' } };
    await manager.runRoutine(withGrant as never);
    await manager.runRoutine(without as never);
    expect(submit.mock.calls[0]![0].grants).toHaveLength(1);
    expect(submit.mock.calls[1]![0].grants).toBeUndefined();
  });
});

describe('#391 (b) a recovered routine run keeps its limits', () => {
  it('restores allowlist and grants across a restart; the rebuilt token still denies', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-391q-'));
    try {
      const sub = await zoraRoutineSubmission({});
      const grants = [{ id: 'routine:g:git_push:0', action: 'git_push' as const, branches: ['agent/*'], remotes: ['origin'] }];
      const task = {
        jobId: 'job-391', task: 't', requiredCapabilities: [], complexity: 'simple', resourceType: 'mixed',
        systemPrompt: '', memoryContext: [], history: [],
        toolAllowlist: sub['toolAllowlist'] as string[], grants,
      } as unknown as TaskContext;
      await new RetryQueue(dir).enqueue(task, 'boom');
      const reloaded = new RetryQueue(dir);
      await reloaded.init();
      const t = (reloaded as unknown as { _queue: Array<{ task: TaskContext }> })._queue[0]!.task;
      expect(t.toolAllowlist).toEqual(task.toolAllowlist);
      expect(t.grants).toEqual(grants);
      // Same call the orchestrator's resume path makes.
      const token = createCapabilityToken(t.jobId, policy, { allowedTools: t.toolAllowlist!, grants: t.grants! });
      expect(enforceCapability(token, { type: 'tool', target: 'Bash' }).allowed).toBe(false);
      // No recorded origin resumes as UNKNOWN (not the owner).
      expect(t.origin ?? UNKNOWN_ORIGIN).toEqual(UNKNOWN_ORIGIN);
      expect(UNKNOWN_ORIGIN.ownerInstructed).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
