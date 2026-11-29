/**
 * BrowserSession — Zora's own browser, on this machine — #298.
 *
 * One Chromium with its own persistent profile (`~/.zora/browser/profile`), so
 * Zora is signed in to exactly the sites Rich signed it in to with
 * `zora-agent browser login`, never to his everyday Chrome. Launched lazily on
 * the first browser tool call and closed after a few idle minutes, which also
 * frees the profile for the login command.
 *
 * Safety lives in three places, none of which trusts the model:
 *   - classify.ts decides, from element attributes, whether a click or a
 *     keystroke asks first; the IrreversibilityScorer applies it.
 *   - The handler acts only on an element the chain classified, and only if
 *     the live element still classifies the same way (`_authorize`).
 *   - url-policy.ts refuses private-network requests for everything the page
 *     loads, and downloads, service workers and dialogs are switched off.
 *
 * One active tab, with calls serialised. Zora tools do not receive a job id,
 * so a per-job tab would need one threaded through; for a personal agent one
 * tab is what a person would use too.
 */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import type { BrowserContext, Page } from 'playwright-core';
import { createLogger } from '../../utils/logger.js';
import {
  classifyClick,
  classifyType,
  isCardField,
  setBrowserTargetResolver,
  type BrowserActionKey,
  type BrowserElementMeta,
  type BrowserTargetResolver,
} from './classify.js';
import { snapshotScript, type SnapshotArgs, type SnapshotResult } from './page-snapshot.js';
import { UrlPolicy } from './url-policy.js';
import { EgressProxy } from './egress-proxy.js';
import type { BrowserConfig } from '../../types.js';

const log = createLogger('browser-session');

export const DEFAULT_BROWSER_PROFILE_DIR = path.join(os.homedir(), '.zora', 'browser', 'profile');
export const DEFAULT_SCREENSHOT_DIR = path.join(os.homedir(), '.zora', 'workspace', 'browser');

const MAX_PAGE_CHARS = 24_000;
const MAX_ELEMENTS = 400;
const NAV_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 10_000;

export interface ResolvedBrowserConfig {
  enabled: boolean;
  headless: boolean;
  channel: string;
  executablePath: string;
  profileDir: string;
  blockedDomains: string[];
  allowPrivateHosts: string[];
  idleCloseMs: number;
}

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
}

/** `[browser]` from config.toml, validated, with defaults. */
export function resolveBrowserConfig(raw: BrowserConfig | undefined): ResolvedBrowserConfig {
  const r = raw ?? {};
  const idle = typeof r.idle_close_minutes === 'number' && r.idle_close_minutes > 0 ? r.idle_close_minutes : 10;
  return {
    enabled: r.enabled !== false,
    headless: r.headless !== false,
    // Rich's Mac already has Google Chrome; using it avoids a 150 MB download.
    // Playwright's own Chromium is the fallback when it is missing.
    channel: typeof r.channel === 'string' ? r.channel : 'chrome',
    executablePath: typeof r.executable_path === 'string' ? expandHome(r.executable_path) : (process.env['ZORA_BROWSER_EXECUTABLE'] ?? ''),
    profileDir: typeof r.profile_dir === 'string' && r.profile_dir ? expandHome(r.profile_dir) : DEFAULT_BROWSER_PROFILE_DIR,
    blockedDomains: stringList(r.blocked_domains),
    allowPrivateHosts: stringList(r.allow_private_hosts),
    idleCloseMs: idle * 60_000,
  };
}

/**
 * policy.toml `[network] denied_domains` entries (`"https://*.example.com"`,
 * `"example.com/*"`) as plain hosts for the blocked_domains suffix match.
 * `"*"` is handled by the caller (no browser at all).
 */
export function policyDomainsToHosts(entries: readonly string[]): string[] {
  return entries
    .map((e) => e.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^\*\./, '').replace(/[/:].*$/, ''))
    .filter((h) => h !== '' && h !== '*' && !h.includes('*'));
}

export const BROWSER_SETUP_HINT =
  'Zora\'s browser needs Google Chrome, or Playwright\'s Chromium: run `npx playwright install chromium`, '
  + 'or set [browser] executable_path in ~/.zora/config.toml.';

/** Launch a persistent Chromium on `cfg.profileDir`, trying the configured binary, then Chrome, then bundled Chromium. */
export async function launchPersistent(cfg: ResolvedBrowserConfig, headless: boolean, proxyUrl?: string): Promise<BrowserContext> {
  let chromium: typeof import('playwright-core').chromium;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    throw new Error(`playwright-core is not installed. Reinstall zora-agent with optional dependencies. ${BROWSER_SETUP_HINT}`);
  }
  await fs.mkdir(cfg.profileDir, { recursive: true, mode: 0o700 });
  const base = {
    headless,
    acceptDownloads: false,
    // A service worker's fetches are not seen by context.route, so they would
    // slip past the private-network check.
    serviceWorkers: 'block' as const,
    viewport: { width: 1280, height: 900 },
    args: ['--disable-features=Translate,MediaRouter', '--no-default-browser-check'],
    // #298: every connection goes through the egress proxy, which connects
    // only to the address it checked. `<-loopback>` stops Chromium exempting
    // localhost from the proxy, which it otherwise does implicitly.
    ...(proxyUrl ? { proxy: { server: proxyUrl, bypass: '<-loopback>' } } : {}),
  };
  const attempts: Array<{ label: string; opts: Record<string, unknown> }> = [];
  if (cfg.executablePath) attempts.push({ label: cfg.executablePath, opts: { executablePath: cfg.executablePath } });
  if (cfg.channel) attempts.push({ label: `channel ${cfg.channel}`, opts: { channel: cfg.channel } });
  attempts.push({ label: 'bundled chromium', opts: {} });
  const errors: string[] = [];
  for (const a of attempts) {
    try {
      return await chromium.launchPersistentContext(cfg.profileDir, { ...base, ...a.opts });
    } catch (err) {
      const msg = err instanceof Error ? err.message.split('\n')[0]! : String(err);
      errors.push(`${a.label}: ${msg}`);
      if (/ProcessSingleton|profile.*in use|SingletonLock/i.test(msg)) {
        throw new Error('Zora\'s browser profile is open in another window (is `zora-agent browser login` still running?). Close it and try again.');
      }
    }
  }
  throw new Error(`Could not start a browser. ${BROWSER_SETUP_HINT} Tried: ${errors.join('; ')}`);
}

function evaluateSnapshot(page: Page, args: SnapshotArgs): Promise<SnapshotResult> {
  return page.evaluate(snapshotScript(args)) as Promise<SnapshotResult>;
}

interface AuthorizedEntry { tool: string; action: BrowserActionKey; generation: number }

export interface PageView {
  url: string;
  title: string;
  text: string;
  elementCount: number;
  truncated: boolean;
  notes: string[];
}

const MAX_SEEN_LINKS = 5000;

/** Canonical http(s) form of a link, so `HTTPS://Example.com` and `https://example.com/` compare equal. */
function normalizeLink(raw: string): string | undefined {
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch { return undefined; }
}

export class BrowserSession implements BrowserTargetResolver {
  readonly config: ResolvedBrowserConfig;
  private readonly _urlPolicy: UrlPolicy;
  private _context: BrowserContext | undefined;
  private _launching: Promise<BrowserContext> | undefined;
  private _page: Page | undefined;
  private _refs = new Map<number, BrowserElementMeta>();
  private _refsUrl = '';
  private _generation = 0;
  private _authorized = new Map<string, AuthorizedEntry[]>();
  /** #298: links and addresses of pages read this session, for strict drift. Insertion-ordered, capped. */
  private _seenLinks = new Set<string>();
  private _queue: Promise<unknown> = Promise.resolve();
  private _idleTimer: ReturnType<typeof setTimeout> | undefined;
  private _notes: string[] = [];
  private readonly _launch: (cfg: ResolvedBrowserConfig, headless: boolean, proxyUrl?: string) => Promise<BrowserContext>;
  private readonly _proxy: EgressProxy;

  constructor(config: ResolvedBrowserConfig, opts: { urlPolicy?: UrlPolicy; launch?: typeof launchPersistent; register?: boolean } = {}) {
    this.config = config;
    this._urlPolicy = opts.urlPolicy ?? new UrlPolicy({ blockedDomains: config.blockedDomains, allowPrivateHosts: config.allowPrivateHosts });
    this._launch = opts.launch ?? launchPersistent;
    this._proxy = new EgressProxy({ blockedDomains: config.blockedDomains, allowPrivateHosts: config.allowPrivateHosts });
    if (opts.register !== false) setBrowserTargetResolver(this);
  }

  // ── BrowserTargetResolver (called from the PreToolUse chain) ──

  lookup(ref: number): { meta: BrowserElementMeta; pageUrl: string } | undefined {
    const meta = this._refs.get(ref);
    return meta ? { meta, pageUrl: this._refsUrl } : undefined;
  }

  seenLink(url: string): boolean {
    return this._seenLinks.has(normalizeLink(url) ?? '');
  }

  private _noteSeen(raw: string | undefined): void {
    const href = raw ? normalizeLink(raw) : undefined;
    if (!href) return;
    this._seenLinks.delete(href);
    this._seenLinks.add(href);
    if (this._seenLinks.size > MAX_SEEN_LINKS) {
      const oldest = this._seenLinks.values().next().value;
      if (oldest !== undefined) this._seenLinks.delete(oldest);
    }
  }

  noteAuthorized(tool: string, ref: number, action: BrowserActionKey): void {
    const key = `${tool}:${ref}`;
    const list = this._authorized.get(key) ?? [];
    list.push({ tool, action, generation: this._generation });
    this._authorized.set(key, list.slice(-8));
  }

  /**
   * Take the chain's verdict for this call and check it still holds against the
   * live element. Throws (refusing the action) when there is no verdict — the
   * call did not pass through the policy chain — or the element changed.
   */
  private async _authorize(tool: string, ref: number, live: BrowserElementMeta, liveAction: BrowserActionKey): Promise<void> {
    const key = `${tool}:${ref}`;
    // Newest verdict only; older ones (calls the gate denied) are dropped so
    // they can never authorise a later call.
    const entry = this._authorized.get(key)?.pop();
    this._authorized.delete(key);
    if (!entry || entry.generation !== this._generation) {
      throw new Error(`Refusing ${tool} on [${ref}]: it was not checked by Zora's policy chain for the page as last read. Call browser_read and try again.`);
    }
    if (entry.action !== liveAction) {
      log.warn({ tool, ref, authorized: entry.action, live: liveAction, label: live.label.slice(0, 80) }, 'Browser element changed between check and action');
      throw new Error(`Refusing ${tool} on [${ref}]: the element changed after the page was read. Call browser_read and try again.`);
    }
  }

  // ── lifecycle ──

  private _touch(): void {
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => { void this.close(); }, this.config.idleCloseMs);
    this._idleTimer.unref?.();
  }

  /** Serialise every browser call: one tab, one action at a time. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this._queue.then(fn, fn);
    this._queue = next.catch(() => undefined);
    return next;
  }

  private async _ctx(): Promise<BrowserContext> {
    if (this._context) return this._context;
    this._launching ??= (async () => {
      const proxyUrl = await this._proxy.start();
      const ctx = await this._launch(this.config, this.config.headless, proxyUrl);
      await this._guard(ctx);
      ctx.on('close', () => { this._context = undefined; this._page = undefined; this._resetRefs(); });
      ctx.on('page', (p) => this._watchPage(p));
      for (const p of ctx.pages()) this._watchPage(p);
      this._context = ctx;
      return ctx;
    })().finally(() => { this._launching = undefined; });
    return this._launching;
  }

  /** Every request the page makes passes the URL policy. */
  private async _guard(ctx: BrowserContext): Promise<void> {
    await ctx.route('**/*', async (route) => {
      const url = route.request().url();
      const verdict = await this._urlPolicy.check(url);
      if (verdict.allowed) return route.continue();
      if (route.request().isNavigationRequest()) this._notes.push(`Blocked: ${verdict.reason}`);
      log.info({ url: url.slice(0, 200), reason: verdict.reason }, 'Browser request blocked');
      return route.abort('blockedbyclient');
    });
    await ctx.routeWebSocket(() => true, async (ws) => {
      const verdict = await this._urlPolicy.check(ws.url());
      if (verdict.allowed) ws.connectToServer();
      else ws.close({ code: 1008, reason: 'blocked by Zora' });
    });
  }

  private _watchPage(p: Page): void {
    p.setDefaultTimeout(ACTION_TIMEOUT_MS);
    p.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
    // A confirm() is usually "Are you sure you want to delete…?"; dismissing
    // is the answer that changes nothing.
    p.on('dialog', (d) => {
      this._notes.push(`The page showed a ${d.type()} dialog ("${d.message().slice(0, 160)}"); Zora dismissed it.`);
      d.dismiss().catch(() => undefined);
    });
    p.on('download', (d) => { this._notes.push(`The page tried to download ${d.suggestedFilename()}; downloads are off.`); d.cancel().catch(() => undefined); });
    p.on('filechooser', () => { this._notes.push('The page opened a file picker; Zora does not upload files.'); });
    // A link with target=_blank opens a tab; follow it, as a person would.
    const opener = this._page;
    void p.opener().then((o) => { if (o && o === opener) this._page = p; }).catch(() => undefined);
  }

  private _resetRefs(): void {
    this._refs.clear();
    this._refsUrl = '';
    this._generation++;
    this._authorized.clear();
  }

  private async _activePage(): Promise<Page> {
    const ctx = await this._ctx();
    if (this._page && !this._page.isClosed()) return this._page;
    const open = ctx.pages().filter((p) => !p.isClosed());
    this._page = open[open.length - 1] ?? await ctx.newPage();
    return this._page;
  }

  async close(): Promise<void> {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = undefined; }
    const ctx = this._context;
    this._context = undefined;
    this._page = undefined;
    this._resetRefs();
    this._seenLinks.clear();
    if (ctx) await ctx.close().catch((err) => log.warn({ err: String(err) }, 'Browser close failed'));
    await this._proxy.stop().catch(() => undefined);
  }

  /** Stop answering for the hook (shutdown). */
  async dispose(): Promise<void> {
    setBrowserTargetResolver(undefined);
    await this.close();
  }

  // ── actions (each runs inside run()) ──

  private async _read(page: Page): Promise<PageView> {
    await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    let snap: SnapshotResult;
    try {
      snap = await evaluateSnapshot(page, { maxChars: MAX_PAGE_CHARS, maxElements: MAX_ELEMENTS });
    } catch (err) {
      // A navigation mid-read destroys the context; one retry once it settles.
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
      snap = await evaluateSnapshot(page, { maxChars: MAX_PAGE_CHARS, maxElements: MAX_ELEMENTS }).catch(() => {
        throw err;
      });
    }
    this._resetRefs();
    for (const m of snap.elements) {
      this._refs.set(m.ref, m);
      if (m.tag === 'a') this._noteSeen(m.href);
    }
    this._refsUrl = page.url();
    this._noteSeen(this._refsUrl);
    const notes = this._notes.splice(0);
    return { url: page.url(), title: await page.title().catch(() => ''), text: snap.text, elementCount: snap.elements.length, truncated: snap.truncated, notes };
  }

  async open(url: string): Promise<PageView> {
    return this.run(async () => {
      this._touch();
      const verdict = await this._urlPolicy.check(url);
      if (!verdict.allowed) throw new Error(verdict.reason);
      const page = await this._activePage();
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded' }).catch((err: unknown) => {
        const blocked = this._notes.find((n) => n.startsWith('Blocked:'));
        throw new Error(blocked ?? `Could not open ${url}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
      });
      await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => undefined);
      const view = await this._read(page);
      if (resp && resp.status() >= 400) view.notes.unshift(`HTTP ${resp.status()}`);
      return view;
    });
  }

  async read(): Promise<PageView> {
    return this.run(async () => {
      this._touch();
      const page = await this._activePage();
      if (page.url() === 'about:blank') throw new Error('No page is open. Use browser_open first.');
      return this._read(page);
    });
  }

  private async _live(page: Page, ref: number): Promise<BrowserElementMeta> {
    if (!this._refs.has(ref)) throw new Error(`There is no element [${ref}] on the page as last read. Call browser_read to see the current elements.`);
    const res = await evaluateSnapshot(page, { maxChars: 0, maxElements: 0, onlyRef: ref });
    const live = res.elements[0];
    if (!live) throw new Error(`Element [${ref}] is gone from the page. Call browser_read and try again.`);
    return live;
  }

  private async _afterAction(page: Page): Promise<PageView> {
    await page.waitForLoadState('domcontentloaded', { timeout: NAV_TIMEOUT_MS }).catch(() => undefined);
    await page.waitForTimeout(500);
    const active = await this._activePage();
    return this._read(active);
  }

  async click(ref: number): Promise<PageView> {
    return this.run(async () => {
      this._touch();
      const page = await this._activePage();
      const live = await this._live(page, ref);
      await this._authorize('browser_click', ref, live, classifyClick(live));
      await page.locator(`[data-zora-ref="${ref}"]`).first().click();
      return this._afterAction(page);
    });
  }

  async type(ref: number, text: string, submit: boolean): Promise<PageView> {
    return this.run(async () => {
      this._touch();
      const page = await this._activePage();
      const live = await this._live(page, ref);
      await this._authorize('browser_type', ref, live, classifyType(live, submit));
      const loc = page.locator(`[data-zora-ref="${ref}"]`).first();
      await loc.fill(text);
      if (submit) await loc.press('Enter');
      return this._afterAction(page);
    });
  }

  async select(ref: number, option: string): Promise<PageView> {
    return this.run(async () => {
      this._touch();
      const page = await this._activePage();
      const live = await this._live(page, ref);
      await this._authorize('browser_select', ref, live, isCardField(live) ? 'payment' : 'browser_input');
      const loc = page.locator(`[data-zora-ref="${ref}"]`).first();
      await loc.selectOption({ label: option }).catch(() => loc.selectOption(option));
      return this._afterAction(page);
    });
  }

  async scroll(direction: 'down' | 'up'): Promise<PageView> {
    return this.run(async () => {
      this._touch();
      const page = await this._activePage();
      await page.mouse.wheel(0, direction === 'down' ? 1800 : -1800);
      await page.waitForTimeout(700);
      return this._read(page);
    });
  }

  async back(): Promise<PageView> {
    return this.run(async () => {
      this._touch();
      const page = await this._activePage();
      await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
      return this._read(page);
    });
  }

  async screenshot(dir = DEFAULT_SCREENSHOT_DIR): Promise<{ path: string; url: string }> {
    return this.run(async () => {
      this._touch();
      const page = await this._activePage();
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, `page-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
      await page.screenshot({ path: file, fullPage: false });
      return { path: file, url: page.url() };
    });
  }
}
