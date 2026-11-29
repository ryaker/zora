import { describe, it, expect, vi } from 'vitest';
import { ApprovalQueue, DEFAULT_APPROVAL_CONFIG } from '../../../src/core/approval-queue.js';

// #198: allow-30m / allow-session cover only the tool+job the approver saw.
function queue() {
  const q = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true, timeoutMs: 60_000, flagThreshold: 80 });
  let last = '';
  q.setSendHandler(async (m) => { last = m; return 1; });
  return { q, token: () => /ZORA-[A-Z0-9]{4}/.exec(last)![0], sent: () => last };
}
const base = { action: 'a', score: 50, jobId: 'j1', tool: 'Bash' };

describe.each(['allow-30m', 'allow-session'] as const)('blanket %s is scoped (#198)', (decision) => {
  async function approved() {
    const h = queue();
    const p = h.q.request(base);
    await vi.waitFor(() => expect(h.sent()).not.toBe(''));
    h.q.handleReply(h.token(), decision);
    await p;
    return h;
  }

  it('re-covers the same tool in the same job below the ceiling', async () => {
    const { q } = await approved();
    await expect(q.request({ ...base, action: 'other' })).resolves.toBe(true);
  });

  it('does not cover a different tool', async () => {
    const { q } = await approved();
    const p = q.request({ ...base, tool: 'Write' });
    expect(q.getPendingCount()).toBe(1);
    void p;
  });

  it('does not cover a different job', async () => {
    const { q } = await approved();
    void q.request({ ...base, jobId: 'j2' });
    expect(q.getPendingCount()).toBe(1);
  });

  it('still never covers scores at or above the ceiling', async () => {
    const { q } = await approved();
    void q.request({ ...base, score: 80 });
    expect(q.getPendingCount()).toBe(1);
  });

  it('canDecide does not report a blanket for an unnamed tool', async () => {
    const { q } = await approved();
    q.clearSendHandler();
    expect(q.canDecide({ score: 50 })).toBe(false);
    expect(q.canDecide({ score: 50, tool: 'Bash', jobId: 'j1' })).toBe(true);
  });
});

describe('config pre-activated session blanket stays unscoped', () => {
  it('covers any tool below maxScore', async () => {
    const { q } = queue();
    q.setSessionBlanketAllow(40);
    await expect(q.request({ ...base, score: 30, tool: 'Anything', jobId: 'zz' })).resolves.toBe(true);
  });
});

describe('reply grants do not disturb the configured low-risk blanket (#296)', () => {
  it.each(['allow-30m', 'allow-session'] as const)('%s leaves auto_approve_low_risk intact, even after 30m', async (decision) => {
    vi.useFakeTimers();
    try {
      const h = queue();
      h.q.setSessionBlanketAllow(40);
      const p = h.q.request({ ...base, score: 60 }); // above the config blanket -> asks
      await vi.waitFor(() => expect(h.sent()).not.toBe(''));
      h.q.handleReply(h.token(), decision);
      await p;
      vi.advanceTimersByTime(31 * 60 * 1000);
      // any tool/job, low risk: still auto-approved
      await expect(h.q.request({ ...base, score: 30, tool: 'Write', jobId: 'other' })).resolves.toBe(true);
      // the reply grant stays scoped to Bash/j1
      expect(h.q.canDecide({ score: 60, tool: 'Write', jobId: 'other' })).toBe(true); // via sendFn only
      void h.q.request({ ...base, score: 60, tool: 'Write', jobId: 'other' });
      expect(h.q.getPendingCount()).toBe(1);
    } finally { vi.useRealTimers(); }
  });
});
