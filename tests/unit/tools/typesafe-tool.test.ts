/** TypeSafe (Jev) tool: request shape, no credential handling, network policy, and one real call through the OneCLI gateway. */
import { describe, it, expect, vi } from 'vitest';
import { createTypesafeTool, gatewayTransport, networkAllowsHost, TYPESAFE_URL, type TypesafeTransport } from '../../../src/tools/typesafe-tool.js';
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
const ok = (text = '{"answers":{"is_urgent":{"type":"noul","noul":0.99}}}'): TypesafeTransport => vi.fn().mockResolvedValue({ status: 200, text });

describe('typesafe_judge', () => {
  it('sends the documented body and returns the answer wrapped as untrusted', async () => {
    const transport = ok();
    const out = String(await createTypesafeTool({ transport }).handler({ state: ticket, questions }));
    const body = (transport as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(JSON.parse(body)).toEqual({ state: ticket, model: 'jev-latest', questions });
    expect(body.toLowerCase()).not.toContain('authorization');
    expect(out).toContain('untrusted="true"');
    expect(out).toContain('"noul":0.99');
    expect(TYPESAFE_URL).toBe('https://api.typesafe.ai/v1/systemone');
  });

  it('rejects bad questions by throwing, without a request', async () => {
    const transport = ok();
    const tool = createTypesafeTool({ transport });
    for (const q of [
      { x: { type: 'box', instructions: 'find it' } },
      { x: { type: 'noul' } },
      { x: { type: 'choice', instructions: 'a', criteria: { only: 'one' } } },
      { x: { type: 'score', instructions: 'a', criteria: ['one'] } },
    ]) {
      await expect(tool.handler({ state: 's', questions: q })).rejects.toThrow();
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it('drops unknown fields but keeps own __proto__ ids and options', async () => {
    const transport = ok();
    const qs = JSON.parse('{"__proto__":{"type":"choice","instructions":"a","criteria":{"__proto__":"x","y":"z"},"headers":{"Authorization":"x"}}}');
    await createTypesafeTool({ transport }).handler({ state: 's', questions: qs });
    const sent = (transport as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(sent).toContain('"__proto__":{"type":"choice"');
    expect(sent).toContain('"criteria":{"__proto__":"x","y":"z"}');
    expect(sent).not.toContain('headers');
  });

  it('every failure throws (tool-error path), never an answer', async () => {
    const run = (t: TypesafeTransport) => createTypesafeTool({ transport: t }).handler({ state: 's', questions });
    await expect(run(vi.fn().mockResolvedValue({ status: 403, text: '{"error":"access_restricted"}' }))).rejects.toThrow(/403.*OneCLI/);
    await expect(run(vi.fn().mockResolvedValue({ status: 500, text: 'x' }))).rejects.toThrow(/500/);
    await expect(run(vi.fn().mockRejectedValue(new Error('boom')))).rejects.toThrow(/not an answer/);
    await expect(run(ok('{"a":"' + 'x'.repeat(41_000) + '"}'))).rejects.toThrow(/limit/);
  });

  it('refuses before sending when policy.toml [network] denies the host', async () => {
    const transport = ok();
    const locked = { allowed_domains: [], denied_domains: ['*'] };
    await expect(createTypesafeTool({ transport, network: locked }).handler({ state: 's', questions })).rejects.toThrow(/does not allow/);
    await expect(createTypesafeTool({ transport, network: { denied_domains: ['typesafe.ai'] } }).handler({ state: 's', questions })).rejects.toThrow(/does not allow/);
    expect(transport).not.toHaveBeenCalled();
    await createTypesafeTool({ transport, network: { allowed_domains: ['api.typesafe.ai'], denied_domains: ['*'] } }).handler({ state: 's', questions });
    await createTypesafeTool({ transport, network: { allowed_domains: [], denied_domains: [] } }).handler({ state: 's', questions });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(networkAllowsHost(undefined, 'api.typesafe.ai')).toBe(true);
  });

  it('the default transport refuses to go direct when no gateway proxy is configured', async () => {
    await expect(gatewayTransport({})('{}', AbortSignal.timeout(1000))).rejects.toThrow(/HTTPS_PROXY/);
  });

  it('is an owner default tool', () => {
    expect(isOwnerDefaultTool('mcp__zora-tools__typesafe_judge')).toBe(true);
    expect(isOwnerDefaultTool('mcp__evil__typesafe_judge')).toBe(false);
  });
});

// One real call through the OneCLI gateway (the key lives in the gateway as "TypeSafe (Jev)"; nothing here holds it).
// Opt-in: ZORA_TYPESAFE_LIVE=1 on a machine whose HTTPS_PROXY points at the gateway.
describe.skipIf(process.env['ZORA_TYPESAFE_LIVE'] !== '1')('typesafe_judge live, via OneCLI gateway', () => {
  it('answers a Noul, a Choice and a Score in one request', async () => {
    const out = String(await createTypesafeTool().handler({ state: ticket, questions }));
    const body = JSON.parse(out.split('\n')[1]!);
    expect(body.answers.is_urgent.noul).toBeGreaterThan(0.5);
    expect(body.answers.department.choice).toBe('technical');
    expect(typeof body.answers.frustration.score).toBe('number');
  }, 60_000);
});
