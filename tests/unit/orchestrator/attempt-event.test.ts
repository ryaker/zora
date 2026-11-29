import { describe, it, expect } from 'vitest';
import { Orchestrator } from '../../../src/orchestrator/orchestrator.js';
import type { AgentEvent } from '../../../src/types.js';

// #289: _recordAttempt is private and pure (no `this` state), so exercise it
// directly rather than standing up a full orchestrator with failing providers.
const record = (Orchestrator.prototype as unknown as {
  _recordAttempt: (w: { append(e: AgentEvent): void }, p: string, n: string | null,
    norm: { category: string; safeMessage: string }, depth: number) => void;
})._recordAttempt;

describe('attempt events (#289)', () => {
  it('records provider, outcome, category and the safe message', () => {
    const got: AgentEvent[] = [];
    record.call(null, { append: e => got.push(e) }, 'claude', 'gemini',
      { category: 'rate_limit', safeMessage: 'Provider rate limited' }, 1);
    expect(got).toHaveLength(1);
    expect(got[0]!.type).toBe('attempt');
    expect(got[0]!.content).toEqual({
      provider: 'claude', outcome: 'failed_over', nextProvider: 'gemini',
      category: 'rate_limit', error: 'Provider rate limited', failoverDepth: 1,
    });
  });

  it('marks outcome failed when there is no next provider', () => {
    const got: AgentEvent[] = [];
    record.call(null, { append: e => got.push(e) }, 'ollama', null,
      { category: 'unknown', safeMessage: 'Provider error' }, 0);
    expect((got[0]!.content as { outcome: string }).outcome).toBe('failed');
  });
});

describe('attempt events stay out of model history (#289)', () => {
  it('orchestrator only appends them to the session writer', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../../../src/orchestrator/orchestrator.ts', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('private _recordAttempt'), src.indexOf('Tracks errors that have already'));
    expect(body).toContain('writer.append(');
    expect(body).not.toContain('history.push');
    expect(body).not.toContain('onEvent');
  });
});
