/**
 * Reply cards (#329) — the component catalog Zora may use to lay out a reply.
 *
 * Rich, 2026-11-30, after Vercel's json-render / Chat SDK changelog: Zora's
 * Slack replies should be able to use Block Kit. The idea we take from
 * json-render is a small, typed catalog that the model fills in and a
 * renderer turns into native platform components. The model never writes
 * Block Kit itself: it can only use the components below, every one is
 * checked here, and the renderer decides what reaches Slack.
 *
 * The catalog is meant to grow (Rich wants charts and richer model-generated
 * interactive cards later). A new component is one more member of
 * `CardBlockSchema`, one case in each renderer, and nothing else.
 *
 * Limits are Slack's (docs.slack.dev, Block Kit reference, checked
 * 2026-11-30) or tighter: 50 blocks a message, 3000 characters of section
 * text, 10 fields of 2000, a 150-character header, table cells under 10,000
 * characters in all. Tighter where a model writing a card should be brief.
 */

import { z } from 'zod';

/** Slack caps a message at 50 blocks; the reply text and title use some. */
export const MAX_CARD_BLOCKS = 20;
/** Section text is 3000 in Slack; leave room for escaping. */
export const MAX_TEXT_CHARS = 2800;
export const MAX_TABLE_CHARS = 10_000;

const TextBlockSchema = z.object({
  type: z.literal('text'),
  /** Markdown: **bold**, _italic_, `code`, [label](https://…) links, - lists. */
  markdown: z.string().min(1).max(MAX_TEXT_CHARS),
}).strict();

const FieldsBlockSchema = z.object({
  type: z.literal('fields'),
  /** Label/value pairs shown two to a row. */
  items: z.array(z.object({
    label: z.string().min(1).max(80),
    value: z.string().min(1).max(1900),
  }).strict()).min(1).max(10),
}).strict();

const ListBlockSchema = z.object({
  type: z.literal('list'),
  items: z.array(z.string().min(1).max(500)).min(1).max(25),
  ordered: z.boolean().optional(),
}).strict();

const TableBlockSchema = z.object({
  type: z.literal('table'),
  columns: z.array(z.string().min(1).max(100)).min(1).max(10),
  rows: z.array(z.array(z.string().max(500)).min(1).max(10)).min(1).max(50),
}).strict();

const DividerBlockSchema = z.object({ type: z.literal('divider') }).strict();

const NoteBlockSchema = z.object({
  type: z.literal('note'),
  /** A small, muted line: a source, a timestamp, a caveat. */
  text: z.string().min(1).max(300),
}).strict();

/**
 * #329 part 2: choices the person can tap. A press is sent back to Zora as a
 * message from whoever pressed it, with the label as its text: exactly what
 * they saw, nothing hidden behind it. It is never an approval.
 */
const ButtonsBlockSchema = z.object({
  type: z.literal('buttons'),
  options: z.array(z.object({
    label: z.string().min(1).max(60),
    primary: z.boolean().optional(),
  }).strict()).min(1).max(5),
}).strict();

export const CardBlockSchema = z.discriminatedUnion('type', [
  TextBlockSchema,
  ButtonsBlockSchema,
  FieldsBlockSchema,
  ListBlockSchema,
  TableBlockSchema,
  DividerBlockSchema,
  NoteBlockSchema,
]);

export const ReplyCardSchema = z.object({
  title: z.string().min(1).max(150).optional(),
  blocks: z.array(CardBlockSchema).min(1).max(MAX_CARD_BLOCKS),
}).strict().superRefine((card, ctx) => {
  // Slack renders one table per message (a second one is not shown as a table).
  const tables = card.blocks.filter((b) => b.type === 'table');
  if (tables.length > 1) {
    ctx.addIssue({ code: 'custom', path: ['blocks'], message: 'use at most one table per card' });
  }
  // One set of choices per card: a press answers the card, and the buttons go.
  if (card.blocks.filter((b) => b.type === 'buttons').length > 1) {
    ctx.addIssue({ code: 'custom', path: ['blocks'], message: 'use at most one buttons block per card' });
  }
  for (const [i, b] of card.blocks.entries()) {
    if (b.type === 'buttons') {
      const labels = b.options.map((o) => o.label.trim().toLowerCase());
      if (new Set(labels).size !== labels.length) {
        ctx.addIssue({ code: 'custom', path: ['blocks', i, 'options'], message: 'button labels must differ' });
      }
    }
    if (b.type !== 'table') continue;
    const width = b.columns.length;
    b.rows.forEach((row, r) => {
      if (row.length !== width) {
        ctx.addIssue({ code: 'custom', path: ['blocks', i, 'rows', r], message: `row has ${row.length} cells but there are ${width} columns` });
      }
    });
    const chars = [...b.columns, ...b.rows.flat()].reduce((n, s) => n + s.length, 0);
    if (chars > MAX_TABLE_CHARS) {
      ctx.addIssue({ code: 'custom', path: ['blocks', i], message: `table has ${chars} characters; the limit is ${MAX_TABLE_CHARS}` });
    }
  }
});

export type ReplyCard = z.infer<typeof ReplyCardSchema>;
export type CardBlock = z.infer<typeof CardBlockSchema>;

export type CardParseResult =
  | { ok: true; card: ReplyCard }
  | { ok: false; errors: string[] };

/**
 * Validate a model-written card. Errors are one readable line each, written
 * for the model to fix and call again (json-render's CardSpecError idea).
 */
export function parseReplyCard(input: unknown): CardParseResult {
  const result = ReplyCardSchema.safeParse(input);
  if (result.success) return { ok: true, card: result.data };
  const errors = result.error.issues.slice(0, 10).map((issue) => {
    const where = issue.path.length ? issue.path.join('.') : 'card';
    return `${where}: ${issue.message}`;
  });
  return { ok: false, errors };
}

/** JSON Schema for the tool definition (both providers take JSON Schema). */
export function replyCardJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(ReplyCardSchema) as Record<string, unknown>;
  delete schema['$schema'];
  return schema;
}
