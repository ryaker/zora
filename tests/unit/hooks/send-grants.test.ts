/**
 * #309 — send_message grants: a job grant naming exact destinations skips the
 * send prompt; anything else (other destination, no destination, no grant,
 * failed audit write) still asks, and with no queue that is a denial.
 */
import { describe, it, expect } from 'vitest';
import {
  IrreversibilityScorerHook,
  DEFAULT_IRREVERSIBILITY_SCORES,
  DEFAULT_IRREVERSIBILITY_THRESHOLDS,
} from '../../../src/hooks/built-in/irreversibility-scorer.js';
import { extractSendDestinations, findCoveringGrant, type ActionGrant } from '../../../src/security/action-grants.js';

const grant: ActionGrant = { id: 'routine:r:send_message:0', action: 'send_message', destinations: ['#ops', 'C123'] };

function hook(grants: ActionGrant[] | undefined, auditOk = true) {
  const audited: string[] = [];
  const h = new IrreversibilityScorerHook({
    scores: { ...DEFAULT_IRREVERSIBILITY_SCORES },
    thresholds: { ...DEFAULT_IRREVERSIBILITY_THRESHOLDS },
  });
  h.setGrantSource(() => grants, async (_j, id) => { if (auditOk) audited.push(id); return auditOk; });
  return { h, audited };
}
const send = (h: IrreversibilityScorerHook, args: Record<string, unknown>) =>
  h.run({ jobId: 'j', tool: 'send_message', arguments: args });

describe('#309 send grants', () => {
  it('skips the prompt for a granted destination and audits it', async () => {
    const { h, audited } = hook([grant]);
    expect((await send(h, { channel: '#ops', text: 'hi' })).allow).toBe(true);
    expect(audited).toEqual([grant.id]);
  });

  it('still asks (denies with no queue) for any other destination', async () => {
    const { h, audited } = hook([grant]);
    expect((await send(h, { channel: '#ops-private' })).allow).toBe(false);
    expect((await send(h, { channel: '#ops', cc: 'someone@x.com' })).allow).toBe(false);
    expect(audited).toEqual([]);
  });

  it('fails closed with no destination, no grant, or a failed audit write', async () => {
    expect((await send(hook([grant]).h, { text: 'hi' })).allow).toBe(false);
    expect((await send(hook(undefined).h, { channel: '#ops' })).allow).toBe(false);
    expect((await send(hook([grant], false).h, { channel: '#ops' })).allow).toBe(false);
  });

  it('never honours an unconstrained send grant', () => {
    expect(findCoveringGrant([{ id: 'x', action: 'send_message' }], 'send_message', { channel: '#ops' })).toBeNull();
  });

  it.each(['user', 'users', 'email', 'address', 'phone', 'conversation', 'channel_name', 'webhook_url', 'To'])(
    'does not match when an unrecognised destination-like key (%s) rides along (#313)',
    async (key) => {
      const { h, audited } = hook([grant]);
      expect((await send(h, { channel: '#ops', [key]: 'someone-else' })).allow).toBe(false);
      expect(audited).toEqual([]);
    },
  );

  it('still matches with unrelated keys such as text and thread_ts', async () => {
    const { h } = hook([grant]);
    expect((await send(h, { channel: '#ops', text: 'hi', thread_ts: '1.2', blocks: [] })).allow).toBe(true);
  });

  it('extractSendDestinations rejects non-string and empty values', () => {
    expect(extractSendDestinations({ to: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(extractSendDestinations({ to: 5 })).toBeNull();
    expect(extractSendDestinations({ to: [''] })).toBeNull();
    expect(extractSendDestinations({})).toBeNull();
  });
});
