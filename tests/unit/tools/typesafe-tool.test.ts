/** TypeSafe (Jev) tool: request shape, no credential handling, and one real call through the OneCLI gateway. */
import { describe, it, expect, vi } from 'vitest';
import { createTypesafeTool, TYPESAFE_URL, TYPESAFE_TOOL_NAME } from '../../../src/tools/typesafe-tool.js';
import { isOwnerDefaultTool } from '../../../src/channels/owner-defaults.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: vi.fn().mockReturnThis() };
  return { createLogger: vi.fn(() => l), getLogger: vi.fn(() => l), initLogger: vi.fn(() => l), resetLogger: vi.fn(), logger: l };
});

const questions = {
  department: { type: 'choice', instructions: 'Which team should handle this', criteria: { billing: 'Payments', technical: 'Bugs' } },
  frustration: { type: 'score', instructions: 'How frustrated', criteria: ['Calm', 'Civil', 'Angry'] },
  is_urgent: { type: 'noul', instructions: 'The message conveys urgency' },
};
const ticket = 'Our API integration returns 500 on every request and we cannot process orders.';

describe('typesafe_judge', () => {
  it('POSTs the documented body to the pinned URL and sets no Authorization header', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{"answers":{"is_urgent":{"type":"noul","noul":0.99}}}', { status: 200 }));
    const tool = createTypesafeTool({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const out = String(await tool.handler({ state: ticket, questions }));
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(TYPESAFE_URL);
    expect(init.method).toBe('POST');
    expect(JSON.stringify(init.headers).toLowerCase()).not.toContain('authorization');
    expect(JSON.parse(init.body)).toEqual({ state: ticket, model: 'jev-latest', questions });
    expect(out).toContain('untrusted="true"');
    expect(out).toContain('"noul":0.99');
  });

  it('rejects bad questions without a request, and drops unknown fields', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const tool = createTypesafeTool({ fetchImpl: fetchImpl as unknown as typeof fetch });
    for (const q of [
      { x: { type: 'box', instructions: 'find it' } },
      { x: { type: 'noul' } },
      { x: { type: 'choice', instructions: 'a', criteria: { only: 'one' } } },
      { x: { type: 'score', instructions: 'a', criteria: ['one'] } },
    ]) {
      expect(await tool.handler({ state: 's', questions: q })).toHaveProperty('error');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    await tool.handler({ state: 's', questions: { n: { type: 'noul', instructions: 'ok', headers: { Authorization: 'x' } } } });
    expect(JSON.parse(fetchImpl.mock.calls[0]![1].body).questions.n).toEqual({ type: 'noul', instructions: 'ok' });
  });

  it('a failed call is an error, never an answer; gateway denial says what to fix', async () => {
    const denied = vi.fn().mockResolvedValue(new Response('{"error":"access_restricted"}', { status: 403 }));
    const r1 = await createTypesafeTool({ fetchImpl: denied as unknown as typeof fetch }).handler({ state: 's', questions }) as Record<string, string>;
    expect(r1['error']).toMatch(/403.*OneCLI/);
    const down = vi.fn().mockRejectedValue(new Error('boom'));
    const r2 = await createTypesafeTool({ fetchImpl: down as unknown as typeof fetch }).handler({ state: 's', questions }) as Record<string, string>;
    expect(r2['error']).toMatch(/not an answer/);
  });

  it('is an owner default tool', () => {
    expect(isOwnerDefaultTool('mcp__zora-tools__typesafe_judge')).toBe(true);
    expect(isOwnerDefaultTool('mcp__evil__typesafe_judge')).toBe(false);
  });
});

// One real call through the OneCLI gateway (the key lives in the gateway as "TypeSafe (Jev)"; nothing here holds it).
// Opt-in: ZORA_TYPESAFE_LIVE=1 on a machine whose HTTPS goes through the gateway (NODE_USE_ENV_PROXY=1).
describe.skipIf(process.env['ZORA_TYPESAFE_LIVE'] !== '1')('typesafe_judge live, via OneCLI gateway', () => {
  it('answers a Noul, a Choice and a Score in one request', async () => {
    const res = await createTypesafeTool().handler({ state: ticket, questions });
    expect(res, JSON.stringify(res)).toBeTypeOf('string');
    const out = String(res);
    const body = JSON.parse(out.split('\n')[1]!);
    expect(body.answers.is_urgent.noul).toBeGreaterThan(0.5);
    expect(body.answers.department.choice).toBe('technical');
    expect(typeof body.answers.frustration.score).toBe('number');
  }, 60_000);
});
