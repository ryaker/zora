/**
 * #357: the check before "done" on the real task path, and the IMPOSSIBLE
 * list it feeds.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { Orchestrator } from '../../src/orchestrator/orchestrator.js';
import { DONE_CHECK_SYSTEM_PROMPT } from '../../src/orchestrator/done-check.js';
import { ImpossibleList } from '../../src/orchestrator/impossible-list.js';
import type {
  ZoraConfig, ZoraPolicy, LLMProvider, AuthStatus, QuotaStatus, AgentEvent, TaskContext, ProviderCapability, CostTier,
} from '../../src/types.js';

/** Answers tasks, revisions and checks differently, and records every call. */
class ScriptedProvider implements LLMProvider {
  readonly rank = 1;
  readonly capabilities: ProviderCapability[] = ['reasoning', 'coding', 'creative', 'search', 'structured-data'];
  readonly costTier: CostTier = 'included';
  calls: Array<{ kind: 'check' | 'revise' | 'task'; task: TaskContext }> = [];
  checkAnswers: string[] = [];
  /** #374: cards the first answer / the revision lay out with show_card. */
  taskCard: unknown;
  reviseCard: unknown;
  reviseText = 'revised answer';
  constructor(readonly name: string) {}
  async isAvailable(): Promise<boolean> { return true; }
  async checkAuth(): Promise<AuthStatus> { return { valid: true, expiresAt: null, canAutoRefresh: true, requiresInteraction: false }; }
  async getQuotaStatus(): Promise<QuotaStatus> { return { isExhausted: false, remainingRequests: null, cooldownUntil: null, healthScore: 1 }; }
  async *execute(task: TaskContext): AsyncGenerator<AgentEvent> {
    let text: string;
    if (task.systemPrompt === DONE_CHECK_SYSTEM_PROMPT) {
      this.calls.push({ kind: 'check', task });
      text = this.checkAnswers.shift() ?? 'PASS';
    } else if (task.task.startsWith('Before your answer was sent')) {
      this.calls.push({ kind: 'revise', task });
      if (this.reviseCard) await task.customTools?.find((t) => t.name === 'show_card')?.handler(this.reviseCard as Record<string, unknown>);
      text = this.reviseText;
    } else {
      this.calls.push({ kind: 'task', task });
      if (this.taskCard) await task.customTools?.find((t) => t.name === 'show_card')?.handler(this.taskCard as Record<string, unknown>);
      text = 'first answer';
    }
    yield { type: 'done', timestamp: new Date(), content: { text } };
  }
  async abort(): Promise<void> {}
}

function createTestConfig(): ZoraConfig {
  return {
    agent: {
      name: 'test-agent',
      workspace: '~/test-workspace',
      max_parallel_jobs: 1,
      default_timeout: '30m',
      heartbeat_interval: '60m',
      log_level: 'info',
      identity: { soul_file: '~/.zora/SOUL.md' },
      resources: { cpu_throttle_percent: 80, memory_limit_mb: 512, throttle_check_interval: '30s' },
    },
    providers: [
      {
        name: 'mock-primary',
        type: 'claude-sdk',
        rank: 1,
        capabilities: ['reasoning', 'coding'],
        cost_tier: 'included',
        enabled: true,
      },
      {
        name: 'mock-secondary',
        type: 'gemini-cli',
        rank: 2,
        capabilities: ['reasoning', 'coding'],
        cost_tier: 'free',
        enabled: true,
      },
    ],
    routing: { mode: 'respect_ranking' },
    failover: {
      enabled: true,
      auto_handoff: true,
      max_handoff_context_tokens: 4096,
      retry_after_cooldown: true,
      max_retries: 3,
      checkpoint_on_auth_failure: true,
      notify_on_failover: true,
    },
    memory: {
      long_term_file: 'memory/MEMORY.md',
      daily_notes_dir: 'memory/daily',
      items_dir: 'memory/items',
      categories_dir: 'memory/categories',
      context_days: 3,
      max_context_items: 10,
      max_category_summaries: 5,
      auto_extract_interval: 60,
      auto_extract: true,
    },
    security: {
      policy_file: 'policy.toml',
      audit_log: 'audit.jsonl',
      audit_hash_chain: true,
      audit_single_writer: true,
      integrity_check: false,
      integrity_interval: '1h',
      integrity_includes_tool_registry: false,
      leak_detection: true,
      sanitize_untrusted_content: true,
      jit_secret_decryption: false,
    },
    steering: {
      enabled: true,
      poll_interval: '5s',
      dashboard_port: 0,
      notify_on_flag: true,
      flag_timeout: '5m',
      auto_approve_low_risk: false,
      always_flag_irreversible: true,
    },
    notifications: {
      enabled: false,
      on_task_complete: false,
      on_error: false,
      on_failover: false,
      on_auth_expiry: false,
      on_all_providers_down: false,
    },
  };
}

function createTestPolicy(): ZoraPolicy {
  return {
    filesystem: { allowed_paths: [os.homedir()], denied_paths: [], resolve_symlinks: true, follow_symlinks: false },
    shell: { mode: 'allowlist', allowed_commands: ['ls'], denied_commands: [], split_chained_commands: true, max_execution_time: '1m' },
    actions: { reversible: [], irreversible: [], always_flag: [] },
    network: { allowed_domains: [], denied_domains: [], max_request_size: '10mb' },
  };
}


describe('check before done (#357)', () => {
  let tempDir: string;
  let provider: ScriptedProvider;
  let orchestrator: Orchestrator;

  const boot = async (patch: Partial<ZoraConfig> = {}) => {
    const config = { ...createTestConfig(), ...patch };
    // Background memory extraction would add its own provider calls.
    config.memory = { ...config.memory, auto_extract: false };
    config.providers = [{ name: 'main', type: 'ollama', rank: 1, capabilities: ['reasoning', 'coding', 'creative', 'search', 'structured-data'], cost_tier: 'free', enabled: true, model: 'model-a' } as ZoraConfig['providers'][number]];
    orchestrator = new Orchestrator({ config, policy: createTestPolicy(), providers: [provider], baseDir: tempDir, skipChannels: true });
    await orchestrator.boot();
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-donecheck-'));
    provider = new ScriptedProvider('main');
  });
  afterEach(async () => {
    await orchestrator.shutdown();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('a passing answer goes out unchanged after one cheap check', async () => {
    await boot();
    const out = await orchestrator.submitTask({ prompt: 'what is 2+2' });
    expect(out).toBe('first answer');
    expect(provider.calls.map((c) => c.kind)).toEqual(['task', 'check']);
    // the check is tool-less and sees the ask and the reply as data
    const check = provider.calls[1]!.task;
    expect(check.task).toContain('<request>');
    expect(check.task).toContain('what is 2+2');
    expect(check.task).toContain('first answer');
  });

  it('a failed check gets one revision; a revision that passes goes out clean', async () => {
    await boot();
    provider.checkAnswers = ['FAIL: no total given', 'PASS'];
    const out = await orchestrator.submitTask({ prompt: 'sum these' });
    expect(out).toBe('revised answer');
    expect(provider.calls.map((c) => c.kind)).toEqual(['task', 'check', 'revise', 'check']);
    expect(provider.calls[2]!.task.task).toContain('no total given');
    expect((await new ImpossibleList(tempDir).load()).entries).toHaveLength(0);
  });

  it('still failing after the revision: the reply says so and the task goes on the IMPOSSIBLE list', async () => {
    await boot();
    provider.checkAnswers = ['FAIL: no total given', 'FAIL: total still missing'];
    const out = await orchestrator.submitTask({ prompt: 'sum these' });
    expect(out).toMatch(/^revised answer/);
    expect(out).toContain('may not fully do what you asked: total still missing');
    expect(provider.calls.filter((c) => c.kind === 'revise')).toHaveLength(1);
    const data = await new ImpossibleList(tempDir).load();
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0]).toMatchObject({ task: 'sum these', failedOn: 'main/model-a', reason: 'total still missing' });
  });

  const CARD_A = { blocks: [{ type: 'text', markdown: 'winflex: main green' }] };
  const CARD_B = { blocks: [{ type: 'text', markdown: 'winflex: main green, 3 merged' }] };

  it('#374: the check and the reviser read the card; the caller gets the final card only', async () => {
    await boot();
    provider.taskCard = CARD_A;
    provider.checkAnswers = ['FAIL: merges missing', 'PASS'];
    const cards: unknown[] = [];
    await orchestrator.submitTask({ prompt: 'daily update', onReplyCard: (c) => cards.push(c) });
    expect(provider.calls[1]!.task.task).toContain('winflex: main green');
    expect(provider.calls[2]!.task.task).toContain('winflex: main green');
    // The revision laid out no card, so the first one is not posted with it.
    expect(cards).toEqual([]);
  });

  it('#374: a revision with its own card replaces the first', async () => {
    await boot();
    provider.taskCard = CARD_A;
    provider.reviseCard = CARD_B;
    provider.checkAnswers = ['FAIL: merges missing', 'PASS'];
    const cards: unknown[] = [];
    await orchestrator.submitTask({ prompt: 'daily update', onReplyCard: (c) => cards.push(c) });
    expect(cards).toEqual([CARD_B]);
  });

  it('#374: a revision that answers with only a card is kept', async () => {
    await boot();
    provider.taskCard = CARD_A;
    provider.reviseCard = CARD_B;
    provider.reviseText = '';
    provider.checkAnswers = ['FAIL: merges missing', 'PASS'];
    const cards: unknown[] = [];
    const out = await orchestrator.submitTask({ prompt: 'daily update', onReplyCard: (c) => cards.push(c) });
    expect(out).toBe('');
    expect(cards).toEqual([CARD_B]);
  });

  it('#374: a passing card answer hands its card over once', async () => {
    await boot();
    provider.taskCard = CARD_A;
    const cards: unknown[] = [];
    await orchestrator.submitTask({ prompt: 'daily update', onReplyCard: (c) => cards.push(c) });
    expect(cards).toEqual([CARD_A]);
  });

  it('#374: the IMPOSSIBLE list keeps the task, not a routine delivery note', async () => {
    await boot();
    provider.checkAnswers = ['FAIL: x', 'FAIL: y'];
    const { routineDeliveryNote } = await import('../../src/routines/routine-manager.js');
    await orchestrator.submitTask({ prompt: 'sum these', deliveryNote: routineDeliveryNote('r', { adapter: 'slack', channel: 'C1' }, { reportOnly: true, cards: false }) });
    // The model saw the note; the list keeps only the task.
    expect(provider.calls[0]!.task.task).toMatch(/^\[Scheduled run of your routine "r"[\s\S]*End of delivery note\.\]\n\nsum these$/);
    const data = await new ImpossibleList(tempDir).load();
    expect(data.entries[0]!.task).toBe('sum these');
  });

  it('an unreadable check never changes the answer', async () => {
    await boot();
    provider.checkAnswers = ['I think it is fine?'];
    expect(await orchestrator.submitTask({ prompt: 'x' })).toBe('first answer');
    expect(provider.calls.map((c) => c.kind)).toEqual(['task', 'check']);
  });

  it('[done_check] enabled = false turns it off', async () => {
    await boot({ done_check: { enabled: false } });
    expect(await orchestrator.submitTask({ prompt: 'x' })).toBe('first answer');
    expect(provider.calls.map((c) => c.kind)).toEqual(['task']);
  });

  it('the IMPOSSIBLE list is rerun read-only, pinned to the main model, and a pass marks it solved', async () => {
    await boot();
    provider.checkAnswers = ['FAIL: a', 'FAIL: b'];
    await orchestrator.submitTask({ prompt: 'hard task' });
    provider.calls = [];
    provider.checkAnswers = ['PASS'];
    // It just failed live on this very model, so the automatic pass has nothing new to try.
    expect((await orchestrator.rerunImpossible()).ran).toBe(0);
    const s = await orchestrator.rerunImpossible({ force: true });
    expect(s.ran).toBe(1);
    expect(s.solved).toHaveLength(1);
    // the rerun task itself skips the inline check (the sweep checks once)
    expect(provider.calls.map((c) => c.kind)).toEqual(['task', 'check']);
    expect(provider.calls[0]!.task.task).toMatch(/Do not change anything/);
    expect(provider.calls[0]!.task.origin).toMatchObject({ ownerInstructed: false, label: 'impossible-rerun' });
    // same model again: nothing to do
    expect((await orchestrator.rerunImpossible()).skipped).toBe('same_model');
  });
});
