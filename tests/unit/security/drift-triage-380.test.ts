/**
 * #380 follow-up — strict goal drift refused every relabel in the 2026-12-12
 * 8 AM triage run ("Low mandate relevance (0% keyword overlap)"), ten times,
 * so nothing was filed. A triage routine's Gmail tools are exempt only when
 * the job's capability token lists them (an owner opt-in, `labels_gmail`).
 */
import { describe, it, expect } from 'vitest';
import os from 'node:os';
import { PolicyEngine } from '../../../src/security/policy-engine.js';
import { IntentCapsuleManager } from '../../../src/security/intent-capsule.js';
import { GMAIL_LABEL_ROUTINE_TOOLS, GMAIL_ROUTINE_TOOLS, isDriftSafeOptedInTriageCall } from '../../../src/security/tool-names.js';
import type { ZoraPolicy } from '../../../src/types.js';

const policy: ZoraPolicy = {
  filesystem: { allowed_paths: [os.homedir()], denied_paths: [], resolve_symlinks: true, follow_symlinks: false },
  shell: { mode: 'allowlist', allowed_commands: ['ls'], denied_commands: [], split_chained_commands: true, max_execution_time: '1m' },
  actions: { reversible: [], irreversible: [], always_flag: [] },
  network: { allowed_domains: [], denied_domains: [], max_request_size: '1mb' },
  drift_blocking_mode: 'strict',
};

const GOAL = 'Triage my inbox: sort each thread into a bucket and file it';
const RELABEL = { message_ids: ['18c2f0a1b2', '18c2f0a1b3'], add_label_ids: ['Label_42'], remove_label_ids: ['INBOX'] };

const call = (tool: string, input: Record<string, unknown>, allowed?: readonly string[]) => {
  const pe = new PolicyEngine(policy);
  const capsules = new IntentCapsuleManager('drift-380-secret');
  capsules.createCapsule(GOAL);
  pe.setIntentCapsuleManager(capsules);
  return pe.createCanUseTool(undefined, undefined, 'job-380', () => allowed)(tool, input, { signal: new AbortController().signal } as never);
};

describe('#380 follow-up: strict drift and an opted-in Gmail triage routine', () => {
  it('without the opt-in, a relabel off the goal is still a drift deny (the live failure)', async () => {
    const r = await call('mcp__google__batch_modify_gmail_message_labels', RELABEL);
    expect(r.behavior).toBe('deny');
    expect((r as { message: string }).message).toMatch(/Goal drift blocked \(strict mode\)/);
    // A read-only Gmail routine does not list the write tools either.
    expect((await call('mcp__google__batch_modify_gmail_message_labels', RELABEL, GMAIL_ROUTINE_TOOLS)).behavior).toBe('deny');
  });

  it('with labels_gmail, its relabel, draft and label tools run', async () => {
    for (const [tool, input] of [
      ['mcp__google__batch_modify_gmail_message_labels', RELABEL],
      ['mcp__google__modify_gmail_message_labels', { message_id: '18c2f0a1b2', remove_label_ids: ['INBOX'] }],
      ['mcp__google__draft_gmail_message', { subject: 'Re: invoice', body: 'Thanks' }],
      ['mcp__google__manage_gmail_label', { action: 'create', name: 'CoS/Jev/Junk' }],
    ] as const) {
      expect((await call(tool, input, GMAIL_LABEL_ROUTINE_TOOLS)).behavior).toBe('allow');
    }
  });

  it('does not reach send, another server, or a bare name, even with the opt-in', async () => {
    expect((await call('mcp__google__send_gmail_message', { to: 'x@example.com' }, GMAIL_LABEL_ROUTINE_TOOLS)).behavior).toBe('deny');
    expect(isDriftSafeOptedInTriageCall('mcp__evil__modify_gmail_message_labels', [...GMAIL_LABEL_ROUTINE_TOOLS, 'mcp__evil__modify_gmail_message_labels'])).toBe(false);
    expect(isDriftSafeOptedInTriageCall('modify_gmail_message_labels', GMAIL_LABEL_ROUTINE_TOOLS)).toBe(false);
    expect(isDriftSafeOptedInTriageCall('mcp__google__modify_gmail_message_labels', [])).toBe(false);
    expect(isDriftSafeOptedInTriageCall('mcp__google__modify_gmail_message_labels', undefined)).toBe(false);
  });
});
