/**
 * Reply cards (#329) → Slack Block Kit.
 *
 * Everything the model wrote is escaped for Slack mrkdwn before it is placed
 * in a block, so it can't form a control sequence: `<!channel>`, `<!here>`,
 * `<@U…>` mentions and `<url|label>` links all need a literal `<`, and Slack
 * shows an escaped `&lt;` as text. The only links that reach Slack are the
 * ones this file builds, from Markdown links whose URL is https.
 *
 * With `blocks` set, Slack shows the blocks and uses `text` only for the
 * notification and screen readers (chat.postMessage docs), so the reply text
 * leads the blocks: it would otherwise disappear.
 */

import type { CardBlock, ReplyCard } from './card-schema.js';
import { cardToText } from './render-text.js';

/** Slack limits (Block Kit reference, checked 2026-11-30). */
const SLACK_MAX_BLOCKS = 50;
const SLACK_SECTION_CHARS = 3000;
const SLACK_FIELD_CHARS = 2000;
const SLACK_HEADER_CHARS = 150;
const SLACK_FALLBACK_CHARS = 3900;
/** Reply text is split into sections of this size before escaping grows it. */
const REPLY_SECTION_CHARS = 2600;

export type SlackBlock = Record<string, unknown>;

/**
 * #329: action_id prefix on card choice buttons. Deliberately unlike the
 * approval prefix (`zora_approval:`); the adapter routes on it, so a choice
 * press can only ever become a message.
 */
export const CARD_CHOICE_ACTION = 'zora_choice:';
export const CARD_CHOICE_BLOCK = 'zora_choices';

export interface SlackCardMessage {
  /** Notification and screen-reader text. */
  text: string;
  blocks: SlackBlock[];
}

/** Escape the three characters Slack treats as control characters. */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const LINK_RE = /\[([^\]\n]{1,200})\]\(([^)\s]{1,2000})\)/g;

/**
 * Markdown (what models write) → Slack mrkdwn, escaped. Covers what replies
 * use: bold, italic, strikethrough, headings, bullets and links. Anything
 * else stays as written text.
 */
export function markdownToMrkdwn(markdown: string): string {
  const links: string[] = [];
  // Links first, into placeholders, so escaping can't touch the ones we build.
  const withPlaceholders = markdown.replace(/\u0000/g, '').replace(LINK_RE, (_m, label: string, url: string) => {
    const safe = safeHttpsUrl(url);
    if (!safe) return label;
    links.push(`<${safe}|${escapeSlack(label).replace(/\|/g, '¦')}>`);
    return `\u0000${links.length - 1}\u0000`;
  });
  const converted = escapeSlack(withPlaceholders)
    .split('\n')
    .map((line) => {
      const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) return `*${heading[1]!.replace(/\*\*/g, '')}*`;
      return line.replace(/^(\s*)[-*+]\s+/, '$1• ');
    })
    .join('\n')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/~~(.+?)~~/g, '~$1~');
  return converted.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => links[Number(i)] ?? '');
}

/** https only, and nothing that could end the `<url|label>` sequence early. */
export function safeHttpsUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  const href = url.href;
  if (/[<>|\s]/.test(href) || href.length > 2000) return undefined;
  return href;
}

function section(mrkdwn: string): SlackBlock {
  return { type: 'section', text: { type: 'mrkdwn', text: mrkdwn.slice(0, SLACK_SECTION_CHARS) } };
}

function splitText(text: string, size: number): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > size) {
    // Prefer a paragraph or line break, so formatting isn't cut mid-span.
    let cut = rest.lastIndexOf('\n\n', size);
    if (cut < size / 2) cut = rest.lastIndexOf('\n', size);
    if (cut < size / 2) cut = size;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

function renderBlock(block: CardBlock): SlackBlock {
  switch (block.type) {
    case 'text':
      return section(markdownToMrkdwn(block.markdown));
    case 'fields':
      return {
        type: 'section',
        fields: block.items.map((f) => ({
          type: 'mrkdwn',
          text: `*${escapeSlack(f.label)}*\n${markdownToMrkdwn(f.value)}`.slice(0, SLACK_FIELD_CHARS),
        })),
      };
    case 'list':
      return section(block.items
        .map((item, i) => `${block.ordered ? `${i + 1}.` : '•'} ${markdownToMrkdwn(item)}`)
        .join('\n'));
    case 'table':
      // raw_text cells are shown as written (no mrkdwn), so nothing to escape.
      return {
        type: 'table',
        column_settings: block.columns.map(() => ({ is_wrapped: true })),
        rows: [block.columns, ...block.rows].map((row) =>
          row.map((cell) => ({ type: 'raw_text', text: cell.trim() === '' ? '–' : cell }))),
      };
    case 'divider':
      return { type: 'divider' };
    case 'note':
      return { type: 'context', elements: [{ type: 'mrkdwn', text: markdownToMrkdwn(block.text) }] };
    case 'buttons':
      // The action_id is built here from a fixed prefix and an index, never
      // from model text, so it can't take the approval prefix. The value is
      // the label itself: a press sends what the person saw.
      return {
        type: 'actions',
        block_id: CARD_CHOICE_BLOCK,
        elements: block.options.map((o, i) => ({
          type: 'button',
          action_id: `${CARD_CHOICE_ACTION}${i}`,
          text: { type: 'plain_text', text: o.label },
          value: o.label,
          ...(o.primary ? { style: 'primary' } : {}),
        })),
      };
  }
}

/**
 * The Slack message for a reply with a card: the reply text first, then the
 * card. `replyText` may be empty; the card then supplies the notification.
 */
export function renderCardForSlack(replyText: string, card: ReplyCard): SlackCardMessage {
  const cardBlocks: SlackBlock[] = [];
  if (card.title) {
    cardBlocks.push({ type: 'header', text: { type: 'plain_text', text: card.title.slice(0, SLACK_HEADER_CHARS) } });
  }
  for (const block of card.blocks) cardBlocks.push(renderBlock(block));

  const room = SLACK_MAX_BLOCKS - cardBlocks.length;
  let replyBlocks = splitText(replyText, REPLY_SECTION_CHARS).map((part) => section(markdownToMrkdwn(part)));
  if (replyBlocks.length > room) {
    replyBlocks = replyBlocks.slice(0, room);
    const last = replyBlocks[room - 1] as { text: { text: string } } | undefined;
    if (last) last.text.text = `${last.text.text.slice(0, SLACK_SECTION_CHARS - 2)}…`;
  }

  const fallback = replyText.trim() || cardToText(card);
  return {
    text: fallback.slice(0, SLACK_FALLBACK_CHARS),
    blocks: [...replyBlocks, ...cardBlocks],
  };
}
