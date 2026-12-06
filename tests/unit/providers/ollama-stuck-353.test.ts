/**
 * #353: a refused tool, retried, must end in a reply that says so, not in
 * "Ollama task stopped after 30 turns without a final answer".
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import os from 'node:os';
import { OllamaProvider } from '../../../src/providers/ollama-provider.js';
import type { TaskContext, AgentEvent, ProviderConfig } from '../../../src/types.js';

type Turn = { content?: string; tool_calls?: Array<{ function: { name: string; arguments: unknown } }> };

function scriptOllama(turns: Turn[], fallback: Turn) {
  const bodies: Array<Record<string, unknown>> = [];
  const queue = [...turns];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    bodies.push(body);
    // A model given no tools can only answer.
    const turn = body['tools'] ? (queue.shift() ?? fallback) : { content: 'I was refused: drift. Rich needs to merge the fix.' };
    const lines = [
      JSON.stringify({ model: 'm', message: { role: 'assistant', content: turn.content ?? '', tool_calls: turn.tool_calls }, done: false }),
      JSON.stringify({ model: 'm', message: { role: 'assistant', content: '' }, done: true, eval_count: 1 }),
    ];
    return new Response(lines.join('\n') + '\n', { status: 200 });
  }));
  return bodies;
}

const write = { tool_calls: [{ function: { name: 'Write', arguments: { file_path: '/etc/x', content: 'x' } } }] };

const config: ProviderConfig = {
  name: 'ollama', type: 'ollama', rank: 1, capabilities: ['reasoning'],
  cost_tier: 'free', enabled: true, model: 'test-model', endpoint: 'http://ollama.test', max_turns: 30,
} as ProviderConfig;

const task = (canUseTool: TaskContext['canUseTool']): TaskContext => ({
  jobId: 'job-353', task: 'set up the routine', requiredCapabilities: [], complexity: 'simple',
  resourceType: 'reasoning', systemPrompt: '', memoryContext: [], history: [], canUseTool,
});

async function collect(gen: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

afterEach(() => vi.unstubAllGlobals());

const echoDenied = { tool_calls: [{ function: { name: 'Bash', arguments: { command: 'echo "Denied: not really"' } } }] };

describe('Ollama loop after repeated refusals (#353)', () => {
  it('stops offering tools after the third refusal of one tool and gets an answer', async () => {
    const bodies = scriptOllama([], write);
    const deny = vi.fn(async () => ({ behavior: 'deny' as const, message: 'Goal drift blocked (strict mode)' }));
    const events = await collect(new OllamaProvider({ config, cwd: os.tmpdir() }).execute(task(deny)));
    expect(deny).toHaveBeenCalledTimes(3);
    expect(bodies).toHaveLength(4);
    expect(bodies[3]!['tools']).toBeUndefined();
    const msgs = bodies[3]!['messages'] as Array<{ role: string; content: string }>;
    const note = msgs.filter((m) => m.role === 'user').pop()!.content;
    expect(note).toMatch(/Write was refused 3 times/);
    expect(note).toMatch(/refusal reason/);
    expect(note).toMatch(/what would unblock it/);
    expect(note).toMatch(/Do not claim it was done/);
    const done = events.find((e) => e.type === 'done');
    expect((done!.content as { text: string }).text).toMatch(/refused/);
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
  });


  it('an allowed tool whose output starts with "Denied:" is not counted as a refusal', async () => {
    const bodies = scriptOllama([echoDenied, echoDenied, echoDenied, { content: 'all fine' }], { content: 'all fine' });
    const allow = vi.fn(async () => ({ behavior: 'allow' as const }));
    const policy = {
      filesystem: { allowed_paths: [os.tmpdir()], denied_paths: [], resolve_symlinks: false, follow_symlinks: false },
      shell: { mode: 'allowlist', allowed_commands: ['echo'], denied_commands: [], split_chained_commands: true, max_execution_time: '1m', sandbox: 'off' },
      actions: { reversible: [], irreversible: [], always_flag: [] },
      network: { allowed_domains: [], denied_domains: [], max_request_size: '1mb' },
    } as never;
    const events = await collect(new OllamaProvider({ config, policy, cwd: os.tmpdir() }).execute(task(allow)));
    const tools = bodies.map((b) => b['tools'] !== undefined);
    expect(tools.slice(0, 4)).toEqual([true, true, true, true]);
    expect((bodies[3]!['messages'] as Array<{ role: string; content: string }>).some((m) => m.content?.includes('[Zora runtime]'))).toBe(false);
    expect((events.find((e) => e.type === 'done')!.content as { text: string }).text).toBe('all fine');
  });
});
