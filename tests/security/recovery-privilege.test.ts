/**
 * #364 — a recovered (retried / restarted) task never exceeds the privileges it
 * was submitted with. canUseTool is a closure and is not persisted, so what must
 * survive the retry queue is the *data* the gate is rebuilt from: origin, grants,
 * tool allowlist and the channel CapabilitySet.
 * Must not be weakened.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RetryQueue } from '../../src/orchestrator/retry-queue.js';
import { buildChannelCanUseTool } from '../../src/channels/channel-tool-gate.js';
import { UNKNOWN_ORIGIN } from '../../src/memory/memory-provenance.js';
import type { TaskContext } from '../../src/types.js';
import type { CapabilitySet } from '../../src/types/channel.js';

const capability: CapabilitySet = {
  senderPhone: '+15550001', channelId: 'signal', role: 'read_only',
  allowedTools: ['Read'], destructiveOpsAllowed: false, actionBudget: 5,
};

const base: TaskContext = {
  jobId: 'job-364', task: 't', requiredCapabilities: [], complexity: 'simple', resourceType: 'mixed',
  systemPrompt: '', memoryContext: [], history: [],
  origin: { ownerInstructed: false, label: 'channel:read_only' },
  toolAllowlist: ['Read'],
  channelCapability: capability,
};

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-364-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

async function roundTrip(task: TaskContext): Promise<TaskContext> {
  await new RetryQueue(dir).enqueue(task, 'boom');
  const reloaded = new RetryQueue(dir);
  await reloaded.init(); // simulates a daemon restart
  return (reloaded as unknown as { _queue: Array<{ task: TaskContext }> })._queue[0]!.task;
}

describe('#364 recovery keeps the original privileges', () => {
  it('restores origin, allowlist and channel capability across a restart', async () => {
    const t = await roundTrip(base);
    expect(t.origin).toEqual({ ownerInstructed: false, label: 'channel:read_only' });
    expect(t.toolAllowlist).toEqual(['Read']);
    expect(t.channelCapability).toEqual(capability);
  });

  it('a task with no recorded origin stays without one (resume maps that to UNKNOWN, not owner)', async () => {
    const { origin: _o, ...noOrigin } = base;
    const t = await roundTrip(noOrigin);
    expect(t.origin).toBeUndefined();
    expect(UNKNOWN_ORIGIN.ownerInstructed).toBe(false);
  });

  it('the gate rebuilt from the persisted capability still denies what the role could not do', async () => {
    const t = await roundTrip(base);
    const gate = buildChannelCanUseTool(t.channelCapability!, async () => ({ behavior: 'allow' as const }));
    expect((await gate('Write', { file_path: '/tmp/x', content: 'x' }, {} as never)).behavior).toBe('deny');
    expect((await gate('Bash', { command: 'rm -rf ~/x' }, {} as never)).behavior).toBe('deny');
  });
});

// ─── Orchestrator._resumeTask rebuilds the gate ───────────────────────

import { vi } from 'vitest';
import { Orchestrator } from '../../src/orchestrator/orchestrator.js';
import { DEFAULT_CONFIG } from '../../src/config/defaults.js';
import { MockProvider } from '../fixtures/mock-provider.js';
import type { ZoraPolicy } from '../../src/types.js';

describe('#364 _resumeTask re-applies the channel gate', () => {
  let o: Orchestrator;
  afterEach(async () => { if (o?.isBooted) await o.shutdown(); vi.restoreAllMocks(); });

  async function bootAndResume(task: TaskContext) {
    const policy: ZoraPolicy = {
      filesystem: { allowed_paths: [dir], denied_paths: [], resolve_symlinks: false, follow_symlinks: false },
      shell: { mode: 'allowlist', allowed_commands: ['echo'], denied_commands: [], split_chained_commands: true, max_execution_time: '30s' },
      actions: { reversible: ['read_file'], irreversible: ['write_file'], always_flag: [] },
      network: { allowed_domains: [], denied_domains: [], max_request_size: '10MB' },
    };
    const config = structuredClone(DEFAULT_CONFIG);
    config.agent.log_level = 'error';
    config.agent.workspace = path.join(dir, 'workspace');
    config.agent.identity.soul_file = path.join(dir, 'SOUL.md');
    config.memory.long_term_file = path.join(dir, 'memory', 'MEMORY.md');
    config.memory.daily_notes_dir = path.join(dir, 'memory', 'daily');
    config.memory.items_dir = path.join(dir, 'memory', 'items');
    config.memory.categories_dir = path.join(dir, 'memory', 'categories');
    config.memory.auto_extract = false;
    config.security.policy_file = path.join(dir, 'policy.toml');
    config.security.audit_log = path.join(dir, 'audit', 'audit.jsonl');
    config.steering.enabled = false;
    config.notifications.enabled = false;
    o = new Orchestrator({ config, policy, providers: [new MockProvider({ name: 'primary', rank: 1 })], baseDir: dir, skipChannels: true });
    await o.boot();
    let seen: TaskContext | undefined;
    const router = (o as unknown as { _router: { selectProvider(c: TaskContext): Promise<unknown> } })._router;
    vi.spyOn(router, 'selectProvider').mockImplementation(async (c) => { seen = c; throw new Error('stop here'); });
    await (o as unknown as { _resumeTask(t: TaskContext): Promise<string> })._resumeTask(task).catch(() => {});
    return seen!.canUseTool!;
  }

  it('denies a tool outside the persisted channel allowlist', async () => {
    const gate = await bootAndResume(base);
    const v = await gate('Write', { file_path: path.join(dir, 'x'), content: 'x' }, {} as never);
    expect(v.behavior).toBe('deny');
  }, 30_000);

  it('a channel-origin task with no recorded capability is denied everything, not widened', async () => {
    const { channelCapability: _c, ...legacy } = base;
    const gate = await bootAndResume(legacy);
    expect((await gate('Read', { file_path: path.join(dir, 'x') }, {} as never)).behavior).toBe('deny');
  }, 30_000);
});
