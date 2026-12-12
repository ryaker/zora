/**
 * #380 — which Gmail triage actions still ask the owner when a routine runs
 * unattended. Uses the real IrreversibilityScorerHook (no approval queue is
 * registered, as in a routine run with nobody to ask, so "asks" shows as a
 * denial). Synthetic arguments only; no Gmail access.
 */
import { describe, it, expect } from 'vitest';
import {
  IrreversibilityScorerHook,
  DEFAULT_IRREVERSIBILITY_SCORES,
  DEFAULT_IRREVERSIBILITY_THRESHOLDS,
} from '../../../src/hooks/built-in/irreversibility-scorer.js';

const hook = new IrreversibilityScorerHook({
  scores: { ...DEFAULT_IRREVERSIBILITY_SCORES },
  thresholds: { ...DEFAULT_IRREVERSIBILITY_THRESHOLDS },
});
const run = (tool: string, args: Record<string, unknown>) =>
  hook.run({ jobId: 'routine:triage', tool: `mcp__google__${tool}`, arguments: args });

describe('#380 Gmail triage actions vs the approval scorer (unattended routine)', () => {
  it.each([
    ['modify_gmail_message_labels', { message_id: 'm1', add_label_ids: ['STARRED'], remove_label_ids: ['INBOX'] }],
    ['batch_modify_gmail_message_labels', { message_ids: ['m1', 'm2'], remove_label_ids: ['UNREAD'] }],
    ['draft_gmail_message', { subject: 'Re: hi', body: 'thanks' }],
    ['manage_gmail_label', { action: 'create', name: 'Receipts' }],
    ['get_gmail_attachment_content', { message_id: 'm1', attachment_id: 'a1' }],
    ['manage_gmail_filter', { action: 'create', criteria: { from: 'a@example.test' }, filter_action: { add_label_ids: ['Label_1'] } }],
  ])('%s runs without asking', async (tool, args) => {
    expect((await run(tool, args)).allow).toBe(true);
  });

  it('a draft addressed to someone scores as a send and is refused when nobody can approve', async () => {
    const r = await run('draft_gmail_message', { to: 'person@example.test', subject: 's', body: 'b' });
    expect(r.allow).toBe(false);
    expect(r.reason).toMatch(/approval_required/);
  });

  it('a filter that forwards mail is refused (top-level or nested), so no persistent forward can be set up unattended', async () => {
    for (const args of [
      { action: 'create', forward_to: 'person@example.test' },
      { action: 'create', filter_action: { forward: 'person@example.test' } },
    ]) {
      const r = await run('manage_gmail_filter', args);
      expect(r.allow).toBe(false);
      expect(r.reason).toMatch(/approval_required/);
    }
  });

  it('send_gmail_message is never reachable by the allowlist and also asks at the scorer', async () => {
    const r = await run('send_gmail_message', { to: 'person@example.test', subject: 's', body: 'b' });
    expect(r.allow).toBe(false);
  });
});
