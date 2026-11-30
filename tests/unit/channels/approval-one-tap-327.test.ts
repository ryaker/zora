/**
 * #327 — approving without typing. Richard answers from his phone, often
 * driving; copying `approve ZORA-F9T7 allow-session` out of a Slack message is
 * friction, not security. Buttons on Slack, a one-word reply everywhere.
 *
 * What must still hold: only an approver can answer, an answer applies to one
 * pending request, an ordinary "yes" with nothing waiting is ordinary chat,
 * and nothing reaches quarantine or the orchestrator.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ChannelManager } from '../../../src/channels/channel-manager.js';
import { ChannelApprovalBridge } from '../../../src/channels/channel-approval-bridge.js';
import { ApprovalQueue, DEFAULT_APPROVAL_CONFIG, parseShortReply, replyCode, type ApprovalPrompt } from '../../../src/core/approval-queue.js';
import { SlackAdapter, type SlackSocket, type SlackWeb } from '../../../src/channels/slack/slack-adapter.js';
import type { ApprovalAction, IChannelAdapter } from '../../../src/channels/channel-adapter.js';
import type { ChannelMessage } from '../../../src/types/channel.js';

const RICH = 'U0RICH';

describe('#327 parseShortReply', () => {
  it.each([
    ['yes', 'allow'], ['Yes.', 'allow'], ['y', 'allow'], ['ok', 'allow'], ['yes please', 'allow'],
    ['go ahead', 'allow'], ['approve', 'allow'], ['👍', 'allow'],
    ['no', 'deny'], ['No!', 'deny'], ['nope', 'deny'], ['deny', 'deny'], ["don't", 'deny'],
    ['yes session', 'allow-session'], ['yes for the session', 'allow-session'], ['yes always', 'allow-session'],
    ['yes 30m', 'allow-30m'], ['yes 30 minutes', 'allow-30m'], ['yes rule', 'allow-rule'], ['yes once', 'allow'],
    // a scope never turns a no into a yes
    ['no session', 'deny'], ['no always', 'deny'],
  ])('%s → %s', (text, decision) => {
    expect(parseShortReply(text)).toEqual({ decision });
  });

  it('reads a request code, with or without the ZORA- prefix', () => {
    expect(parseShortReply('yes F9T7')).toEqual({ decision: 'allow', token: 'ZORA-F9T7' });
    expect(parseShortReply('no zora-f9t7')).toEqual({ decision: 'deny', token: 'ZORA-F9T7' });
    expect(parseShortReply('yes session F9T7')).toEqual({ decision: 'allow-session', token: 'ZORA-F9T7' });
  });

  it.each([
    'yesterday', 'yes I think so', 'no idea what you mean', 'ok so here is the plan',
    'yes F9T7 Q2X4', 'yes 0000', '', 'sure, but first check the calendar and then email Drew',
  ])('is not a short reply: %j', (text) => {
    expect(parseShortReply(text)).toBeNull();
  });
});

function textAdapter(name = 'signal'): IChannelAdapter & { sent: string[] } {
  const sent: string[] = [];
  return {
    name, sent,
    start: vi.fn(), stop: vi.fn(), onMessage: vi.fn(),
    send: vi.fn(async (_to, _ch, text: string) => { sent.push(text); }),
  } as never;
}

function buttonAdapter(): IChannelAdapter & { sent: string[]; prompts: ApprovalPrompt[]; press?: (a: ApprovalAction) => Promise<string> } {
  const a = textAdapter('slack') as ReturnType<typeof buttonAdapter>;
  a.prompts = [];
  a.sendApprovalPrompt = vi.fn(async (_to, prompt: ApprovalPrompt, text: string) => { a.prompts.push(prompt); a.sent.push(text); });
  a.onApprovalAction = (h) => { a.press = h; };
  return a;
}

const dm = (from: string, content: string, channelType: 'direct' | 'group' = 'direct', type = 'signal'): ChannelMessage => ({
  id: '1', from: { type, phoneNumber: from, isLinkedDevice: false },
  channelId: channelType === 'direct' ? 'direct' : 'G1', channelType, content, timestamp: new Date(),
});

describe('#327 one-word replies', () => {
  let queue: ApprovalQueue;
  let a: ReturnType<typeof textAdapter>;
  let bridge: ChannelApprovalBridge;

  beforeEach(() => {
    queue = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true, timeoutMs: 5_000, flagThreshold: 90 });
    a = textAdapter();
    bridge = new ChannelApprovalBridge(queue, [{ adapter: 'signal', id: RICH }], () => [a]);
    bridge.attach();
  });

  async function ask(tool = 'mcp__zora-tools__browser_open', detail = 'open https://time.is/', jobId = 'j1') {
    const before = a.sent.length;
    const result = queue.request({ action: 'browse_off_goal', score: 85, jobId, tool, detail });
    await vi.waitFor(() => expect(a.sent.length).toBe(before + 1));
    return { result, token: /ZORA-[A-Z0-9]{4}/.exec(a.sent.at(-1)!)![0] };
  }

  it('"yes" approves the one waiting request once, and says what it approved', async () => {
    const { result, token } = await ask();
    expect(await bridge.tryHandle(a, dm(RICH, 'yes'))).toEqual({ consumed: true, accepted: true });
    expect(await result).toBe(true);
    expect(a.sent.at(-1)).toBe(`✅ Allowed once: open https://time.is/ (${token})`);
    // once means once: the next request asks again
    const next = await ask();
    expect(queue.getPendingCount()).toBe(1);
    queue.handleReply(next.token, 'deny');
  });

  it('"no" blocks it', async () => {
    const { result } = await ask();
    await bridge.tryHandle(a, dm(RICH, 'No'));
    expect(await result).toBe(false);
    expect(a.sent.at(-1)).toMatch(/^🚫 Blocked: open https:\/\/time\.is\//);
  });

  it('"yes session" covers this tool in this job only', async () => {
    const { result } = await ask();
    await bridge.tryHandle(a, dm(RICH, 'yes session'));
    expect(await result).toBe(true);
    expect(await queue.request({ action: 'x', score: 85, jobId: 'j1', tool: 'mcp__zora-tools__browser_open' })).toBe(true);
    const other = await ask('mcp__zora-tools__browser_open', 'open https://example.com/', 'j2');
    expect(queue.getPendingCount()).toBe(1);
    queue.handleReply(other.token, 'deny');
  });

  it('with nothing waiting, "yes" is ordinary chat', async () => {
    expect((await bridge.tryHandle(a, dm(RICH, 'yes'))).consumed).toBe(false);
  });

  it('a group-channel "yes" is not an answer', async () => {
    const { token } = await ask();
    expect((await bridge.tryHandle(a, dm(RICH, 'yes', 'group'))).consumed).toBe(false);
    expect(queue.getPendingCount()).toBe(1);
    queue.handleReply(token, 'deny');
  });

  it('a non-approver\'s "yes" approves nothing and goes on as chat', async () => {
    const { token } = await ask();
    expect((await bridge.tryHandle(a, dm('U0STRANGER', 'yes'))).consumed).toBe(false);
    expect(queue.getPendingCount()).toBe(1);
    queue.handleReply(token, 'deny');
  });

  it('with two waiting, a bare "yes" asks which, and "yes CODE" picks one', async () => {
    const first = await ask('mcp__zora-tools__browser_open', 'open https://one.example/');
    const second = await ask('mcp__zora-tools__browser_click', 'click "Send" on two.example');
    expect(await bridge.tryHandle(a, dm(RICH, 'yes'))).toEqual({ consumed: true, accepted: false });
    expect(queue.getPendingCount()).toBe(2);
    expect(a.sent.at(-1)).toContain(`yes ${first.token.slice(5)}`);
    expect(a.sent.at(-1)).toContain(`yes ${second.token.slice(5)}`);

    await bridge.tryHandle(a, dm(RICH, `yes ${second.token.slice(5)}`));
    expect(await second.result).toBe(true);
    expect(queue.listPending().map((p) => p.token)).toEqual([first.token]);
    queue.handleReply(first.token, 'deny');
  });

  it('a code that is not waiting approves nothing', async () => {
    const { token } = await ask();
    const wrong = token === 'ZORA-ZZZZ' ? 'YYYY' : 'ZZZZ';
    expect(await bridge.tryHandle(a, dm(RICH, `yes ${wrong}`))).toEqual({ consumed: true, accepted: false });
    expect(queue.getPendingCount()).toBe(1);
    queue.handleReply(token, 'deny');
  });
});

describe('#327 buttons through ChannelManager', () => {
  let queue: ApprovalQueue;
  let slack: ReturnType<typeof buttonAdapter>;
  let gate: { canIntake: ReturnType<typeof vi.fn> };
  let quarantine: { process: ReturnType<typeof vi.fn> };
  let orchestrator: { submitTask: ReturnType<typeof vi.fn> };
  let audit: { append: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    queue = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true, timeoutMs: 5_000 });
    slack = buttonAdapter();
    gate = { canIntake: vi.fn().mockResolvedValue(true) };
    quarantine = { process: vi.fn() };
    orchestrator = { submitTask: vi.fn() };
    audit = { append: vi.fn() };
    const resolver = { resolve: vi.fn() };
    const manager = new ChannelManager(orchestrator, gate as never, resolver as never, quarantine as never, audit as never);
    await manager.registerAdapter(slack);
    const bridge = new ChannelApprovalBridge(queue, [{ adapter: 'slack', id: RICH }], () => manager.getAdapters());
    manager.setApprovalBridge(bridge);
    bridge.attach();
  });

  async function ask() {
    const result = queue.request({ action: 'browse_off_goal', score: 85, jobId: 'j1', tool: 'mcp__zora-tools__browser_open', detail: 'open https://time.is/' });
    await vi.waitFor(() => expect(slack.prompts.length).toBe(1));
    return { result, prompt: slack.prompts[0]! };
  }

  it('sends the question with buttons, never via plain send', async () => {
    const { prompt, result } = await ask();
    expect(slack.send).not.toHaveBeenCalled();
    expect(prompt.choices.map((c) => c.decision)).toEqual(['allow', 'allow-session', 'deny']);
    expect(prompt.body).toContain('open https://time.is/');
    queue.handleReply(prompt.token, 'deny');
    expect(await result).toBe(false);
  });

  it('a press from the approver approves, without quarantine or a task, and is audited', async () => {
    const { prompt, result } = await ask();
    const text = await slack.press!({ fromId: RICH, channelId: 'direct', token: prompt.token, decision: 'allow' });
    expect(await result).toBe(true);
    expect(text).toBe(`✅ Allowed once: open https://time.is/ (${prompt.token})`);
    expect(quarantine.process).not.toHaveBeenCalled();
    expect(orchestrator.submitTask).not.toHaveBeenCalled();
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ action: 'approval_reply', status: 'ok', metadata: { via: 'button', decision: 'allow' } }));
  });

  it('a second press finds nothing waiting', async () => {
    const { prompt } = await ask();
    await slack.press!({ fromId: RICH, channelId: 'direct', token: prompt.token, decision: 'deny' });
    const again = await slack.press!({ fromId: RICH, channelId: 'direct', token: prompt.token, decision: 'allow' });
    expect(again).toContain("isn't a request I'm waiting on");
  });

  it('refuses a press from a non-approver', async () => {
    const { prompt } = await ask();
    expect(await slack.press!({ fromId: 'U0STRANGER', channelId: 'direct', token: prompt.token, decision: 'allow' })).toContain('not an approver');
    expect(queue.getPendingCount()).toBe(1);
    queue.handleReply(prompt.token, 'deny');
  });

  it('refuses a press the policy gate denies, even from an approver ID', async () => {
    const { prompt } = await ask();
    gate.canIntake.mockResolvedValueOnce(false);
    expect(await slack.press!({ fromId: RICH, channelId: 'direct', token: prompt.token, decision: 'allow' })).toContain('not an approver');
    expect(queue.getPendingCount()).toBe(1);
    queue.handleReply(prompt.token, 'deny');
  });

  it('refuses a decision it did not offer', async () => {
    const { prompt } = await ask();
    expect(await slack.press!({ fromId: RICH, channelId: 'direct', token: prompt.token, decision: 'allow-everything' })).toContain('Nothing was approved');
    expect(queue.getPendingCount()).toBe(1);
    queue.handleReply(prompt.token, 'deny');
  });
});

describe('#327 SlackAdapter approval buttons', () => {
  function setup() {
    const listeners: Record<string, (a: any) => void> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
    const socket: SlackSocket = {
      on: vi.fn((ev: string, l: (a: any) => void) => { listeners[ev] = l; }), // eslint-disable-line @typescript-eslint/no-explicit-any
      start: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };
    const web = {
      auth: { test: vi.fn().mockResolvedValue({ user_id: 'UBOT' }) },
      conversations: { open: vi.fn().mockResolvedValue({ channel: { id: 'D999' } }) },
      chat: { postMessage: vi.fn().mockResolvedValue({}), update: vi.fn().mockResolvedValue({}) },
    } satisfies SlackWeb;
    const adapter = new SlackAdapter('xoxb-test', 'xapp-test', { socket, web });
    return { adapter, web, listeners };
  }

  const prompt: ApprovalPrompt = {
    token: 'ZORA-F9T7',
    body: '⚠️ *Zora wants to open https://time.is/*',
    replyHint: 'Reply *yes* to allow once, *no* to block.',
    choices: [
      { decision: 'allow', label: 'Allow once', style: 'primary' },
      { decision: 'deny', label: 'Deny', style: 'danger' },
    ],
  };

  it('posts the question as a DM with one button per choice, carrying the token', async () => {
    const { adapter, web } = setup();
    await adapter.start();
    await adapter.sendApprovalPrompt({ type: 'slack', phoneNumber: RICH, isLinkedDevice: false }, prompt, 'full text');
    expect(web.conversations.open).toHaveBeenCalledWith({ users: RICH });
    const args = web.chat.postMessage.mock.calls[0]![0] as { channel: string; text: string; blocks: any[] }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(args.channel).toBe('D999');
    expect(args.text).toBe('full text');
    const actions = args.blocks.find((b) => b.type === 'actions');
    expect(actions.elements.map((e: { action_id: string; value: string }) => [e.action_id, e.value])).toEqual([
      ['zora_approval:allow', 'ZORA-F9T7'],
      ['zora_approval:deny', 'ZORA-F9T7'],
    ]);
  });

  it('acks a press, passes the presser from the event, and replaces the buttons with the outcome', async () => {
    const { adapter, web, listeners } = setup();
    await adapter.start();
    const handler = vi.fn().mockResolvedValue('✅ Allowed once: open https://time.is/ (ZORA-F9T7)');
    adapter.onApprovalAction(handler);
    const ack = vi.fn().mockResolvedValue(undefined);
    listeners['interactive']!({
      ack,
      body: {
        type: 'block_actions',
        user: { id: RICH },
        channel: { id: 'D999' },
        message: { ts: '1.2', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'q' } }, { type: 'actions', elements: [] }] },
        actions: [{ action_id: 'zora_approval:allow', value: 'ZORA-F9T7' }],
      },
    });
    await vi.waitFor(() => expect(web.chat.update).toHaveBeenCalled());
    expect(ack).toHaveBeenCalled();
    expect(handler).toHaveBeenCalledWith({ fromId: RICH, channelId: 'direct', token: 'ZORA-F9T7', decision: 'allow' });
    const update = web.chat.update.mock.calls[0]![0] as { channel: string; ts: string; blocks: Array<{ type: string }> };
    expect(update).toMatchObject({ channel: 'D999', ts: '1.2' });
    expect(update.blocks.map((b) => b.type)).toEqual(['section', 'context']);
  });

  it('ignores interactions that are not approval buttons', async () => {
    const { adapter, web, listeners } = setup();
    await adapter.start();
    const handler = vi.fn();
    adapter.onApprovalAction(handler);
    listeners['interactive']!({ ack: vi.fn(), body: { type: 'block_actions', user: { id: RICH }, actions: [{ action_id: 'other', value: 'x' }] } });
    listeners['interactive']!({ ack: vi.fn(), body: { type: 'view_submission', user: { id: RICH } } });
    await new Promise((r) => setTimeout(r, 0));
    expect(handler).not.toHaveBeenCalled();
    expect(web.chat.update).not.toHaveBeenCalled();
  });
});

describe('#327 review: a late "yes" never lands on a newer request', () => {
  it('after a request expires unanswered, a bare "yes" asks for the code instead of approving the next one', async () => {
    const queue = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true, timeoutMs: 20 });
    const a = textAdapter();
    const bridge = new ChannelApprovalBridge(queue, [{ adapter: 'signal', id: RICH }], () => [a]);
    bridge.attach();

    // A is asked and expires unanswered.
    const first = queue.request({ action: 'x', score: 85, jobId: 'j1', tool: 'mcp__zora-tools__browser_open', detail: 'open https://a.example/' });
    expect(await first).toBe(false);

    // B arrives with a longer timeout; Richard types "yes", meaning A.
    (queue as unknown as { _config: { timeoutMs: number } })._config.timeoutMs = 5_000;
    const second = queue.request({ action: 'x', score: 85, jobId: 'j1', tool: 'mcp__zora-tools__browser_open', detail: 'open https://b.example/' });
    await vi.waitFor(() => expect(queue.getPendingCount()).toBe(1));
    const bToken = queue.listPending()[0]!.token;

    expect(await bridge.tryHandle(a, dm(RICH, 'yes'))).toEqual({ consumed: true, accepted: false });
    expect(queue.getPendingCount()).toBe(1);
    expect(a.sent.at(-1)).toContain('open https://a.example/');
    expect(a.sent.at(-1)).toContain(`yes ${bToken.slice(5)}`);

    // Naming B approves B.
    await bridge.tryHandle(a, dm(RICH, `yes ${bToken.slice(5)}`));
    expect(await second).toBe(true);
  });

  it('a bare "no" still blocks the one waiting request, since blocking the wrong one is safe', async () => {
    const queue = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true, timeoutMs: 20 });
    const a = textAdapter();
    const bridge = new ChannelApprovalBridge(queue, [{ adapter: 'signal', id: RICH }], () => [a]);
    bridge.attach();
    expect(await queue.request({ action: 'x', score: 85, jobId: 'j1', tool: 'T' })).toBe(false);
    (queue as unknown as { _config: { timeoutMs: number } })._config.timeoutMs = 5_000;
    const second = queue.request({ action: 'x', score: 85, jobId: 'j1', tool: 'T' });
    await vi.waitFor(() => expect(queue.getPendingCount()).toBe(1));
    expect(await bridge.tryHandle(a, dm(RICH, 'no'))).toEqual({ consumed: true, accepted: true });
    expect(await second).toBe(false);
  });
});

describe('#327 review follow-ups', () => {
  it('only declared scope words count: "yes constructor" is not a reply', () => {
    for (const w of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(parseShortReply(`yes ${w}`)).toBeNull();
    }
  });

  it('a code that is also a reply word is printed with its prefix, and that form selects it', () => {
    expect(replyCode('ZORA-RULE')).toBe('zora-rule');
    expect(replyCode('ZORA-F9T7')).toBe('F9T7');
    expect(parseShortReply(`yes ${replyCode('ZORA-RULE')}`)).toEqual({ decision: 'allow', token: 'ZORA-RULE' });
    expect(parseShortReply('yes rule')).toEqual({ decision: 'allow-rule' });
  });

  it('allow-rule on a request without a rule reports once, not "with its rule"', async () => {
    const queue = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true, timeoutMs: 5_000 });
    const a = textAdapter();
    const bridge = new ChannelApprovalBridge(queue, [{ adapter: 'signal', id: RICH }], () => [a]);
    bridge.attach();
    const r = queue.request({ action: 'x', score: 85, jobId: 'j1', tool: 'T', detail: 'do T' });
    await vi.waitFor(() => expect(queue.getPendingCount()).toBe(1));
    await bridge.tryHandle(a, dm(RICH, 'yes rule'));
    expect(await r).toBe(true);
    expect(a.sent.at(-1)).toMatch(/^✅ Allowed once: do T/);
  });

  it('the job-scope choice says it only covers lower-risk uses', async () => {
    const queue = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true, timeoutMs: 5_000, flagThreshold: 65 });
    let text = '';
    let prompt: ApprovalPrompt | undefined;
    queue.setSendHandler(async (t, p) => { text = t; prompt = p; return 1; });
    void queue.request({ action: 'x', score: 85, jobId: 'j1', tool: 'T' });
    await vi.waitFor(() => expect(text).not.toBe(''));
    expect(text).toContain('lower-risk uses (under 65)');
    expect(prompt!.choices.find((c) => c.decision === 'allow-session')!.label).toContain('< 65');
    queue.handleReply(prompt!.token, 'deny');
  });

  it('Slack: a second press after an approval keeps showing the approval', async () => {
    const listeners: Record<string, (a: any) => void> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
    const socket: SlackSocket = {
      on: vi.fn((ev: string, l: (a: any) => void) => { listeners[ev] = l; }), // eslint-disable-line @typescript-eslint/no-explicit-any
      start: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };
    const web = {
      auth: { test: vi.fn().mockResolvedValue({ user_id: 'UBOT' }) },
      conversations: { open: vi.fn().mockResolvedValue({ channel: { id: 'D999' } }) },
      chat: { postMessage: vi.fn().mockResolvedValue({}), update: vi.fn().mockResolvedValue({}) },
    } satisfies SlackWeb;
    const adapter = new SlackAdapter('x', 'y', { socket, web });
    await adapter.start();
    const handler = vi.fn()
      .mockResolvedValueOnce('✅ Allowed once: x (ZORA-F9T7)')
      .mockResolvedValueOnce("⚠️ ZORA-F9T7 isn't a request I'm waiting on.");
    adapter.onApprovalAction(handler);
    const press = () => listeners['interactive']!({
      ack: vi.fn(),
      body: { type: 'block_actions', user: { id: RICH }, channel: { id: 'D999' }, message: { ts: '1.2', blocks: [] },
        actions: [{ action_id: 'zora_approval:allow', value: 'ZORA-F9T7' }] },
    });
    press();
    await vi.waitFor(() => expect(web.chat.update).toHaveBeenCalledTimes(1));
    press();
    await vi.waitFor(() => expect(web.chat.update).toHaveBeenCalledTimes(2));
    expect((web.chat.update.mock.calls[1]![0] as { text: string }).text).toBe('✅ Allowed once: x (ZORA-F9T7)');
  });
});
