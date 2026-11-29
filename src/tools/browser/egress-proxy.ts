/**
 * EgressProxy — where the browser's private-network rule is actually enforced — #298.
 *
 * Checking URLs in `context.route` is not enough on its own, as review of #302
 * showed: Playwright does not run route handlers for redirect hops, so a public
 * page that answers `302 Location: http://localhost:8070/` reached Zora's
 * dashboard; and Chromium resolves DNS itself, so a host that answers our
 * lookup with a public address and Chromium's with 127.0.0.1 (DNS rebinding)
 * passes any check made before the connection.
 *
 * So the browser sends every connection through this local proxy. The proxy
 * resolves the host, refuses if any address is private (unless allowed), and
 * then connects to the address it checked — the checked address and the
 * connected address are the same, so there is nothing left to rebind. Every
 * redirect hop, subresource and websocket is a new connection through here.
 * Chromium is launched with `<-loopback>` so it does not exempt localhost from
 * the proxy.
 */

import http from 'node:http';
import net from 'node:net';
import { lookup } from 'node:dns/promises';
import type { Duplex } from 'node:stream';
import { checkUrlStatic, isPrivateAddress, type UrlPolicyConfig } from './url-policy.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('browser-egress-proxy');

export type HostResolver = (host: string) => Promise<string[]>;
const defaultResolver: HostResolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

export interface EgressVerdict { ok: true; address: string }
export interface EgressRefusal { ok: false; reason: string }

/** Resolve and check one host; returns the address to connect to. Fails closed. */
export async function resolveForEgress(
  host: string,
  port: number,
  cfg: UrlPolicyConfig,
  resolve: HostResolver = defaultResolver,
): Promise<EgressVerdict | EgressRefusal> {
  const bare = host.replace(/^\[|\]$/g, '');
  const scheme = port === 443 ? 'https' : 'http';
  const shown = net.isIPv6(bare) ? `[${bare}]` : bare;
  const s = checkUrlStatic(`${scheme}://${shown}:${port}/`, cfg);
  if (!s.allowed) return { ok: false, reason: s.reason };
  const allowedPrivate = cfg.allowPrivateHosts.some((d) => {
    const e = d.trim().toLowerCase().replace(/^\*\./, '');
    return e !== '' && (bare.toLowerCase() === e || bare.toLowerCase().endsWith(`.${e}`));
  });
  if (net.isIP(bare)) return { ok: true, address: bare };
  let addrs: string[];
  try {
    addrs = await resolve(bare);
  } catch {
    return { ok: false, reason: `could not resolve ${bare}` };
  }
  if (addrs.length === 0) return { ok: false, reason: `could not resolve ${bare}` };
  if (!allowedPrivate) {
    const bad = addrs.find((a) => isPrivateAddress(a));
    if (bad) return { ok: false, reason: `${bare} resolves to a private address (${bad})` };
  }
  return { ok: true, address: addrs[0]! };
}

function splitHostPort(authority: string, defaultPort: number): { host: string; port: number } | undefined {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(authority.trim());
  if (!m) return undefined;
  const port = m[2] ? Number(m[2]) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host: m[1]!.replace(/^\[|\]$/g, ''), port };
}

function refuseSocket(socket: Duplex, reason: string): void {
  socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\nX-Zora-Blocked: 1\r\n\r\nBlocked by Zora: ${reason}\r\n`);
}

export class EgressProxy {
  private _server: http.Server | undefined;
  private readonly _sockets = new Set<Duplex>();

  constructor(private readonly _cfg: UrlPolicyConfig, private readonly _resolve: HostResolver = defaultResolver) {}

  /** Start listening on 127.0.0.1; returns `http://127.0.0.1:<port>`. */
  async start(): Promise<string> {
    if (this._server) return this.url();
    const server = http.createServer((req, res) => { void this._forward(req, res); });
    server.on('connect', (req, socket, head) => { void this._tunnel(req, socket, head); });
    server.on('upgrade', (req, socket, head) => { void this._upgrade(req, socket, head); });
    server.on('connection', (s) => { this._sockets.add(s); s.on('close', () => this._sockets.delete(s)); });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this._server = server;
    return this.url();
  }

  url(): string {
    const addr = this._server?.address();
    if (!addr || typeof addr === 'string') throw new Error('egress proxy is not running');
    return `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    const s = this._server;
    this._server = undefined;
    for (const sock of this._sockets) sock.destroy();
    this._sockets.clear();
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }

  /** HTTPS and WSS: `CONNECT host:port`. */
  private async _tunnel(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    this._sockets.add(socket);
    socket.on('close', () => this._sockets.delete(socket));
    socket.on('error', () => undefined);
    const target = splitHostPort(req.url ?? '', 443);
    if (!target) return refuseSocket(socket, 'bad CONNECT target');
    const v = await resolveForEgress(target.host, target.port, this._cfg, this._resolve);
    if (!v.ok) {
      log.info({ host: target.host, reason: v.reason }, 'Browser connection refused');
      return refuseSocket(socket, v.reason);
    }
    const upstream = net.connect(target.port, v.address, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  }

  /** Plain HTTP: an absolute-URI request. */
  private async _forward(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let url: URL;
    try { url = new URL(req.url ?? ''); } catch { res.writeHead(400).end(); return; }
    if (url.protocol !== 'http:') { res.writeHead(400).end(); return; }
    const port = url.port ? Number(url.port) : 80;
    const v = await resolveForEgress(url.hostname, port, this._cfg, this._resolve);
    if (!v.ok) {
      log.info({ host: url.hostname, reason: v.reason }, 'Browser request refused');
      res.writeHead(403, { 'content-type': 'text/plain', 'x-zora-blocked': '1' }).end(`Blocked by Zora: ${v.reason}\n`);
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const upstream = http.request({
      host: v.address, port, method: req.method, path: `${url.pathname}${url.search}`, headers,
    }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  }

  /** Plain-HTTP websockets (`ws:`) arrive as an Upgrade on an absolute URI. */
  private async _upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => undefined);
    let url: URL;
    try { url = new URL(req.url ?? ''); } catch { return refuseSocket(socket, 'bad upgrade target'); }
    const port = url.port ? Number(url.port) : 80;
    const v = await resolveForEgress(url.hostname, port, this._cfg, this._resolve);
    if (!v.ok) return refuseSocket(socket, v.reason);
    const upstream = net.connect(port, v.address, () => {
      const lines = [`${req.method} ${url.pathname}${url.search} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i]!;
        if (/^proxy-/i.test(k)) continue;
        lines.push(`${k}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  }
}
