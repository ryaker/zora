/**
 * #320 — a connector write that notifies other people is a send in effect,
 * whichever key carries the people, unless notifications are explicitly off.
 */
import { describe, it, expect } from 'vitest';
import { actionFromOperationArgument as classify } from '../../../src/hooks/built-in/irreversibility-scorer.js';

const T = 'mcp__cal__create_event';

describe('#320 invitations are sends', () => {
  it.each([
    { attendees: ['a@b.c'] },
    { guests: ['a@b.c'] },
    { invitees: [{ email: 'a@b.c' }] },
    { participants: 'a@b.c' },
    { recipients: ['a@b.c'] },
    { cc: 'a@b.c' },
    { to: 'a@b.c' },
    { to: ['a@b.c'], notify: true },
    { guests: ['a@b.c'], sendUpdates: 'all' },
  ])('%j asks like send_message', (args) => {
    expect(classify(T, args)).toBe('send_message');
  });

  it('speaks as Zora only on a self-identity server', () => {
    expect(classify(T, { guests: ['a@b.c'] }, ['cal'])).toBe('send_as_zora');
  });

  it.each([
    { guests: ['a@b.c'], sendUpdates: 'none' },
    { recipients: ['a@b.c'], send_updates: 'none' },
    { attendees: ['a@b.c'], send_notifications: false },
  ])('explicit opt-out %j is not a send', (args) => {
    expect(classify(T, args)).toBeUndefined();
  });

  it.each([
    { recipients: ['a@b.c'], notify: false },
    { attendees: ['a@b.c'], sendNotifications: false },
    { attendees: ['a@b.c'], notify: 'none' },
  ])('unrecognised opt-out key %j still asks', (args) => {
    expect(classify(T, args)).toBe('send_message');
  });

  it.each([{ title: 'x' }, { guests: [] }, { to: '/tmp/new-name.txt' }, { to: '' }])(
    'no people named (%j) stays unclassified',
    (args) => {
      expect(classify('mcp__fs__rename_file', args)).toBeUndefined();
    },
  );
});
