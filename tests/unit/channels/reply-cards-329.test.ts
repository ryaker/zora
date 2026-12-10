import { describe, it, expect, vi } from 'vitest';
import { parseReplyCard, replyCardJsonSchema, type ReplyCard } from '../../../src/channels/cards/card-schema.js';
import { markdownToMrkdwn, renderCardForSlack, safeHttpsUrl, CARD_CHOICE_ACTION, CARD_CHOICE_BLOCK } from '../../../src/channels/cards/render-slack.js';
import { cardToText } from '../../../src/channels/cards/render-text.js';
import { createShowCardTool, SHOW_CARD_TOOL_NAME } from '../../../src/tools/show-card-tool.js';
import { toZodInputSchema, qualifyZoraToolName } from '../../../src/tools/zora-mcp-server.js';
import { SlackAdapter, type SlackSocket, type SlackWeb } from '../../../src/channels/slack/slack-adapter.js';
import { ChannelManager } from '../../../src/channels/channel-manager.js';
import type { IChannelAdapter } from '../../../src/channels/channel-adapter.js';
import type { ChannelMessage } from '../../../src/types/channel.js';
import { buildChannelCanUseTool } from '../../../src/channels/channel-tool-gate.js';
import { isDriftSafeRead } from '../../../src/security/tool-names.js';

const CARD: ReplyCard = {
  title: 'Tomorrow',
  blocks: [
    { type: 'text', markdown: 'Three meetings, **one** conflict.' },
    { type: 'fields', items: [{ label: 'First', value: '9:00' }, { label: 'Last', value: '16:30' }] },
    { type: 'table', columns: ['Time', 'What'], rows: [['9:00', 'Standup'], ['10:00', '']] },
    { type: 'list', items: ['Move the 10:00', 'Decline the 16:30'], ordered: true },
    { type: 'divider' },
    { type: 'note', text: 'From Google Calendar' },
  ],
};

describe('#329 card catalog', () => {
  it('accepts a card built from the catalog', () => {
    expect(parseReplyCard(CARD)).toEqual({ ok: true, card: CARD });
  });

  it('rejects what the catalog does not have, with errors the model can act on', () => {
    const r = parseReplyCard({ blocks: [{ type: 'actions', elements: [] }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/^blocks\.0/);
    expect(parseReplyCard({ blocks: [] }).ok).toBe(false);
    expect(parseReplyCard({ blocks: [{ type: 'text', markdown: 'x', extra: 1 }] }).ok).toBe(false);
    expect(parseReplyCard({ blocks: Array.from({ length: 21 }, () => ({ type: 'divider' })) }).ok).toBe(false);
  });

  it('allows one table, with every row as wide as the header', () => {
    const t = { type: 'table', columns: ['a', 'b'], rows: [['1', '2']] };
    const two = parseReplyCard({ blocks: [t, t] });
    expect(two.ok).toBe(false);
    if (!two.ok) expect(two.errors.join()).toMatch(/one table/);
    const ragged = parseReplyCard({ blocks: [{ ...t, rows: [['1']] }] });
    expect(ragged.ok).toBe(false);
    if (!ragged.ok) expect(ragged.errors.join()).toMatch(/1 cells but there are 2 columns/);
  });

  it('its JSON Schema survives the conversion both providers use', () => {
    const zod = toZodInputSchema(replyCardJsonSchema(), 'show_card');
    expect(zod.safeParse(CARD).success).toBe(true);
    expect(zod.safeParse({ blocks: [{ type: 'bogus' }] }).success).toBe(false);
  });
});

describe('#329 Slack rendering', () => {
  it('escapes model text, so it cannot mention @channel, @here or a person', () => {
    const out = markdownToMrkdwn('hey <!channel> <!here> <@U123> <https://evil.example|click>');
    expect(out).not.toMatch(/<[!@h]/);
    expect(out).toContain('&lt;!channel&gt;');
    expect(out).toContain('&lt;@U123&gt;');
  });

  it('builds links only from https Markdown links', () => {
    expect(markdownToMrkdwn('[docs](https://docs.slack.dev/block-kit/)')).toBe('<https://docs.slack.dev/block-kit/|docs>');
    expect(markdownToMrkdwn('[x](javascript:alert(1))')).not.toContain('<');
    expect(markdownToMrkdwn('[plain](http://example.com)')).toBe('plain');
    // A pipe in the label can't end the label early.
    expect(markdownToMrkdwn('[a|b](https://example.com)')).toBe('<https://example.com/|a¦b>');
    expect(safeHttpsUrl('https://example.com/a b')).toBe('https://example.com/a%20b');
  });

  it('converts the Markdown models write', () => {
    expect(markdownToMrkdwn('## Plan\n- **bold** and ~~gone~~')).toBe('*Plan*\n• *bold* and ~gone~');
  });

  it('leads with the reply text, then the card', () => {
    const msg = renderCardForSlack('Here is tomorrow.', CARD);
    expect(msg.text).toBe('Here is tomorrow.');
    expect(msg.blocks.map((b) => b['type'])).toEqual(['section', 'header', 'section', 'section', 'table', 'section', 'divider', 'context']);
    const table = msg.blocks[4] as { rows: { type: string; text: string }[][] };
    expect(table.rows[0]!.map((c) => c.text)).toEqual(['Time', 'What']);
    expect(table.rows[2]![1]).toEqual({ type: 'raw_text', text: '–' });
  });

  it('uses the card as the notification when the reply text is empty', () => {
    const msg = renderCardForSlack('', CARD);
    expect(msg.text.startsWith('Tomorrow')).toBe(true);
    expect(msg.blocks[0]!['type']).toBe('header');
  });

  it('stays within 50 blocks however long the reply is', () => {
    const msg = renderCardForSlack('para\n\n'.repeat(1) + 'x'.repeat(200_000), CARD);
    expect(msg.blocks.length).toBeLessThanOrEqual(50);
  });

  it('renders choices with fixed action ids and the label as the value', () => {
    const parsed = parseReplyCard({ blocks: [{ type: 'buttons', options: [{ label: 'zora_approval:allow', primary: true }, { label: 'No thanks' }] }] });
    expect(parsed.ok).toBe(true);
    const msg = renderCardForSlack('', (parsed as { card: ReplyCard }).card);
    const actions = msg.blocks.find((b) => b['type'] === 'actions') as { block_id: string; elements: { action_id: string; value: string; style?: string }[] };
    expect(actions.block_id).toBe(CARD_CHOICE_BLOCK);
    expect(actions.elements.map((e) => e.action_id)).toEqual([`${CARD_CHOICE_ACTION}0`, `${CARD_CHOICE_ACTION}1`]);
    expect(actions.elements[0]).toMatchObject({ value: 'zora_approval:allow', style: 'primary' });
    for (const e of actions.elements) expect(e.action_id.startsWith('zora_approval')).toBe(false);
  });

  it('allows one set of distinct choices per card', () => {
    const b = { type: 'buttons', options: [{ label: 'A' }] };
    expect(parseReplyCard({ blocks: [b, b] }).ok).toBe(false);
    expect(parseReplyCard({ blocks: [{ type: 'buttons', options: [{ label: 'Yes' }, { label: 'yes ' }] }] }).ok).toBe(false);
    expect(parseReplyCard({ blocks: [{ type: 'buttons', options: Array.from({ length: 6 }, (_, i) => ({ label: `o${i}` })) }] }).ok).toBe(false);
  });
});

describe('#329 plain text', () => {
  it('keeps every fact the card shows', () => {
    const text = cardToText(CARD);
    for (const s of ['Tomorrow', 'First: 9:00', '9:00 | Standup', '1. Move the 10:00', '(From Google Calendar)']) {
      expect(text).toContain(s);
    }
  });
});

describe('#329 show_card tool', () => {
  it('hands a valid card to its task and says so', async () => {
    const onCard = vi.fn();
    const tool = createShowCardTool(onCard);
    expect(tool.name).toBe(SHOW_CARD_TOOL_NAME);
    expect(await tool.handler(CARD as unknown as Record<string, unknown>)).toMatch(/Card ready/);
    expect(onCard).toHaveBeenCalledWith(CARD);
  });

  it('returns errors to the model and shows nothing for a bad card', async () => {
    const onCard = vi.fn();
    const out = await createShowCardTool(onCard).handler({ blocks: [{ type: 'image' }] });
    expect(out).toMatch(/Card not shown/);
    expect(onCard).not.toHaveBeenCalled();
  });

  it('#374: refuses buttons where nobody can answer them, and keeps them elsewhere', async () => {
    const withButtons = { blocks: [{ type: 'text', markdown: 'hi' }, { type: 'buttons', options: [{ label: 'Yes' }] }] };
    const onCard = vi.fn();
    expect(await createShowCardTool(onCard, { allowButtons: false }).handler(withButtons)).toMatch(/buttons are not available here/);
    expect(onCard).not.toHaveBeenCalled();
    expect(await createShowCardTool(onCard).handler(withButtons)).toMatch(/Card ready/);
    expect(onCard).toHaveBeenCalledTimes(1);
  });
});

describe('#329 reaching show_card from a channel', () => {
  const cap = { role: 'read_only', allowedTools: ['Read'], destructiveOpsAllowed: false, actionBudget: 5, channelId: 'C1' } as never;

  it('is always reachable on Zora\'s own server, and only there', async () => {
    const gate = buildChannelCanUseTool(cap);
    const opts = { signal: new AbortController().signal };
    expect((await gate(qualifyZoraToolName('show_card'), {}, opts)).behavior).toBe('allow');
    expect((await gate('mcp__other__show_card', {}, opts)).behavior).toBe('deny');
  });

  it('a denied role stays denied', async () => {
    const gate = buildChannelCanUseTool({ ...(cap as object), allowedTools: [] } as never);
    expect((await gate(qualifyZoraToolName('show_card'), {}, { signal: new AbortController().signal })).behavior).toBe('deny');
  });

  it('is not goal drift on Zora\'s server; the same name elsewhere is', () => {
    expect(isDriftSafeRead(qualifyZoraToolName('show_card'))).toBe(true);
    expect(isDriftSafeRead('mcp__other__show_card')).toBe(false);
  });
});

function slackSetup() {
  const socket: SlackSocket = { on: vi.fn(), start: vi.fn().mockResolvedValue(undefined), disconnect: vi.fn().mockResolvedValue(undefined) };
  const web = {
    auth: { test: vi.fn().mockResolvedValue({ user_id: 'UBOT' }) },
    conversations: { open: vi.fn().mockResolvedValue({ channel: { id: 'D999' } }) },
    chat: { postMessage: vi.fn().mockResolvedValue({}), update: vi.fn().mockResolvedValue({}) },
  } satisfies SlackWeb;
  return { adapter: new SlackAdapter('xoxb', 'xapp', { socket, web }), web };
}

describe('#329 SlackAdapter.sendCard', () => {
  const to = { type: 'slack', phoneNumber: 'U1', isLinkedDevice: false } as const;

  it('replies in the thread with blocks and notification text', async () => {
    const { adapter, web } = slackSetup();
    await adapter.sendCard(to, 'C1', 'Here.', CARD, { quoteMessageId: '1.1' });
    const args = web.chat.postMessage.mock.calls[0]![0];
    expect(args).toMatchObject({ channel: 'C1', thread_ts: '1.1', text: 'Here.' });
    expect(args.blocks!.length).toBeGreaterThan(1);
  });

  it('opens the DM for a direct reply', async () => {
    const { adapter, web } = slackSetup();
    await adapter.sendCard(to, 'direct', 'Here.', CARD);
    expect(web.conversations.open).toHaveBeenCalledWith({ users: 'U1' });
    expect(web.chat.postMessage.mock.calls[0]![0]).toMatchObject({ channel: 'D999' });
  });
});

describe('#329 ChannelManager', () => {
  const msg: ChannelMessage = {
    id: '9.9',
    from: { type: 'slack', phoneNumber: 'U1', isLinkedDevice: false },
    channelId: 'direct',
    channelType: 'direct',
    content: 'what is tomorrow like?',
    timestamp: new Date(),
  };

  function managerWith(adapter: IChannelAdapter, submitTask: ReturnType<typeof vi.fn>) {
    const manager = new ChannelManager(
      { submitTask } as never,
      { canIntake: vi.fn().mockResolvedValue(true) } as never,
      { resolve: vi.fn().mockResolvedValue({ role: 'trusted_user', allowedTools: ['Read'], actionBudget: 10 }) } as never,
      { process: vi.fn().mockResolvedValue({ goal: 'summarise tomorrow', params: {}, suspicious: false }) } as never,
      { append: vi.fn().mockResolvedValue(undefined) } as never,
    );
    return manager;
  }

  function baseAdapter(): IChannelAdapter {
    return { name: 'slack', start: vi.fn(), stop: vi.fn(), onMessage: vi.fn(), send: vi.fn().mockResolvedValue(undefined) };
  }

  async function run(adapter: IChannelAdapter, submitTask: ReturnType<typeof vi.fn>) {
    await managerWith(adapter, submitTask).registerAdapter(adapter);
    await (adapter.onMessage as ReturnType<typeof vi.fn>).mock.calls[0]![0](msg);
  }

  it('sends the card the task produced with its reply', async () => {
    const adapter = { ...baseAdapter(), sendCard: vi.fn().mockResolvedValue(undefined) };
    const submitTask = vi.fn(async (o: { onReplyCard?: (c: ReplyCard) => void }) => { o.onReplyCard!(CARD); return 'Here is tomorrow.'; });
    await run(adapter, submitTask);
    expect(adapter.sendCard).toHaveBeenCalledWith(msg.from, 'direct', 'Here is tomorrow.', CARD, expect.objectContaining({ quoteMessageId: '9.9' }));
    expect(adapter.send).not.toHaveBeenCalled();
  });

  it('offers no card to a channel that cannot show one', async () => {
    const adapter = baseAdapter();
    const submitTask = vi.fn().mockResolvedValue('plain');
    await run(adapter, submitTask);
    expect(submitTask.mock.calls[0]![0].onReplyCard).toBeUndefined();
    expect(adapter.send).toHaveBeenCalledWith(msg.from, 'direct', 'plain', expect.any(Object));
  });

  it('falls back to text when the platform refuses the card', async () => {
    const adapter = { ...baseAdapter(), sendCard: vi.fn().mockRejectedValue(new Error('invalid_blocks')) };
    const submitTask = vi.fn(async (o: { onReplyCard?: (c: ReplyCard) => void }) => { o.onReplyCard!(CARD); return 'Here is tomorrow.'; });
    await run(adapter, submitTask);
    const text = (adapter.send as ReturnType<typeof vi.fn>).mock.calls[0]![2] as string;
    expect(text).toContain('Here is tomorrow.');
    expect(text).toContain('9:00 | Standup');
  });
});

describe('#329 part 2: card choice presses', () => {
  function pressSetup() {
    const listeners: Record<string, (a: any) => void> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
    const socket: SlackSocket = { on: vi.fn((ev: string, l: (a: any) => void) => { listeners[ev] = l; }), start: vi.fn().mockResolvedValue(undefined), disconnect: vi.fn().mockResolvedValue(undefined) }; // eslint-disable-line @typescript-eslint/no-explicit-any
    const web = {
      auth: { test: vi.fn().mockResolvedValue({ user_id: 'UBOT' }) },
      conversations: { open: vi.fn().mockResolvedValue({ channel: { id: 'D999' } }) },
      chat: { postMessage: vi.fn().mockResolvedValue({}), update: vi.fn().mockResolvedValue({}) },
    } satisfies SlackWeb;
    const adapter = new SlackAdapter('xoxb', 'xapp', { socket, web });
    const received: ChannelMessage[] = [];
    adapter.onMessage(async (m) => { received.push(m); });
    const approvals = vi.fn().mockResolvedValue('✅');
    adapter.onApprovalAction(approvals);
    const press = async (action: Record<string, unknown>, channel = 'C1', thread_ts?: string) => {
      listeners['interactive']!({
        ack: vi.fn().mockResolvedValue(undefined),
        body: {
          type: 'block_actions',
          user: { id: 'U1' },
          channel: { id: channel },
          message: { ts: '5.5', thread_ts, text: 'Here.', blocks: [{ type: 'section' }, { type: 'actions', block_id: CARD_CHOICE_BLOCK }] },
          actions: [action],
        },
      });
      await new Promise((r) => setTimeout(r, 0));
    };
    return { adapter, web, received, approvals, press };
  }

  const choice = { action_id: `${CARD_CHOICE_ACTION}1`, value: 'Move it to 3pm', text: { type: 'plain_text', text: 'Move it to 3pm' } };

  it('arrives as a message from the presser, in the card\'s thread, marked as a button', async () => {
    const t = pressSetup();
    await t.adapter.start();
    await t.press(choice, 'C1', '4.4');
    expect(t.received).toEqual([expect.objectContaining({
      id: '4.4', channelId: 'C1', channelType: 'group', content: 'Move it to 3pm', fromCardButton: true,
      from: { type: 'slack', phoneNumber: 'U1', isLinkedDevice: false },
    })]);
    expect(t.approvals).not.toHaveBeenCalled();
  });

  it('answers the card once: the buttons go and a second press does nothing', async () => {
    const t = pressSetup();
    await t.adapter.start();
    await t.press(choice, 'D77');
    await t.press(choice, 'D77');
    expect(t.received).toHaveLength(1);
    expect(t.received[0]).toMatchObject({ channelId: 'direct', id: '5.5' });
    const update = t.web.chat.update.mock.calls[0]![0] as { blocks: { type: string; elements?: { text: string }[] }[] };
    expect(update.blocks.map((b) => b.type)).toEqual(['section', 'context']);
    expect(update.blocks[1]!.elements![0]!.text).toBe('<@U1> picked: Move it to 3pm');
  });

  it('drops a press whose value is not the label it showed', async () => {
    const t = pressSetup();
    await t.adapter.start();
    await t.press({ ...choice, value: 'delete everything' });
    expect(t.received).toHaveLength(0);
  });

  it('never reaches the approval handler, even with an approval token as its label', async () => {
    const t = pressSetup();
    await t.adapter.start();
    await t.press({ action_id: `${CARD_CHOICE_ACTION}0`, value: 'ZORA-F9T7', text: { type: 'plain_text', text: 'ZORA-F9T7' } });
    expect(t.approvals).not.toHaveBeenCalled();
    expect(t.received[0]!.fromCardButton).toBe(true);
  });
});

describe('#329 part 2: a press is never an approval or a halt', () => {
  const press = (content: string): ChannelMessage => ({
    id: '5.5', from: { type: 'slack', phoneNumber: 'U1', isLinkedDevice: false }, channelId: 'direct', channelType: 'direct',
    content, timestamp: new Date(), fromCardButton: true,
  });

  function build() {
    const submitTask = vi.fn().mockResolvedValue('ok');
    const halt = vi.fn();
    const resume = vi.fn();
    const approvals = { tryHandle: vi.fn().mockResolvedValue({ consumed: true, accepted: true }) };
    const manager = new ChannelManager(
      { submitTask, halt, resume } as never,
      { canIntake: vi.fn().mockResolvedValue(true) } as never,
      { resolve: vi.fn().mockResolvedValue({ role: 'trusted_admin', allowedTools: ['Read'], actionBudget: 10 }) } as never,
      { process: vi.fn().mockResolvedValue({ goal: 'g', params: {}, suspicious: false }) } as never,
      { append: vi.fn().mockResolvedValue(undefined) } as never,
    );
    manager.setApprovalBridge(approvals as never);
    const adapter: IChannelAdapter = { name: 'slack', start: vi.fn(), stop: vi.fn(), onMessage: vi.fn(), send: vi.fn().mockResolvedValue(undefined) };
    return { manager, adapter, submitTask, halt, resume, approvals };
  }

  it('a "yes" button does not answer a waiting approval; it goes to Zora as a message', async () => {
    const t = build();
    await t.manager.registerAdapter(t.adapter);
    await (t.adapter.onMessage as ReturnType<typeof vi.fn>).mock.calls[0]![0](press('yes'));
    expect(t.approvals.tryHandle).not.toHaveBeenCalled();
    expect(t.submitTask).toHaveBeenCalled();
  });

  it('a "halt" or "resume" button does not flip the kill switch', async () => {
    const t = build();
    await t.manager.registerAdapter(t.adapter);
    const handler = (t.adapter.onMessage as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    await handler(press('halt'));
    await handler(press('resume'));
    expect(t.halt).not.toHaveBeenCalled();
    expect(t.resume).not.toHaveBeenCalled();
  });

  it('the same words typed still work', async () => {
    const t = build();
    await t.manager.registerAdapter(t.adapter);
    await (t.adapter.onMessage as ReturnType<typeof vi.fn>).mock.calls[0]![0]({ ...press('yes'), fromCardButton: undefined });
    expect(t.approvals.tryHandle).toHaveBeenCalled();
  });
});
