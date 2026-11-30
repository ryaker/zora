/**
 * #315 — approvals in real use. Richard copied the whole line from the
 * question two hours after it was asked; the parser rejected the trailing
 * description, the token had expired, and the text reached the model.
 */
import { describe, it, expect, vi } from 'vitest';
import { ApprovalQueue, DEFAULT_APPROVAL_CONFIG, parseShortReply } from '../../../src/core/approval-queue.js';
import { ChannelApprovalBridge } from '../../../src/channels/channel-approval-bridge.js';
import { describeError } from '../../../src/channels/channel-manager.js';
import type { IChannelAdapter } from '../../../src/channels/channel-adapter.js';
import type { ChannelMessage } from '../../../src/types/channel.js';

const RICH = 'U0RICH';

function slack(): IChannelAdapter & { sent: string[] } {
  const sent: string[] = [];
  return {
    name: 'slack', sent,
    start: vi.fn(), stop: vi.fn(), onMessage: vi.fn(),
    send: vi.fn(async (_to, _ch, text: string) => { sent.push(text); }),
  } as never;
}
const msg = (from: string, content: string): ChannelMessage => ({
  id: '1', from: { type: 'slack', phoneNumber: from, isLinkedDevice: false },
  channelId: 'direct', channelType: 'direct', content, timestamp: new Date(),
});

function setup(timeoutMs = 5_000) {
  const queue = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true, timeoutMs });
  const a = slack();
  const bridge = new ChannelApprovalBridge(queue, [{ adapter: 'slack', id: RICH }], () => [a]);
  bridge.attach();
  return { queue, a, bridge };
}

async function ask(queue: ApprovalQueue, a: ReturnType<typeof slack>) {
  const result = queue.request({ action: 'browse_off_goal', score: 85, jobId: 'j1', tool: 'mcp__zora-tools__browser_open', detail: 'open https://time.is/' });
  await vi.waitFor(() => expect(a.sent.length).toBe(1));
  return { result, token: /ZORA-[A-Z0-9]{4}/.exec(a.sent[0]!)![0], question: a.sent[0]! };
}

describe('#315 parsing the line as the question prints it', () => {
  const q = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true });

  it('#327: every reply the question suggests parses', async () => {
    const { queue, a } = setup();
    const { token, question, result } = await ask(queue, a);
    const suggested = [...question.matchAll(/\*(yes[^*]*|no)\*/g)].map((m) => m[1]!);
    expect(suggested).toEqual(expect.arrayContaining(['yes', 'no', 'yes session', `yes ${token.slice(5)}`]));
    for (const reply of suggested) expect(parseShortReply(reply), reply).not.toBeNull();
    queue.handleReply(token, 'deny');
    expect(await result).toBe(false);
  });

  it('takes em dash, en dash or hyphen before the description', () => {
    for (const dash of ['—', '–', '-', '--']) {
      expect(q.parseApprovalCommand(`approve ZORA-TQC7 allow-session ${dash} approve this tool in this job for the session`))
        .toEqual({ token: 'ZORA-TQC7', decision: 'allow-session' });
    }
  });

  it('still refuses free text after the decision, and keeps allow-30m distinct', () => {
    expect(q.parseApprovalCommand('approve ZORA-ABCD allow and also delete everything')).toBeNull();
    expect(q.parseApprovalCommand('approve ZORA-ABCD allow-30m — approve this tool')).toEqual({ token: 'ZORA-ABCD', decision: 'allow-30m' });
    expect(q.parseApprovalCommand('approve ZORA-ABCD allowance')).toBeNull();
  });

  it('prints when the request expires, not only how long', async () => {
    const { queue, a } = setup();
    const { question, token } = await ask(queue, a);
    expect(question).toMatch(/Expires at \d{1,2}:\d{2}\s?[AP]M \(\d+ minutes\)/);
    queue.handleReply(token, 'deny');
  });

  it('waits 30 minutes by default', () => {
    expect(DEFAULT_APPROVAL_CONFIG.timeoutMs).toBe(30 * 60 * 1000);
  });
});

describe('#315 replies never reach the model', () => {
  it('approves from the copied line', async () => {
    const { queue, a, bridge } = setup();
    const { token, result } = await ask(queue, a);
    const handled = await bridge.tryHandle(a, msg(RICH, `approve ${token} allow-session — approve this tool in this job for the session`));
    expect(handled).toEqual({ consumed: true, accepted: true });
    expect(await result).toBe(true);
  });

  it('answers a late reply with when and what expired', async () => {
    const { queue, a, bridge } = setup(20);
    const { token, result } = await ask(queue, a);
    expect(await result).toBe(false);
    const handled = await bridge.tryHandle(a, msg(RICH, `approve ${token} allow-session — approve this tool in this job for the session`));
    expect(handled.consumed).toBe(true);
    expect(a.sent.at(-1)).toMatch(new RegExp(`${token} for mcp__zora-tools__browser_open \\(open https://time.is/\\) expired unanswered at .*Ask me again`));
  });

  it('consumes an approve line it cannot read, with a short how-to', async () => {
    const { a, bridge } = setup();
    const handled = await bridge.tryHandle(a, msg(RICH, 'approve ZORA-TQC7 yes please'));
    expect(handled).toEqual({ consumed: true, accepted: false });
    expect(a.sent.at(-1)).toContain('couldn\'t read that approval');
  });

  it('answers an unknown token plainly', async () => {
    const { a, bridge } = setup();
    await bridge.tryHandle(a, msg(RICH, 'approve ZORA-ZZZZ allow'));
    expect(a.sent.at(-1)).toContain("isn't a request I'm waiting on");
  });

  it('still refuses a non-approver, even with an unparsable line', async () => {
    const { a, bridge } = setup();
    const handled = await bridge.tryHandle(a, msg('U0STRANGER', 'approve ZORA-TQC7 whatever'));
    expect(handled).toEqual({ consumed: true, accepted: false });
    expect(a.sent.at(-1)).toContain('not an approver');
  });

  it('leaves ordinary messages to the pipeline', async () => {
    const { a, bridge } = setup();
    expect((await bridge.tryHandle(a, msg(RICH, 'I approve of the plan'))).consumed).toBe(false);
    expect((await bridge.tryHandle(a, msg(RICH, 'approve the PR please'))).consumed).toBe(false);
  });
});

describe('#315 a failed task says why', () => {
  it('gives the first line only, capped', () => {
    expect(describeError(new Error('No provider available: ollama circuit open\n    at stack'))).toBe('No provider available: ollama circuit open');
    expect(describeError(new TypeError('x is undefined'))).toBe('TypeError: x is undefined');
    expect(describeError('word '.repeat(60)).length).toBe(201);
  });

  it('redacts secrets before the line can reach a shared channel', () => {
    const key = 'sk-ant-api03-' + 'A1b2C3d4E5f6G7h8'.repeat(4);
    const out = describeError(new Error(`401 Invalid API key ${key}`));
    expect(out).toBe('401 Invalid API key [REDACTED:api_key]');
    expect(describeError(new Error('fetch https://x.io/v1?token=abc123secret&q=1 failed'))).toBe('fetch https://x.io/v1?token=[REDACTED]&q=1 failed');
    expect(describeError(new Error('sent Authorization: Bearer eyJhbGciOi.zzzzzz'))).not.toContain('eyJhbGciOi');
    // A key straddling the 200-character cap must not leak its first half.
    expect(describeError(new Error('word '.repeat(38) + key))).not.toContain('sk-ant-api03');
  });
});
