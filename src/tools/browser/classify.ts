/**
 * Browser action classification — #298.
 *
 * Rich, 2026-11-28: reading and browsing should run freely; anything that acts
 * as him or is hard to undo (submitting forms, purchases, sending, deleting,
 * account changes) asks; passwords and moving money stay on the never list.
 *
 * A browser tool's *name* says nothing about its effect — `browser_click` is a
 * link to the next page as often as it is "Place order" — so the
 * IrreversibilityScorer cannot classify it the way it classifies a connector's
 * `send_email`. This module classifies a call by the element it targets, using
 * the attributes recorded when the page was last read: its tag, role, type,
 * form method, href and label.
 *
 * The rules, strictest first:
 *   1. A field that takes a password or one-time code is `credential_entry`,
 *      which is human-only (never, even with approval).
 *   2. A card / bank field is `payment` (asks at 90).
 *   3. A label naming a consequential verb — send, post, delete, buy,
 *      subscribe, confirm, authorize… — classifies by that verb. Labels are
 *      page-controlled, so they can only make a call stricter.
 *   4. Posting a form, or pressing Enter in a field that is not a search box,
 *      is `browser_submit` (asks). A form that declares method="get", or is
 *      shaped like a search, is navigation: GET is safe by HTTP's own contract.
 *   5. Following an http(s) link is `browse`.
 *   6. Toggles, tabs, menus, checkboxes and typing are `browser_input`.
 *   7. Any other labelled button is `browser_click` (allowed, logged). An
 *      unlabelled one is `browser_submit`: an icon-only button is how a trash
 *      can or a heart is drawn, and there is nothing to judge it by.
 *
 * Trust: the classification is decided by these rules on element attributes,
 * never by the model. Prompt-injected page text can ask the model to click
 * "Delete account"; it cannot make that click skip the approval gate.
 */

import { classifyByEffect } from '../../hooks/built-in/irreversibility-scorer.js';
import { normalizeToolName } from '../../security/tool-names.js';
import { qualifyZoraToolName } from '../zora-mcp-server.js';

/** What the page told us about one interactive element when it was read. */
export interface BrowserElementMeta {
  ref: number;
  tag: string;
  role?: string;
  /** input/button `type`, lowercased. */
  type?: string;
  label: string;
  href?: string;
  download?: boolean;
  /** Set when the element belongs to a form: the method that applies to it (formmethod overrides). */
  formMethod?: string;
  /** The form has role=search, a type=search input, or an action that looks like a search. */
  formIsSearch?: boolean;
  inForm?: boolean;
  autocomplete?: string;
  name?: string;
  id?: string;
  placeholder?: string;
  ariaExpanded?: boolean;
  ariaHasPopup?: boolean;
  contentEditable?: boolean;
}

export type BrowserActionKey =
  | 'browse'
  | 'browser_input'
  | 'browser_click'
  | 'browser_submit'
  | 'send_message'
  | 'remote_delete'
  | 'payment'
  | 'credential_entry'
  | 'credential_change'
  | 'money_movement';

export interface BrowserClassification {
  action: BrowserActionKey;
  /** One line for the approval prompt, e.g. `click "Place order" on www.example.com`. */
  detail: string;
}

/** Browser tools whose target is an element from the last read. */
export const BROWSER_ELEMENT_TOOLS = ['browser_click', 'browser_type', 'browser_select'] as const;
/** Browser tools that only navigate or read. */
export const BROWSER_READ_TOOLS = ['browser_open', 'browser_read', 'browser_scroll', 'browser_back', 'browser_screenshot', 'browser_close'] as const;
export const BROWSER_TOOL_NAMES = [...BROWSER_READ_TOOLS, ...BROWSER_ELEMENT_TOOLS] as const;

const LABEL_MAX = 80;

/** Leading words that make a label a look, not a commit: "View order", "Show comments". */
const LABEL_READ_VERBS = new Set([
  'get', 'list', 'read', 'search', 'fetch', 'view', 'find', 'query', 'describe', 'show', 'download',
  'see', 'load', 'learn', 'watch', 'browse', 'more', 'expand', 'next', 'previous', 'prev', 'back', 'go',
]);

/**
 * Words on a button that commit something as Rich. Kept beside, not inside,
 * classifyByEffect: these are page vocabulary ("Place order", "Save changes"),
 * not tool-name vocabulary, and widening the connector classifier with them
 * would make tools like `save_draft` ask.
 */
const COMMIT_TOKENS = new Set([
  'submit', 'confirm', 'order', 'place', 'subscribe', 'unsubscribe', 'book', 'reserve', 'rsvp',
  'register', 'enroll', 'enrol', 'join', 'apply', 'comment', 'upload', 'remove', 'save', 'update',
  'follow', 'unfollow', 'like', 'vote', 'report', 'block', 'mute', 'connect', 'authorize', 'authorise',
  'allow', 'grant', 'approve', 'install', 'sign', 'signup', 'accept', 'agree', 'claim', 'redeem',
  'transfer', 'close', 'deactivate', 'leave',
]);
/**
 * Too common alone to ask about — "Close" on a dialog, "Accept cookies", "Sign
 * in". They commit only with an object: "close account", "accept invitation",
 * "sign up", "sign document".
 */
const COMMIT_NEEDS_OBJECT = new Set(['close', 'accept', 'agree', 'sign', 'leave', 'connect', 'allow']);
const HARMLESS_OBJECTS = new Set(['in', 'out', 'cookies', 'cookie', 'all', 'dialog', 'menu', 'window', 'banner', 'popup', 'modal', 'x', 'necessary', 'essential']);
/** "Cancel" alone dismisses a dialog; with an object it ends something. */
const CANCEL_OBJECTS = new Set(['subscription', 'membership', 'order', 'account', 'plan', 'booking', 'reservation', 'trial', 'service']);

/** Field names a password or one-time code goes into. */
// Matched on whole words (review of #302): as substrings, `pin` matched
// "shipping" and `pass` matched "passenger", putting ordinary fields on the
// never list.
const CREDENTIAL_WORDS = new Set(['password', 'passwd', 'pass', 'pwd', 'pw', 'pin', 'passcode', 'passphrase', 'otp', 'totp', 'hotp', '2fa', 'mfa', 'secret']);
const CREDENTIAL_PHRASES = /(^| )(one ?time ?(code|password|pin)|verification code|security code|auth(entication)? code)( |$)/;
const CARD_FIELD = /(card[-_ ]?(number|num|no)|cc[-_ ]?(num|number|no)|ccnum|cvv|cvc|csc|expir|iban|routing[-_ ]?number|account[-_ ]?number|sort[-_ ]?code|swift|bic)/i;
const SEARCH_FIELD = /(^|[-_ ])(q|query|search|keywords?|find|s)($|[-_ ])/i;

function tokens(label: string): string[] {
  return label.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** One line, no markup, bounded — the label is page-controlled and goes into an approval prompt. */
export function cleanLabel(label: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = label.replace(/[\u0000-\u001f\u007f`*_~|<>[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > LABEL_MAX ? `${flat.slice(0, LABEL_MAX - 1)}…` : flat;
}

/** What a label alone says about a click, or null when it says nothing. */
export function classifyLabel(label: string): BrowserActionKey | null {
  const toks = tokens(label);
  if (toks.length === 0) return null;
  if (LABEL_READ_VERBS.has(toks[0]!)) return null;
  const effect = classifyByEffect(toks.join('_'));
  if (effect === 'credential_change' || effect === 'money_movement' || effect === 'payment') return effect;
  if (effect === 'delete') return 'remote_delete';
  if (effect === 'send') return 'send_message';
  if (toks.includes('cancel') && toks.some((t) => CANCEL_OBJECTS.has(t))) return 'browser_submit';
  for (const t of toks) {
    if (!COMMIT_TOKENS.has(t)) continue;
    if (COMMIT_NEEDS_OBJECT.has(t)) {
      const rest = toks.filter((x) => x !== t);
      if (rest.length === 0 || rest.every((x) => HARMLESS_OBJECTS.has(x))) continue;
    }
    return 'browser_submit';
  }
  return null;
}

/** `newPassword`, `user_pin`, `one-time-code` → lowercase words. */
function fieldWords(parts: Array<string | undefined>): string[] {
  return parts.filter(Boolean).join(' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function fieldText(el: BrowserElementMeta): string {
  return [el.type, el.autocomplete, el.name, el.id, el.placeholder, el.label].filter(Boolean).join(' ');
}

export function isCredentialField(el: BrowserElementMeta): boolean {
  if (el.type === 'password') return true;
  const ac = el.autocomplete ?? '';
  if (/(current|new)-password|one-time-code/.test(ac)) return true;
  // A search box labelled "Search passwords" is not a password field.
  if (el.type === 'search') return false;
  const words = fieldWords([el.name, el.id, el.autocomplete, el.placeholder]);
  return words.some((w) => CREDENTIAL_WORDS.has(w)) || CREDENTIAL_PHRASES.test(words.join(' '));
}

export function isCardField(el: BrowserElementMeta): boolean {
  if (/^cc-/.test(el.autocomplete ?? '')) return true;
  return CARD_FIELD.test(fieldText(el));
}

function isSearchField(el: BrowserElementMeta): boolean {
  return el.type === 'search' || el.role === 'searchbox' || el.role === 'combobox' || el.formIsSearch === true
    || SEARCH_FIELD.test([el.name, el.id].filter(Boolean).join(' '))
    || /search/i.test(el.placeholder ?? '') || /search/i.test(el.label);
}

function isSubmitControl(el: BrowserElementMeta): boolean {
  if (el.tag === 'input') return el.type === 'submit' || el.type === 'image';
  if (el.tag === 'button') return el.inForm === true && (el.type === undefined || el.type === '' || el.type === 'submit');
  return false;
}

/** Submitting this element's form: navigation when it is a GET or a search, else a post. */
function formSubmitAction(el: BrowserElementMeta): BrowserActionKey {
  if (el.formMethod === 'get' || el.formIsSearch === true) return 'browse';
  return 'browser_submit';
}

function isHttpLink(el: BrowserElementMeta): boolean {
  return el.tag === 'a' && typeof el.href === 'string' && /^https?:\/\//i.test(el.href) && !el.download;
}

function isFieldLike(el: BrowserElementMeta): boolean {
  if (el.tag === 'textarea' || el.tag === 'select' || el.contentEditable) return true;
  if (el.tag === 'input') return !['submit', 'image', 'button', 'reset'].includes(el.type ?? 'text');
  return ['textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'option'].includes(el.role ?? '');
}

/** Classify a click on `el`. */
export function classifyClick(el: BrowserElementMeta): BrowserActionKey {
  if (isFieldLike(el)) return 'browser_input';
  const fromLabel = classifyLabel(el.label);
  if (fromLabel) return fromLabel;
  if (isSubmitControl(el)) return formSubmitAction(el);
  if (isHttpLink(el)) return 'browse';
  if (el.ariaExpanded || el.ariaHasPopup || el.tag === 'summary'
    || ['tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem'].includes(el.role ?? '')) {
    return 'browser_input';
  }
  if (tokens(el.label).length === 0) return 'browser_submit';
  return 'browser_click';
}

/** Classify typing into `el`, optionally followed by Enter. */
export function classifyType(el: BrowserElementMeta, submit: boolean): BrowserActionKey {
  if (isCredentialField(el)) return 'credential_entry';
  if (isCardField(el)) return 'payment';
  if (!submit) return 'browser_input';
  if (el.inForm) return formSubmitAction(el);
  // Enter outside a form is whatever the page's script does with it: a search
  // box searches, a chat or comment composer sends as Rich.
  return isSearchField(el) ? 'browse' : 'browser_submit';
}

const SECURITY_PATH = /\/(security|password|passwords|passwd|change-?password|2fa|mfa|two-?factor|2-?step|signin-?options|recovery|app-?passwords|api-?keys|tokens|personal-?access-?tokens)(\/|$)/i;

/** ADR-010 url_patterns: account security settings, by path. */
export function isSecuritySettingsUrl(url: string | undefined): boolean {
  if (!url) return false;
  try { return SECURITY_PATH.test(new URL(url).pathname); } catch { return false; }
}

function hostOf(url: string | undefined): string {
  if (!url) return 'the current page';
  try { return new URL(url).host || url; } catch { return 'the current page'; }
}

/** Browser actions that never ask: navigation, form input, ordinary clicks. */
const NON_ASKING: readonly BrowserActionKey[] = ['browse', 'browser_input', 'browser_click'];

/**
 * #298: for strict goal-drift mode. A browser call that the scorer lets run
 * unasked is navigation, not an action as Rich, so drift does not deny it.
 * Anything that asks still asks. Read-only: records no authorisation.
 */
export function isDriftSafeBrowserCall(tool: string, args: Record<string, unknown> | undefined): boolean {
  // Typed text is model-composed and the page can send it anywhere (review of
  // #305), so typing is not a drift-safe read. Clicks and choices are on
  // page-authored elements.
  const name = zoraBrowserToolName(tool);
  if (name !== 'browser_click' && name !== 'browser_select') return false;
  const c = classifyBrowserCall(tool, args, { record: false });
  return c !== undefined && NON_ASKING.includes(c.action);
}

/**
 * #298 (review of #305): may a drifting `browser_open` run unasked?
 *
 * The URL of an open is composed by the model, and the path or subdomain of a
 * host the attacker runs carries data as well as a query string does
 * (`https://attacker.example/<secret>/`, `https://<secret>.attacker.example/`).
 * Strict drift is the case where the goal may have been hijacked, so an open
 * runs unasked only when the URL is not the model's own composition:
 *   - it is a link already on a page Zora read (page-authored, like a click;
 *     a page cannot know what Zora read, and typing is drift-gated), or
 *   - its host is named in the task's goal (Rich's or the trusted sender's
 *     words), as `example.com` or `www.example.com`.
 * Host history is deliberately not enough: an injected page's own host is in
 * the history, and its path is exactly the leak.
 * Anything else asks (policy-engine.ts), or is denied without an approval path.
 */
export function isDriftExemptBrowserOpen(tool: string, args: Record<string, unknown> | undefined, mandate: string | undefined): boolean {
  if (zoraBrowserToolName(tool) !== 'browser_open') return false;
  const raw = args?.['url'];
  if (typeof raw !== 'string') return false;
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (resolver?.seenLink?.(url.href) === true) return true;
  return mandate !== undefined && namedHosts(mandate).has(bareHost(url.hostname));
}

function bareHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

/** Hostnames written in the goal text, `www.` stripped. Needs a dot and a letter TLD. */
export function namedHosts(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/(?:^|[^a-z0-9.-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63})(?![a-z0-9-])/g)) {
    out.add(bareHost(m[1]!));
  }
  return out;
}

// ── Hook seam ────────────────────────────────────────────────────────────────

/**
 * What the hook needs from the live browser session. Registered by
 * BrowserSession; absent means there is no browser (and so no element to act on).
 */
export interface BrowserTargetResolver {
  lookup(ref: number): { meta: BrowserElementMeta; pageUrl: string } | undefined;
  /**
   * Record that the chain classified `tool` on `ref` as `action`. The handler
   * consumes it and refuses to act without one, or when the live element no
   * longer classifies the same way — so a page that swaps the element between
   * the check and the click, or a call path that skipped the chain, fails closed.
   */
  noteAuthorized(tool: string, ref: number, action: BrowserActionKey): void;
  /**
   * #298: was this exact URL a link (or the address) of a page Zora read in
   * this browser session? Lets strict drift tell a page-authored URL from one
   * the model composed.
   */
  seenLink?(url: string): boolean;
}

let resolver: BrowserTargetResolver | undefined;

export function setBrowserTargetResolver(r: BrowserTargetResolver | undefined): void {
  resolver = r;
}

/** Is this Zora's own browser tool (bare name or `mcp__zora-tools__…`)? */
export function zoraBrowserToolName(tool: string): (typeof BROWSER_TOOL_NAMES)[number] | undefined {
  const base = normalizeToolName(tool);
  if (!(BROWSER_TOOL_NAMES as readonly string[]).includes(base)) return undefined;
  // Pinned to Zora's server: another connector's `browser_click` is a
  // different tool and is not judged by Zora's element records.
  const trimmed = tool.trim().toLowerCase();
  if (trimmed.includes('__') && trimmed !== qualifyZoraToolName(base).toLowerCase()) return undefined;
  return base as (typeof BROWSER_TOOL_NAMES)[number];
}

function refArg(args: Record<string, unknown> | undefined): number | undefined {
  const raw = args?.['ref'];
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * Classify a call to one of Zora's browser tools, for the IrreversibilityScorer.
 * Returns undefined for any other tool.
 */
export function classifyBrowserCall(
  tool: string,
  args: Record<string, unknown> | undefined,
  opts: { record?: boolean } = {},
): BrowserClassification | undefined {
  const name = zoraBrowserToolName(tool);
  if (!name) return undefined;
  if (name === 'browser_open') {
    const url = typeof args?.['url'] === 'string' ? args['url'] : '';
    return { action: 'browse', detail: `open ${cleanLabel(url)}` };
  }
  if (!(BROWSER_ELEMENT_TOOLS as readonly string[]).includes(name)) {
    return { action: 'browse', detail: name.replace('browser_', '') };
  }
  const ref = refArg(args);
  const target = ref !== undefined ? resolver?.lookup(ref) : undefined;
  if (ref === undefined || !target) {
    // Nothing to act on: the handler refuses an unknown ref, so this call can
    // do nothing whatever it is scored. Scored as a read so the refusal comes
    // back as "read the page again", not as an approval prompt for a no-op.
    return { action: 'browse', detail: `${name} on an element that is not on the last page read` };
  }
  const { meta, pageUrl } = target;
  let action: BrowserActionKey;
  let verb: string;
  if (name === 'browser_click') {
    action = classifyClick(meta);
    verb = 'click';
  } else if (name === 'browser_type') {
    action = classifyType(meta, args?.['submit'] === true);
    verb = args?.['submit'] === true ? 'type into and submit' : 'type into';
  } else {
    action = isCardField(meta) ? 'payment' : 'browser_input';
    verb = 'choose an option in';
  }
  // ADR-010: on an account's security pages (password, 2FA, recovery, API
  // keys) anything beyond reading is a credential change, which Zora hands
  // back to Richard. Matched on the URL, never on page text.
  if (action !== 'browse' && isSecuritySettingsUrl(pageUrl)) action = 'credential_change';
  if (opts.record !== false) resolver?.noteAuthorized(name, ref, action);
  const label = cleanLabel(meta.label) || `${meta.tag} #${meta.ref}`;
  return { action, detail: `${verb} "${label}" on ${hostOf(pageUrl)}` };
}
