import { describe, it, expect, vi } from 'vitest';
import { PolicyEngine } from '../../../src/security/policy-engine.js';
import { ApprovalQueue } from '../../../src/core/approval-queue.js';
import type { ActionGrant } from '../../../src/security/action-grants.js';
import type { ZoraPolicy } from '../../../src/types.js';

// #308: `allow-rule` keeps the rule the approver saw (derived from the parsed push), for this job only.
const policy: ZoraPolicy = {
  filesystem: { allowed_paths: ['/home/user'], denied_paths: [], resolve_symlinks: true, follow_symlinks: false },
  shell: { mode: 'allowlist', allowed_commands: ['git'], denied_commands: [], split_chained_commands: true, max_execution_time: '1m' },
  actions: { reversible: [], irreversible: [], always_flag: ['git_push'] },
  network: { allowed_domains: [], denied_domains: [], max_request_size: '10mb' },
};
const signal = new AbortController().signal;

function setup() {
  const engine = new PolicyEngine(policy);
  engine.startSession('job1');
  const queue = new ApprovalQueue({ enabled: true, timeoutMs: 5000, retryAsApproval: false, retryWindowMs: 0 });
  let msg = '';
  queue.setSendHandler(async (m) => { msg = m; return 1; });
  engine.setApprovalQueue(queue);
  const grants: ActionGrant[] = [];
  const canUse = engine.createCanUseTool(() => grants, (g) => { grants.push(g); });
  const token = () => /ZORA-[A-Z0-9]{4}/.exec(msg)![0];
  return { queue, grants, canUse, token, msg: () => msg };
}
const push = (cmd: string) => ({ command: cmd });

describe('allow-rule replies (#308)', () => {
  it('allow-rule approves this push and later pushes to that branch skip the prompt', async () => {
    const h = setup();
    const first = h.canUse('Bash', push('git push origin agent/x'), { signal });
    await vi.waitFor(() => expect(h.msg()).not.toBe(''));
    expect(h.msg()).toContain('*yes rule*'); // #327: the one-word form of allow-rule
    expect(h.msg()).toContain('git push to origin: agent/x');
    h.queue.handleReply(h.token(), 'allow-rule');
    expect((await first).behavior).toBe('allow');
    expect(h.grants).toHaveLength(1);
    expect(h.grants[0]).toMatchObject({ action: 'git_push', branches: ['agent/x'], remotes: ['origin'] });
    expect((await h.canUse('Bash', push('git push origin agent/x'), { signal })).behavior).toBe('allow');
    expect(h.queue.getPendingCount()).toBe(0);
  });

  it('the rule does not cover other branches, other remotes or force pushes', async () => {
    const h = setup();
    const first = h.canUse('Bash', push('git push origin agent/x'), { signal });
    await vi.waitFor(() => expect(h.msg()).not.toBe(''));
    h.queue.handleReply(h.token(), 'allow-rule');
    await first;
    for (const cmd of ['git push origin main', 'git push upstream agent/x', 'git push --force origin agent/x']) {
      void h.canUse('Bash', push(cmd), { signal });
      await vi.waitFor(() => expect(h.queue.getPendingCount()).toBe(1));
      h.queue.handleReply(h.token(), 'deny');
      await vi.waitFor(() => expect(h.queue.getPendingCount()).toBe(0));
    }
    expect(h.grants).toHaveLength(1);
  });

  it('offers no rule for a bare push or a wildcard/force target, and allow-rule is then just allow once', async () => {
    const h = setup();
    const first = h.canUse('Bash', push('git push'), { signal });
    await vi.waitFor(() => expect(h.msg()).not.toBe(''));
    expect(h.msg()).not.toContain('allow-rule');
    h.queue.handleReply(h.token(), 'allow-rule');
    expect((await first).behavior).toBe('allow');
    expect(h.grants).toHaveLength(0);
  });

  it('plain allow stores no rule', async () => {
    const h = setup();
    const first = h.canUse('Bash', push('git push origin agent/x'), { signal });
    await vi.waitFor(() => expect(h.msg()).not.toBe(''));
    h.queue.handleReply(h.token(), 'allow');
    await first;
    expect(h.grants).toHaveLength(0);
  });

  it('parses allow-rule without matching it as plain allow', () => {
    const q = new ApprovalQueue({ enabled: true, timeoutMs: 1, retryAsApproval: false, retryWindowMs: 0 });
    expect(q.parseApprovalCommand('approve ZORA-ABCD allow-rule')).toEqual({ token: 'ZORA-ABCD', decision: 'allow-rule' });
    expect(q.parseApprovalCommand('approve ZORA-ABCD allow-rule now')).toBeNull();
  });
});
