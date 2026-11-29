/**
 * Where Zora's browser may go — #298.
 *
 * The browser runs on Rich's Mac, inside his network. A page that can make it
 * request `http://localhost:8070` reaches Zora's own dashboard; `192.168.1.1`
 * reaches his router. That is server-side request forgery with a real browser
 * attached, so private, loopback and link-local addresses are refused for every
 * request the page makes, not only for the URL the model typed.
 * `allow_private_hosts` opens named hosts deliberately.
 *
 * This module is the up-front check (clear reasons, used in `context.route`).
 * It cannot see redirect hops or the address Chromium finally connects to;
 * egress-proxy.ts enforces the same rules on the connection itself.
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface UrlPolicyConfig {
  blockedDomains: readonly string[];
  allowPrivateHosts: readonly string[];
}

export type UrlVerdict = { allowed: true } | { allowed: false; reason: string };

/** Schemes a page may load besides http(s): inline and same-document resources only. */
const PASSIVE_SCHEMES = new Set(['data:', 'blob:', 'about:']);

function ipv4Private(ip: string): boolean {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p as [number, number, number, number];
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)   // CGNAT, also Tailscale
    || (a === 169 && b === 254)             // link-local, cloud metadata
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || a >= 224;                            // multicast, reserved, broadcast
}

/** Is this literal IP address one the browser must not reach? */
export function isPrivateAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, '').toLowerCase();
  const kind = isIP(bare);
  if (kind === 4) return ipv4Private(bare);
  if (kind === 6) {
    if (bare === '::' || bare === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
    if (mapped) return ipv4Private(mapped[1]!);
    // WHATWG URL rewrites ::ffff:127.0.0.1 as ::ffff:7f00:1.
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bare);
    if (hex) {
      const hi = parseInt(hex[1]!, 16);
      const lo = parseInt(hex[2]!, 16);
      return ipv4Private(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return /^(fc|fd|fe[89ab])/.test(bare);
  }
  return false;
}

function hostMatches(host: string, entry: string): boolean {
  const e = entry.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  return e !== '' && (host === e || host.endsWith(`.${e}`));
}

/** Names that never resolve to the public internet. */
function isPrivateName(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home.arpa')
    || !host.includes('.');
}

/** Checks that need no DNS: scheme, blocklist, literal and private names. */
export function checkUrlStatic(rawUrl: string, cfg: UrlPolicyConfig): UrlVerdict & { host?: string } {
  let url: URL;
  try { url = new URL(rawUrl); } catch { return { allowed: false, reason: `not a valid URL: ${rawUrl.slice(0, 200)}` }; }
  if (PASSIVE_SCHEMES.has(url.protocol)) return { allowed: true };
  if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return { allowed: false, reason: `${url.protocol} URLs are not allowed in Zora's browser (only http and https)` };
  }
  if (url.username || url.password) {
    return { allowed: false, reason: 'URLs with embedded credentials are not allowed' };
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (cfg.blockedDomains.some((d) => hostMatches(host, d))) {
    return { allowed: false, reason: `${host} is on the browser's blocked_domains list` };
  }
  if (cfg.allowPrivateHosts.some((d) => hostMatches(host, d))) return { allowed: true, host };
  if (isIP(host) ? isPrivateAddress(host) : isPrivateName(host)) {
    return {
      allowed: false,
      reason: `${host} is a local or private-network address. Zora's browser only visits the public web; `
        + 'add the host to [browser] allow_private_hosts to open it deliberately.',
    };
  }
  return { allowed: true, host };
}

export type Resolver = (host: string) => Promise<string[]>;

const defaultResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/**
 * The full check: static rules, then DNS, so `rebind.example` pointing at
 * 127.0.0.1 is refused like 127.0.0.1 itself. Results are cached briefly per
 * host because every subresource on a page goes through here.
 */
export class UrlPolicy {
  private readonly _cache = new Map<string, { verdict: UrlVerdict; at: number }>();

  constructor(private readonly _cfg: UrlPolicyConfig, private readonly _resolve: Resolver = defaultResolver, private readonly _ttlMs = 60_000) {}

  async check(rawUrl: string): Promise<UrlVerdict> {
    const s = checkUrlStatic(rawUrl, this._cfg);
    if (!s.allowed || !s.host || isIP(s.host)) return s.allowed ? { allowed: true } : s;
    if (this._cfg.allowPrivateHosts.some((d) => hostMatches(s.host!, d))) return { allowed: true };
    const hit = this._cache.get(s.host);
    if (hit && Date.now() - hit.at < this._ttlMs) return hit.verdict;
    let verdict: UrlVerdict = { allowed: true };
    try {
      const addrs = await this._resolve(s.host);
      const bad = addrs.find((a) => isPrivateAddress(a));
      if (bad) verdict = { allowed: false, reason: `${s.host} resolves to a private address (${bad})` };
    } catch {
      // Fail closed (review of #302): Chromium's resolver is not ours, so
      // "our lookup failed" says nothing about where the browser would go.
      // Not cached, so a transient DNS error does not stick. The egress proxy
      // is the real enforcement; this check gives the model a clear reason.
      return { allowed: false, reason: `could not resolve ${s.host}` };
    }
    this._cache.set(s.host, { verdict, at: Date.now() });
    return verdict;
  }
}
