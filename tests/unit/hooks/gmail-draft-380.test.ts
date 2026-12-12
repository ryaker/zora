/** #380 — drafts are not sends, and cannot attach local files by path. */
import { describe, it, expect } from 'vitest';
import { actionFromOperationArgument as classify } from '../../../src/hooks/built-in/irreversibility-scorer.js';
import { SensitiveFileGuardHook } from '../../../src/hooks/built-in/sensitive-file-guard.js';

const DRAFT = 'mcp__google__draft_gmail_message';
const run = (args: Record<string, unknown>) => SensitiveFileGuardHook.run({ jobId: 't', tool: DRAFT, arguments: args });

describe('#380 draft_gmail_message', () => {
  it('an addressed draft is not classified as a send; a send still is', () => {
    expect(classify(DRAFT, { to: 'a@b.c', cc: 'd@e.f' })).toBeUndefined();
    expect(classify('mcp__google__send_gmail_message', { to: 'a@b.c' })).toBe('send_message');
  });
  it('refuses path attachments, allows content/url/none', async () => {
    expect((await run({ attachments: [{ path: '/Users/x/notes.txt' }] })).allow).toBe(false);
    expect((await run({ attachments: [{ filename: 'a', content: 'aGk=' }, { path: '/etc/hosts' }] })).allow).toBe(false);
    expect((await run({ attachments: 'oops' })).allow).toBe(false);
    expect((await run({ attachments: [{ filename: 'a', content: 'aGk=' }] })).allow).toBe(true);
    expect((await run({ attachments: [{ url: 'https://example.test/a.pdf' }] })).allow).toBe(true);
    expect((await run({ to: 'a@b.c' })).allow).toBe(true);
  });
});
