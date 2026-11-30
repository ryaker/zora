/**
 * Reply cards (#329) → plain text, for notifications and for any channel
 * without rich layout. Readable on its own: a person on Signal or a lock
 * screen gets the same facts the card shows.
 */

import type { CardBlock, ReplyCard } from './card-schema.js';

function blockToText(block: CardBlock): string {
  switch (block.type) {
    case 'text':
      return block.markdown;
    case 'fields':
      return block.items.map((f) => `${f.label}: ${f.value}`).join('\n');
    case 'list':
      return block.items.map((item, i) => `${block.ordered ? `${i + 1}.` : '-'} ${item}`).join('\n');
    case 'table':
      return [block.columns, ...block.rows].map((row) => row.join(' | ')).join('\n');
    case 'divider':
      return '---';
    case 'note':
      return `(${block.text})`;
    case 'buttons':
      return `Options: ${block.options.map((o) => o.label).join(' / ')}`;
  }
}

export function cardToText(card: ReplyCard): string {
  const parts = card.title ? [card.title] : [];
  for (const block of card.blocks) parts.push(blockToText(block));
  return parts.join('\n\n');
}
