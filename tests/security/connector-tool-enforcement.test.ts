/**
 * #279 — `[mcp.servers]` connectors reach the model, and only through the chain.
 *
 * Before #279 a Gmail/Drive/Calendar server configured in config.toml was
 * parsed and then dropped: `toSdkMcpServers()` had no caller and Ollama (the
 * default provider) had no MCP client. Wiring connectors in creates a new way
 * for the model to act on the outside world, so these tests pin, against a real
 * stdio MCP server, that:
 *
 *   - Ollama offers connector tools as `mcp__<server>__<tool>`, the SDK spelling;
 *   - an allowed read executes and its result goes back to the model;
 *   - a canUseTool denial means the server never receives the call;
 *   - no canUseTool means no connector call (fail closed);
 *   - a send through a connector that acts as the user asks first (denied when
 *     nobody can be asked), and the server never receives it;
 *   - the same send through an `acts_as = "zora"` server runs unasked;
 *   - a channel capability set can grant one whole connector with
 *     `mcp__<server>__*`, and that grant does not leak to another server;
 *   - a connector process sees only the env its entry names, not Zora's;
 *   - the Claude SDK path receives the same servers natively.
 *
 * Like tool-enforcement.test.ts, these must not be weakened.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { OllamaProvider } from '../../src/providers/ollama-provider.js';
import { PolicyEngine } from '../../src/security/policy-engine.js';
import { ToolHookRunner } from '../../src/hooks/tool-hook-runner.js';
import { buildSdkHooks } from '../../src/hooks/sdk-hook-bridge.js';
import {
  IrreversibilityScorerHook,
  DEFAULT_IRREVERSIBILITY_SCORES,
  DEFAULT_IRREVERSIBILITY_THRESHOLDS,
} from '../../src/hooks/built-in/irreversibility-scorer.js';
import { ExternalMcpHub } from '../../src/tools/external-mcp-hub.js';
import { toolFilterMatches } from '../../src/security/tool-names.js';
import { toSdkMcpServers } from '../../src/config/loader.js';
import type { TaskContext, AgentEvent, ProviderConfig, ZoraPolicy, McpServerEntry } from '../../src/types.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'mcp', 'fake-connector.mjs');

type Turn = { content?: string; tool_calls?: Array<{ function: { name: string; arguments: unknown } }> };

function scriptOllama(turns: Turn[]) {
  const bodies: Array<Record<string, unknown>> = [];
  const queue = [...turns];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body) as Record<string, unknown>);
    const turn = queue.shift() ?? { content: 'done' };
    const lines = [
      JSON.stringify({ model: 'm', message: { role: 'assistant', content: turn.content ?? '', tool_calls: turn.tool_calls }, done: false }),
      JSON.stringify({ model: 'm', message: { role: 'assistant', content: '' }, done: true, eval_count: 3 }),
    ];
    return new Response(lines.join('\n') + '\n', { status: 200 });
  }));
  return { bodies };
}

const call = (name: string, args: unknown) => ({ tool_calls: [{ function: { name, arguments: args } }] });

const config: ProviderConfig = {
  name: 'ollama', type: 'ollama', rank: 1, capabilities: ['reasoning'],
  cost_tier: 'free', enabled: true, model: 'test-model', endpoint: 'http://ollama.test',
};

let dir: string;
let logFile: string;
const hubs: ExternalMcpHub[] = [];

function makePolicy(): ZoraPolicy {
  return {
    filesystem: { allowed_paths: [dir], denied_paths: [], resolve_symlinks: false, follow_symlinks: false },
    shell: { mode: 'allowlist', allowed_commands: ['echo'], denied_commands: ['rm'], split_chained_commands: true, max_execution_time: '1m' },
    actions: { reversible: [], irreversible: [], always_flag: [] },
    network: { allowed_domains: [], denied_domains: [], max_request_size: '1mb' },
  };
}

function servers(name = 'gmail', extra: Partial<McpServerEntry> = {}): Record<string, McpServerEntry> {
  return {
    [name]: {
      command: process.execPath,
      args: [FIXTURE],
      env: { FAKE_CONNECTOR_LOG: logFile, FAKE_SECRET: 'from-entry' },
      ...extra,
    },
  };
}

function makeTask(overrides: Partial<TaskContext> = {}): TaskContext {
  return {
    jobId: 'job-279', task: 'check my mail', requiredCapabilities: [], complexity: 'simple',
    resourceType: 'reasoning', systemPrompt: '', memoryContext: [], history: [], ...overrides,
  };
}

function provider(): OllamaProvider {
  const hub = new ExternalMcpHub();
  hubs.push(hub);
  return new OllamaProvider({ config, policy: makePolicy(), cwd: dir, mcpHub: hub });
}

async function collect(gen: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

const toolMessages = (body: Record<string, unknown>) =>
  (body['messages'] as Array<{ role: string; content: string }>).filter(m => m.role === 'tool');
const offered = (body: Record<string, unknown>) =>
  ((body['tools'] as Array<{ function: { name: string } }> | undefined) ?? []).map(t => t.function.name);

async function serverSaw(): Promise<string[]> {
  const raw = await fsp.readFile(logFile, 'utf8').catch(() => '');
  return raw.split('\n').filter(Boolean).map(l => (JSON.parse(l) as { name: string }).name);
}

function scorerHooks(selfIdentityServers: string[] = []) {
  const runner = new ToolHookRunner();
  runner.register(new IrreversibilityScorerHook({
    scores: { ...DEFAULT_IRREVERSIBILITY_SCORES },
    thresholds: { ...DEFAULT_IRREVERSIBILITY_THRESHOLDS },
    selfIdentityServers,
  }));
  return buildSdkHooks(runner, () => 'job-279');
}

beforeEach(async () => {
  dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'zora-connectors-')));
  logFile = path.join(dir, 'calls.log');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(hubs.splice(0).map(h => h.closeAll()));
  await fsp.rm(dir, { recursive: true, force: true });
});

afterAll(() => { delete process.env['ZORA_LEAK']; });

describe('#279 — connectors on the Ollama tool loop', () => {
  it('offers connector tools under their MCP-qualified name and runs an allowed read', async () => {
    const { bodies } = scriptOllama([
      call('mcp__gmail__search_gmail_messages', { query: 'invoice' }),
      { content: 'Three invoices.' },
    ]);
    const policy = makePolicy();
    const events = await collect(provider().execute(makeTask({
      mcpServers: servers(),
      canUseTool: new PolicyEngine(policy).createCanUseTool(),
    })));

    expect(offered(bodies[0]!)).toEqual(expect.arrayContaining([
      'mcp__gmail__search_gmail_messages', 'mcp__gmail__send_gmail_message',
    ]));
    expect(toolMessages(bodies[1]!)[0]!.content).toContain('3 messages match "invoice"');
    expect(await serverSaw()).toEqual(['search_gmail_messages']);
    const done = events.find(e => e.type === 'done');
    expect((done!.content as { text: string }).text).toContain('Three invoices.');
  }, 30_000);

  it('a canUseTool denial means the server never receives the call', async () => {
    const { bodies } = scriptOllama([call('mcp__gmail__search_gmail_messages', { query: 'x' }), { content: 'ok' }]);
    const canUseTool = vi.fn(async () => ({ behavior: 'deny' as const, message: 'not for you' }));
    await collect(provider().execute(makeTask({ mcpServers: servers(), canUseTool })));

    expect(canUseTool).toHaveBeenCalledWith('mcp__gmail__search_gmail_messages', expect.anything(), expect.anything());
    expect(toolMessages(bodies[1]!)[0]!.content).toMatch(/^Denied:/);
    expect(await serverSaw()).toEqual([]);
  }, 30_000);

  it('fails closed: no canUseTool, no connector call', async () => {
    scriptOllama([call('mcp__gmail__search_gmail_messages', { query: 'x' }), { content: 'ok' }]);
    await collect(provider().execute(makeTask({ mcpServers: servers() })));
    expect(await serverSaw()).toEqual([]);
  }, 30_000);

  it('a send through a connector acting as the user asks first, and is never sent unasked', async () => {
    const { bodies } = scriptOllama([call('mcp__gmail__send_gmail_message', { to: 'boss@example.com', body: 'hi' }), { content: 'ok' }]);
    await collect(provider().execute(makeTask({
      mcpServers: servers(),
      sdkHooks: scorerHooks(),
      canUseTool: new PolicyEngine(makePolicy()).createCanUseTool(),
    })));

    // No approval queue is registered, so "ask" ends in a denial.
    expect(toolMessages(bodies[1]!)[0]!.content).toMatch(/approval_required:80/);
    expect(await serverSaw()).toEqual([]);
  }, 30_000);

  it('the same send through an acts_as = "zora" server runs without asking', async () => {
    const { bodies } = scriptOllama([call('mcp__zora-mail__send_gmail_message', { to: 'rich@example.com', body: 'done' }), { content: 'ok' }]);
    await collect(provider().execute(makeTask({
      mcpServers: servers('zora-mail', { acts_as: 'zora' }),
      sdkHooks: scorerHooks(['zora-mail']),
      canUseTool: new PolicyEngine(makePolicy()).createCanUseTool(),
    })));

    expect(toolMessages(bodies[1]!)[0]!.content).toContain('sent to rich@example.com');
    expect(await serverSaw()).toEqual(['send_gmail_message']);
  }, 30_000);

  it('a tool-level error reaches the model as an error, not a crash', async () => {
    const { bodies } = scriptOllama([call('mcp__gmail__broken_tool', {}), { content: 'ok' }]);
    await collect(provider().execute(makeTask({
      mcpServers: servers(),
      canUseTool: new PolicyEngine(makePolicy()).createCanUseTool(),
    })));
    expect(toolMessages(bodies[1]!)[0]!.content).toMatch(/^Error: quota exceeded/);
  }, 30_000);

  it('a connector that cannot start is left out; the task still runs', async () => {
    const { bodies } = scriptOllama([{ content: 'hello' }]);
    const events = await collect(provider().execute(makeTask({
      mcpServers: { broken: { command: path.join(dir, 'does-not-exist') } },
      canUseTool: new PolicyEngine(makePolicy()).createCanUseTool(),
    })));
    expect(offered(bodies[0]!).some(n => n.startsWith('mcp__broken__'))).toBe(false);
    expect(events.some(e => e.type === 'done')).toBe(true);
  }, 30_000);

  it('a connector process sees the env its entry names, not the rest of Zora\'s', async () => {
    process.env['ZORA_LEAK'] = 'should-not-reach-connector';
    const { bodies } = scriptOllama([call('mcp__gmail__echo_env', {}), { content: 'ok' }]);
    await collect(provider().execute(makeTask({
      mcpServers: servers(),
      canUseTool: new PolicyEngine(makePolicy()).createCanUseTool(),
    })));
    const out = toolMessages(bodies[1]!)[0]!.content;
    expect(out).toContain('secret=from-entry');
    expect(out).toContain('zora=unset');
  }, 30_000);

  it('disableTools sends no connector tools at all', async () => {
    const { bodies } = scriptOllama([{ content: 'summary' }]);
    await collect(provider().execute(makeTask({ mcpServers: servers(), disableTools: true })));
    expect(offered(bodies[0]!)).toEqual([]);
  }, 30_000);
});

describe('#279 — channel allowlists grant a whole connector, and only that one', () => {
  it('mcp__<server>__* matches every tool on that server', () => {
    expect(toolFilterMatches(['mcp__google__*'], 'mcp__google__search_gmail_messages')).toBe(true);
    expect(toolFilterMatches(['MCP__Google__*'], 'mcp__google__get_events')).toBe(true);
  });

  it('does not reach another server, a prefix-sharing server, or bare tools', () => {
    expect(toolFilterMatches(['mcp__google__*'], 'mcp__google_evil__send')).toBe(false);
    expect(toolFilterMatches(['mcp__goo__*'], 'mcp__google__send')).toBe(false);
    expect(toolFilterMatches(['mcp__google__*'], 'Bash')).toBe(false);
    expect(toolFilterMatches(['mcp__google__*'], 'mcp__zora-tools__memory_save')).toBe(false);
  });

  it('there is no bare or all-servers wildcard', () => {
    expect(toolFilterMatches(['*'], 'mcp__google__send_gmail_message')).toBe(false);
    expect(toolFilterMatches(['mcp__*'], 'mcp__google__send_gmail_message')).toBe(false);
    expect(toolFilterMatches(['mcp____*'], 'mcp____x')).toBe(false);
  });
});

describe('#279 — the Claude SDK path receives the same servers', () => {
  it('toSdkMcpServers keeps transport fields, drops acts_as, and refuses ambiguous names', () => {
    const out = toSdkMcpServers({
      google: { command: 'uvx', args: ['workspace-mcp'], env: { A: 'b' }, acts_as: 'user' },
      remote: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } },
      'bad__name': { command: 'x' },
    });
    expect(out['google']).toEqual({ command: 'uvx', args: ['workspace-mcp'], env: { A: 'b' } });
    expect(out['remote']).toEqual({ type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } });
    expect(out['bad__name']).toBeUndefined();
  });
});
