/**
 * #396: a task that keeps calling tools must be told to wrap up and must get a
 * tools-off last turn, so it reports partial progress instead of "stopped
 * after N turns without a final answer".
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import os from 'node:os';
import { OllamaProvider } from '../../../src/providers/ollama-provider.js';
import type { TaskContext, AgentEvent, ProviderConfig } from '../../../src/types.js';

const bodies: Array<Record<string, unknown>> = [];
function stub() {
  bodies.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    bodies.push(body);
    const turn = body['tools']
      ? { content: '', tool_calls: [{ function: { name: 'Read', arguments: { file_path: '/tmp/x' } } }] }
      : { content: 'Finished 3 of 5 batches; 2 left.' };
    const lines = [
      JSON.stringify({ model: 'm', message: { role: 'assistant', content: turn.content, tool_calls: turn.tool_calls }, done: false }),
      JSON.stringify({ model: 'm', message: { role: 'assistant', content: '' }, done: true, eval_count: 1 }),
    ];
    return new Response(lines.join('\n') + '\n', { status: 200 });
  }));
}

const config = {
  name: 'ollama', type: 'ollama', rank: 1, capabilities: ['reasoning'],
  cost_tier: 'free', enabled: true, model: 'test-model', endpoint: 'http://ollama.test', max_turns: 10,
} as ProviderConfig;

const task: TaskContext = {
  jobId: 'job-396', task: 'triage', requiredCapabilities: [], complexity: 'simple',
  resourceType: 'reasoning', systemPrompt: '', memoryContext: [], history: [],
  canUseTool: async () => ({ behavior: 'allow' as const }),
};

afterEach(() => vi.unstubAllGlobals());

describe('Ollama turn-limit wrap-up (#396)', () => {
  it('warns at 80% and ends with a tools-off final answer instead of an error', async () => {
    stub();
    const events: AgentEvent[] = [];
    for await (const e of new OllamaProvider({ config, cwd: os.tmpdir() }).execute(task)) events.push(e);

    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    const done = events.find((e) => e.type === 'done');
    expect((done!.content as { text: string }).text).toMatch(/Finished 3 of 5/);
    expect(bodies).toHaveLength(10);
    // Turn 8 (80% of 10) carries the warning, with tools still offered.
    const userMsgs = (i: number) => (bodies[i]!['messages'] as Array<{ role: string; content: string }>).filter((m) => m.role === 'user').map((m) => m.content);
    expect(bodies[6]!['tools']).toBeDefined();
    expect(userMsgs(6).some((c) => /used 7 of 10 turns/.test(c))).toBe(false);
    expect(bodies[7]!['tools']).toBeDefined();
    expect(userMsgs(7).some((c) => /used 7 of 10 turns/.test(c))).toBe(true);
    // The last turn has no tools and the final-turn note.
    expect(bodies[9]!['tools']).toBeUndefined();
    expect(userMsgs(9).some((c) => /last turn \(10\/10\)/.test(c))).toBe(true);
  });
});
