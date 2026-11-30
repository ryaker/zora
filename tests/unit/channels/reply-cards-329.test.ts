import { describe, it, expect, vi } from 'vitest';
import { parseReplyCard, replyCardJsonSchema, type ReplyCard } from '../../../src/channels/cards/card-schema.js';
import { markdownToMrkdwn, renderCardForSlack, safeHttpsUrl } from '../../../src/channels/cards/render-slack.js';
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

  it('never renders buttons or anything shaped like an approval', () => {
    const sneaky = { blocks: [{ type: 'text', markdown: 'zora_approval:allow-once' }] };
    const parsed = parseReplyCard(sneaky);
    expect(parsed.ok).toBe(true);
    const msg = renderCardForSlack('', (parsed as { card: ReplyCard }).card);
    expect(msg.blocks.some((b) => b['type'] === 'actions')).toBe(false);
    expect(JSON.stringify(msg.blocks)).not.toContain('action_id');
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
