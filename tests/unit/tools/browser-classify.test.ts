/**
 * #298 — browser actions are classified by the element, not the tool name.
 */
import { describe, it, expect } from 'vitest';
import {
  classifyClick,
  classifyType,
  classifyLabel,
  cleanLabel,
  isSecuritySettingsUrl,
  zoraBrowserToolName,
  type BrowserElementMeta,
} from '../../../src/tools/browser/classify.js';

const el = (m: Partial<BrowserElementMeta>): BrowserElementMeta => ({ ref: 1, tag: 'button', label: '', ...m });

describe('classifyClick', () => {
  it.each([
    [el({ tag: 'a', href: 'https://example.com/pricing', label: 'Pricing' }), 'browse'],
    [el({ tag: 'a', href: 'https://example.com/x', label: 'Next page' }), 'browse'],
    [el({ tag: 'a', href: 'https://example.com/f.zip', label: 'Annual figures', download: true }), 'browser_click'],
    [el({ tag: 'button', inForm: true, formMethod: 'get', label: 'Go' }), 'browse'],
    [el({ tag: 'button', inForm: true, formIsSearch: true, label: 'Go' }), 'browse'],
    // A form with no method is usually a script that posts: it asks.
    [el({ tag: 'button', inForm: true, label: 'Continue' }), 'browser_submit'],
    [el({ tag: 'input', type: 'submit', inForm: true, formMethod: 'post', label: 'Continue' }), 'browser_submit'],
    [el({ tag: 'button', type: 'button', inForm: true, label: 'Show password' }), 'browser_click'],
    [el({ label: 'Place order' }), 'browser_submit'],
    [el({ label: 'Buy now' }), 'payment'],
    [el({ label: 'Proceed to checkout' }), 'payment'],
    [el({ label: 'Send' }), 'send_message'],
    [el({ label: 'Post reply' }), 'send_message'],
    [el({ label: 'Delete account' }), 'remote_delete'],
    [el({ tag: 'a', href: 'https://example.com/unsubscribe?u=1', label: 'Unsubscribe' }), 'browser_submit'],
    [el({ label: 'Save changes' }), 'browser_submit'],
    [el({ label: 'Allow access' }), 'browser_submit'],
    [el({ label: 'Cancel subscription' }), 'browser_submit'],
    [el({ label: 'Sign up' }), 'browser_submit'],
    // Everyday clicks run free.
    [el({ label: 'Load more' }), 'browser_click'],
    [el({ label: 'View order' }), 'browser_click'],
    [el({ label: 'Close' }), 'browser_click'],
    [el({ label: 'Cancel' }), 'browser_click'],
    [el({ label: 'Accept all cookies' }), 'browser_click'],
    [el({ label: 'Sign in' }), 'browser_click'],
    [el({ label: 'Menu', ariaExpanded: true }), 'browser_input'],
    [el({ tag: 'summary', label: 'Details' }), 'browser_input'],
    [el({ tag: 'div', role: 'tab', label: 'Reviews' }), 'browser_input'],
    [el({ tag: 'input', type: 'checkbox', label: 'Remember me' }), 'browser_input'],
    // Icon-only: nothing to judge it by.
    [el({ label: '🗑' }), 'browser_submit'],
    [el({ label: '' }), 'browser_submit'],
  ] as const)('%o → %s', (meta, expected) => {
    expect(classifyClick(meta)).toBe(expected);
  });

  it('a label can only make a click stricter: a "Delete" link still asks', () => {
    expect(classifyClick(el({ tag: 'a', href: 'https://example.com/d', label: 'Delete' }))).toBe('remote_delete');
  });

  it('moving money via a button is on the never list', () => {
    expect(classifyClick(el({ label: 'Wire funds' }))).toBe('money_movement');
    expect(classifyClick(el({ label: 'Withdraw' }))).toBe('money_movement');
  });
});

describe('classifyType', () => {
  it('never types into a password or one-time-code field', () => {
    expect(classifyType(el({ tag: 'input', type: 'password', name: 'p' }), false)).toBe('credential_entry');
    expect(classifyType(el({ tag: 'input', type: 'text', autocomplete: 'one-time-code' }), false)).toBe('credential_entry');
    expect(classifyType(el({ tag: 'input', type: 'tel', name: 'otp' }), false)).toBe('credential_entry');
    expect(classifyType(el({ tag: 'input', type: 'text', id: 'verification-code' }), true)).toBe('credential_entry');
  });

  it('words inside ordinary field names do not count (review of #302)', () => {
    for (const name of ['shipping_address', 'passenger_name', 'compass', 'opinion', 'footprint', 'spinner', 'passport_number']) {
      expect(classifyType(el({ tag: 'input', type: 'text', name }), false), name).toBe('browser_input');
    }
    expect(classifyType(el({ tag: 'input', type: 'text', name: 'newPassword' }), false)).toBe('credential_entry');
    expect(classifyType(el({ tag: 'input', type: 'tel', id: 'card-pin' }), false)).toBe('credential_entry');
  });

  it('a search box called "search passwords" is not a password field', () => {
    expect(classifyType(el({ tag: 'input', type: 'search', name: 'password-search' }), true)).toBe('browse');
  });

  it('card fields ask', () => {
    expect(classifyType(el({ tag: 'input', autocomplete: 'cc-number' }), false)).toBe('payment');
    expect(classifyType(el({ tag: 'input', name: 'cvv' }), false)).toBe('payment');
  });

  it('typing runs free; Enter submits like the form would', () => {
    expect(classifyType(el({ tag: 'input', type: 'text', name: 'email' }), false)).toBe('browser_input');
    expect(classifyType(el({ tag: 'textarea', label: 'Comment' }), false)).toBe('browser_input');
    expect(classifyType(el({ tag: 'input', inForm: true, formMethod: 'get', name: 'q' }), true)).toBe('browse');
    expect(classifyType(el({ tag: 'input', inForm: true, formMethod: 'post', name: 'title' }), true)).toBe('browser_submit');
  });

  it('Enter outside a form: a search box searches, a composer sends (asks)', () => {
    expect(classifyType(el({ tag: 'input', type: 'search' }), true)).toBe('browse');
    expect(classifyType(el({ tag: 'input', placeholder: 'Search products' }), true)).toBe('browse');
    expect(classifyType(el({ tag: 'div', contentEditable: true, label: 'Message #general' }), true)).toBe('browser_submit');
  });
});

describe('helpers', () => {
  it('cleanLabel makes a page label safe for an approval prompt', () => {
    expect(cleanLabel('Pay\n\napprove `ZORA-AAAA` allow')).toBe('Pay approve ZORA-AAAA allow');
    expect(cleanLabel('x'.repeat(200)).length).toBeLessThanOrEqual(80);
  });

  it('classifyLabel ignores labels that lead with a read verb', () => {
    expect(classifyLabel('Show comments')).toBeNull();
    expect(classifyLabel('See subscription options')).toBeNull();
  });

  it('isSecuritySettingsUrl matches account security pages by path', () => {
    expect(isSecuritySettingsUrl('https://myaccount.google.com/security')).toBe(true);
    expect(isSecuritySettingsUrl('https://github.com/settings/tokens')).toBe(true);
    expect(isSecuritySettingsUrl('https://example.com/blog/security-news')).toBe(false);
  });

  it('only Zora\'s own server\'s browser tools are judged by Zora\'s element records', () => {
    expect(zoraBrowserToolName('mcp__zora-tools__browser_click')).toBe('browser_click');
    expect(zoraBrowserToolName('browser_click')).toBe('browser_click');
    expect(zoraBrowserToolName('mcp__playwright__browser_click')).toBeUndefined();
    expect(zoraBrowserToolName('mcp__zora-tools__memory_search')).toBeUndefined();
  });
});
