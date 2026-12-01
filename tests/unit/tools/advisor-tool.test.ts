import { describe, it, expect, vi } from 'vitest';
import { createAdvisorTool, advisorJobContext, ADVISOR_EXHAUSTED_MESSAGE, ADVISOR_UNAVAILABLE_MESSAGE, ADVISOR_COOLDOWN_MS, AdvisorProviderMismatchError } from '../../../src/tools/advisor-tool.js';
import { LeakDetector } from '../../../src/security/leak-detector.js';
import { DEFAULT_ADVISOR_MODEL } from '../../../src/providers/model-defaults.js';

const mk = (over: Record<string, unknown> = {}, ask = vi.fn(async () => 'use option 2')) => {
  const audit = vi.fn();
  const tool = createAdvisorTool({ config: { enabled: true, ...over }, ask, leakDetector: new LeakDetector(), audit });
  return { tool, ask, audit };
};
const call = (tool: ReturnType<typeof mk>['tool'], job: string, input: Record<string, unknown> = { question: 'q?' }) =>
  advisorJobContext.run(job, () => tool.handler(input));

describe('consult_advisor (#261)', () => {
  it('asks the default advisor model and returns text', async () => {
    const { tool, ask } = mk();
    expect(await call(tool, 'j1', { question: 'which?', context: 'ctx', options: ['a', 'b'] })).toEqual({ advice: 'use option 2' });
    const [prompt, model] = ask.mock.calls[0] as unknown as [string, string];
    expect(model).toBe(DEFAULT_ADVISOR_MODEL);
    expect(prompt).toContain('1. a');
    expect(prompt).toContain('ctx');
  });

  it('caps calls per task without failing the task', async () => {
    const { tool, ask } = mk({ max_calls_per_task: 2 });
    await call(tool, 'j1'); await call(tool, 'j1');
    expect(await call(tool, 'j1')).toMatchObject({ advice: ADVISOR_EXHAUSTED_MESSAGE, budget_exhausted: true });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(await call(tool, 'j2')).toEqual({ advice: 'use option 2' });
  });

  it('caps calls per day across tasks', async () => {
    const { tool, ask } = mk({ max_calls_per_day: 2 });
    await call(tool, 'a'); await call(tool, 'b');
    expect(await call(tool, 'c')).toMatchObject({ budget_exhausted: true });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('withholds advice containing a secret', async () => {
    const { tool } = mk({}, vi.fn(async () => 'key AKIAABCDEFGHIJKLMNOP'));
    const r = await call(tool, 'j') as { error?: string; advice?: string };
    expect(r.advice).toBeUndefined();
    expect(r.error).toContain('withheld');
  });

  it.each(['402 credit balance too low', '429 usage limit', '400 bad request', 'timeout', 'ECONNRESET', 'no credential'])(
    'proceeds without advice (no error, no throw) when the advisor fails: %s',
    async (msg) => {
      const { tool, audit } = mk({}, vi.fn(async () => { throw new Error(msg); }));
      expect(await call(tool, 'j')).toEqual({ advice: ADVISOR_UNAVAILABLE_MESSAGE, unavailable: true });
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error' }));
    },
  );

  it('does not retry after a failure until the cooldown passes', async () => {
    let t = new Date('2026-12-01T10:00:00Z').getTime();
    const ask = vi.fn<(p: string, m: string) => Promise<string>>()
      .mockRejectedValueOnce(new Error('429'))
      .mockResolvedValue('ok now');
    const tool = createAdvisorTool({ config: {}, ask, leakDetector: new LeakDetector(), now: () => new Date(t) });
    await call(tool, 'j1');
    expect(await call(tool, 'j2')).toMatchObject({ unavailable: true });
    expect(ask).toHaveBeenCalledTimes(1);
    t += ADVISOR_COOLDOWN_MS + 1;
    expect(await call(tool, 'j3')).toEqual({ advice: 'ok now' });
  });

  it('works with an empty config, i.e. on by default (no opt-in flag needed)', async () => {
    const tool = createAdvisorTool({ config: {}, ask: async () => 'go', leakDetector: new LeakDetector() });
    expect(await call(tool, 'j')).toEqual({ advice: 'go' });
  });

  it('clears per-task counts when the day rolls over', async () => {
    let t = new Date('2026-12-01T10:00:00Z').getTime();
    const tool = createAdvisorTool({ config: { max_calls_per_task: 1 }, ask: async () => 'a', leakDetector: new LeakDetector(), now: () => new Date(t) });
    await call(tool, 'same');
    expect(await call(tool, 'same')).toMatchObject({ budget_exhausted: true });
    t += 24 * 3600 * 1000;
    expect(await call(tool, 'same')).toEqual({ advice: 'a' });
  });

  it('requires a question and audits every call', async () => {
    const { tool, audit } = mk();
    expect(await call(tool, 'j', {})).toEqual({ error: 'question is required' });
    await call(tool, 'j');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'ok', model: DEFAULT_ADVISOR_MODEL }));
  });
});

describe('consult_advisor provider mismatch (#341)', () => {
  it('soft-fails and counts nothing when a non-advisor provider was routed', async () => {
    const ask = vi.fn<(p: string, m: string) => Promise<string>>()
      .mockRejectedValueOnce(new AdvisorProviderMismatchError('required "claude" but router selected "ollama"'))
      .mockResolvedValue('real advice');
    const audit = vi.fn();
    const tool = createAdvisorTool({ config: { max_calls_per_task: 1, max_calls_per_day: 1 }, ask, leakDetector: new LeakDetector(), audit });
    expect(await call(tool, 'j')).toEqual({ advice: ADVISOR_UNAVAILABLE_MESSAGE, unavailable: true });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'provider_mismatch' }));
    // Caps untouched and no cooldown: the very next call goes through.
    expect(await call(tool, 'j')).toEqual({ advice: 'real advice' });
  });
});
