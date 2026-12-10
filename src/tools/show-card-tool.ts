/**
 * show_card — lay out a channel reply as a card (#329).
 *
 * Built per task, and only for a channel whose adapter can show cards (Slack
 * today), so the handler can hand the card to that task's reply and no other.
 * The tool changes nothing and reaches nobody new: the card goes out with the
 * reply Zora is already sending, to the person she is already answering.
 *
 * Why a tool and not JSON in the reply text: the arguments are schema-checked,
 * a bad card comes back to the model as readable errors it can fix (the
 * json-render CardSpecError loop), and the call goes through the same hook
 * chain as every other tool, so SecretRedact sees the card's text.
 *
 * Named `show_card`, not `reply_card`: `reply` is a send verb to the
 * IrreversibilityScorer, and this is not a send.
 */

import type { CustomToolDefinition } from '../orchestrator/execution-loop.js';
import { parseReplyCard, replyCardJsonSchema, type ReplyCard } from '../channels/cards/card-schema.js';

export const SHOW_CARD_TOOL_NAME = 'show_card';

export function createShowCardTool(
  onCard: (card: ReplyCard) => void,
  /** #374: false where nobody can answer a button (a routine's scheduled post). */
  opts: { allowButtons?: boolean } = {},
): CustomToolDefinition {
  const allowButtons = opts.allowButtons !== false;
  return {
    name: SHOW_CARD_TOOL_NAME,
    description:
      'Show your reply as a formatted card in this chat (Slack). Use it when the answer is structured: '
      + 'a schedule, a comparison, a set of facts, a status, results with sources. Not for short conversational answers. '
      + 'Blocks: text (Markdown), fields (label/value pairs), list, table (at most one), divider, note (small muted line), '
      + 'buttons (up to 5 short choices; a tap comes back to you as a message from whoever tapped, with the label as its text, '
      + 'so word each label as what that person would say, e.g. "Move it to 3pm"). Buttons are only choices: they never approve anything. '
      + 'Call it once, before your final reply; a later call replaces the card. Still write your reply text: '
      + 'a sentence or two that introduces the card, shown above it and in notifications. Do not repeat the card in the text.',
    input_schema: replyCardJsonSchema(),
    handler: async (input) => {
      const parsed = parseReplyCard(input);
      if (!parsed.ok) {
        return `Card not shown. Fix these and call ${SHOW_CARD_TOOL_NAME} again, or answer in plain text:\n`
          + parsed.errors.map((e) => `- ${e}`).join('\n');
      }
      if (!allowButtons && parsed.card.blocks.some((b) => b.type === 'buttons')) {
        return `Card not shown. Fix this and call ${SHOW_CARD_TOOL_NAME} again, or answer in plain text:\n`
          + '- blocks: buttons are not available here (nobody can answer them); remove the buttons block';
      }
      onCard(parsed.card);
      return 'Card ready: it will appear with your reply. Now write a short reply that introduces it.';
    },
  };
}
