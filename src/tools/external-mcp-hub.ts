/**
 * ExternalMcpHub — an MCP *client* for providers that run their own tool loop.
 *
 * #279: `[mcp.servers.<name>]` in config.toml was parsed, documented and then
 * never handed to any provider. `toSdkMcpServers()` had no caller, so a Gmail,
 * Drive or Calendar server configured there was silently dead config on every
 * provider. The Claude SDK path now receives the servers natively (it is an MCP
 * client already); OllamaProvider — the default provider — has no MCP client,
 * so this hub is one.
 *
 * What it does:
 *   - connects each configured server once (stdio, streamable HTTP, or SSE),
 *     lazily, on the first task that needs it, and keeps the connection;
 *   - lists its tools and presents each as `mcp__<server>__<tool>`, which is
 *     exactly how the SDK path names them, so PreToolUse hooks, canUseTool, the
 *     irreversibility scorer's `acts_as` check and channel allowlists see the
 *     same string on both providers;
 *   - calls a tool and flattens its result to text for the model, keeping
 *     any images beside the text (#338) for a model that can see them.
 *
 * What it deliberately does not do: authorise anything. Every call it executes
 * has already passed `authorizeToolCall()` in the provider (the same chain the
 * SDK path uses). The hub is transport, not policy.
 *
 * A server that fails to connect is logged and left out of that task's tool
 * surface rather than failing the task, and is retried after a back-off, so a
 * Google server that is still waiting for its first OAuth sign-in does not take
 * Slack chat down with it.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { McpServerEntry } from '../types.js';
import { createLogger } from '../utils/logger.js';
import { imageFromBuffer, MAX_IMAGES_PER_MESSAGE, type ToolOutput } from '../utils/image-input.js';
import type { ImageInput } from '../types.js';

const log = createLogger('external-mcp-hub');

/** First start of a `uvx`/`npx` server can download a package; give it time. */
const CONNECT_TIMEOUT_MS = 60_000;
/** A failed server is not retried on every task — that would stall each one. */
const RETRY_AFTER_MS = 5 * 60_000;
/** Per-call ceiling. Long Drive downloads and transcriptions fit comfortably. */
const CALL_TIMEOUT_MS = 5 * 60_000;
/** A tool result larger than this is truncated before it reaches the model. */
const MAX_RESULT_CHARS = 100_000;

export interface ExternalMcpTool {
  /** `mcp__<server>__<tool>` — the name the model and the chain both see. */
  qualifiedName: string;
  server: string;
  /** The tool's own name on its server. */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The parts of an MCP client the hub uses; a seam for tests. */
export interface McpClientLike {
  listTools(params?: { cursor?: string }): Promise<{
    tools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>;
    nextCursor?: string;
  }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema?: undefined,
    options?: { signal?: AbortSignal; timeout?: number },
  ): Promise<unknown>;
  close(): Promise<void>;
}

export type McpClientFactory = (server: string, entry: McpServerEntry) => Promise<McpClientLike>;

interface Connection {
  key: string;
  client: McpClientLike;
  tools: ExternalMcpTool[];
}

interface Failure {
  key: string;
  at: number;
}

/**
 * Server names become the middle segment of `mcp__<server>__<tool>`. A `__` in
 * one would make `mcpServerOf()` (irreversibility scorer) and the SDK's own
 * parser disagree about where the server name ends, so such a server is refused.
 */
export function isValidServerName(name: string): boolean {
  return /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/.test(name) && !name.includes('__');
}

export function qualifyExternalToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`;
}

export class ExternalMcpHub {
  private readonly _connections = new Map<string, Connection>();
  private readonly _pending = new Map<string, Promise<Connection | null>>();
  private readonly _failures = new Map<string, Failure>();
  private readonly _factory: McpClientFactory;
  private readonly _now: () => number;

  constructor(opts: { factory?: McpClientFactory; now?: () => number } = {}) {
    this._factory = opts.factory ?? defaultClientFactory;
    this._now = opts.now ?? Date.now;
  }

  /**
   * The tools every reachable server in `servers` offers. Servers connect in
   * parallel; one that fails is skipped (and logged), never fatal.
   */
  async listTools(servers: Record<string, McpServerEntry> | undefined): Promise<ExternalMcpTool[]> {
    if (!servers) return [];
    const entries = Object.entries(servers).filter(([name]) => {
      if (isValidServerName(name)) return true;
      log.warn({ server: name }, 'Skipping MCP server: name must be letters, digits, "-" or single "_"');
      return false;
    });
    const connections = await Promise.all(entries.map(([name, entry]) => this._connect(name, entry)));
    return connections.flatMap((c) => c?.tools ?? []);
  }

  /** Call one tool and return its result as text for the model. Throws on tool error. */
  async callTool(tool: ExternalMcpTool, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutput> {
    const conn = this._connections.get(tool.server);
    if (!conn) throw new Error(`MCP server '${tool.server}' is not connected`);
    let result: unknown;
    try {
      result = await conn.client.callTool(
        { name: tool.name, arguments: args },
        undefined,
        { ...(signal ? { signal } : {}), timeout: CALL_TIMEOUT_MS },
      );
    } catch (err) {
      // A transport failure (server crashed, HTTP 5xx) drops the connection so
      // the next task reconnects instead of reusing a dead client.
      if (!isToolLevelError(err)) this._drop(tool.server);
      throw err;
    }
    const { text, isError, images } = flattenToolResult(result);
    if (isError) throw new Error(text || `Tool '${tool.name}' reported an error`);
    return images.length ? { text, images } : text;
  }

  /** Close every connection (daemon shutdown). */
  async closeAll(): Promise<void> {
    const conns = [...this._connections.values()];
    this._connections.clear();
    await Promise.allSettled(conns.map((c) => c.client.close()));
  }

  private _drop(server: string): void {
    const conn = this._connections.get(server);
    this._connections.delete(server);
    if (conn) void conn.client.close().catch(() => undefined);
  }

  private async _connect(server: string, entry: McpServerEntry): Promise<Connection | null> {
    // The key covers the whole entry, so editing config.toml and rebooting the
    // orchestrator with a changed command or URL reconnects rather than reusing.
    const key = JSON.stringify(entry);
    const existing = this._connections.get(server);
    if (existing && existing.key === key) return existing;
    if (existing) this._drop(server);

    const failure = this._failures.get(server);
    if (failure && failure.key === key && this._now() - failure.at < RETRY_AFTER_MS) return null;

    const inFlight = this._pending.get(server);
    if (inFlight) return inFlight;

    const attempt = (async (): Promise<Connection | null> => {
      try {
        const client = await withTimeout(this._factory(server, entry), CONNECT_TIMEOUT_MS, `connect to MCP server '${server}'`);
        const tools = await withTimeout(listAllTools(client, server), CONNECT_TIMEOUT_MS, `list tools on '${server}'`);
        const conn: Connection = { key, client, tools };
        this._connections.set(server, conn);
        this._failures.delete(server);
        log.info({ server, tools: tools.length }, 'Connected MCP server');
        return conn;
      } catch (err) {
        this._failures.set(server, { key, at: this._now() });
        log.warn({ server, err: err instanceof Error ? err.message : String(err) }, 'MCP server unavailable — its tools are left out for now');
        return null;
      } finally {
        this._pending.delete(server);
      }
    })();
    this._pending.set(server, attempt);
    return attempt;
  }
}

async function listAllTools(client: McpClientLike, server: string): Promise<ExternalMcpTool[]> {
  const tools: ExternalMcpTool[] = [];
  let cursor: string | undefined;
  // Bounded: a server that keeps handing back cursors cannot hang boot.
  for (let page = 0; page < 20; page++) {
    const res = await client.listTools(cursor ? { cursor } : undefined);
    for (const t of res.tools) {
      tools.push({
        qualifiedName: qualifyExternalToolName(server, t.name),
        server,
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
      });
    }
    cursor = res.nextCursor;
    if (!cursor) break;
  }
  return tools;
}

/** MCP tool results are content blocks; the model gets their text. */
export function flattenToolResult(result: unknown): { text: string; isError: boolean; images: ImageInput[] } {
  const r = (result ?? {}) as { content?: unknown; isError?: boolean; structuredContent?: unknown; toolResult?: unknown };
  const parts: string[] = [];
  const images: ImageInput[] = [];
  // #338: an image block (a screenshot, a photo from Drive) is kept for a
  // model that can see; the text keeps a marker so the order still reads.
  const keepImage = (base64: unknown, label: string): void => {
    if (typeof base64 !== 'string') { parts.push(`[${label} omitted]`); return; }
    if (images.length >= MAX_IMAGES_PER_MESSAGE) { parts.push(`[${label} omitted: only ${MAX_IMAGES_PER_MESSAGE} images per result]`); return; }
    const loaded = imageFromBuffer(Buffer.from(base64, 'base64'), label);
    if ('image' in loaded) {
      images.push(loaded.image);
      parts.push(`[image ${images.length} attached]`);
    } else {
      parts.push(`[${loaded.skipped}]`);
    }
  };
  if (Array.isArray(r.content)) {
    for (const block of r.content as Array<Record<string, unknown>>) {
      if (block['type'] === 'text' && typeof block['text'] === 'string') {
        parts.push(block['text']);
      } else if (block['type'] === 'image') {
        keepImage(block['data'], 'image');
      } else if (block['type'] === 'resource') {
        const res = block['resource'] as Record<string, unknown> | undefined;
        if (res && typeof res['text'] === 'string') parts.push(res['text']);
        else if (res && typeof res['blob'] === 'string' && typeof res['mimeType'] === 'string' && res['mimeType'].startsWith('image/')) keepImage(res['blob'], typeof res['uri'] === 'string' ? res['uri'] : 'image');
        else if (res && typeof res['uri'] === 'string') parts.push(`[resource ${res['uri']}]`);
      } else if (block['type'] === 'resource_link' && typeof block['uri'] === 'string') {
        parts.push(`[resource ${block['uri']}]`);
      } else if (typeof block['type'] === 'string') {
        // Audio and other kinds are not sent to the model; say they were there.
        parts.push(`[${block['type']} content omitted]`);
      }
    }
  }
  if (parts.length === 0 && r.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent));
  if (parts.length === 0 && r.toolResult !== undefined) parts.push(JSON.stringify(r.toolResult));
  let text = parts.join('\n');
  if (text.length > MAX_RESULT_CHARS) {
    text = `${text.slice(0, MAX_RESULT_CHARS)}\n…[truncated ${text.length - MAX_RESULT_CHARS} characters]`;
  }
  return { text, isError: r.isError === true, images };
}

function isToolLevelError(err: unknown): boolean {
  // McpError carries a JSON-RPC code: the server answered, so the link is fine.
  return typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'number';
}

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms trying to ${what}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Build a real client for one `[mcp.servers.<name>]` entry. */
export async function defaultClientFactory(server: string, entry: McpServerEntry): Promise<McpClientLike> {
  const transport = buildTransport(server, entry);
  const client = new Client({ name: 'zora', version: '0.12.0' });
  await client.connect(transport);
  return client as unknown as McpClientLike;
}

function buildTransport(server: string, entry: McpServerEntry): Transport {
  // Same transport inference as toSdkMcpServers(), so a config entry means the
  // same thing on both providers.
  if (entry.type === 'stdio' || (!entry.type && entry.command)) {
    if (!entry.command) throw new Error(`MCP server '${server}': stdio transport requires a command`);
    return new StdioClientTransport({
      command: entry.command,
      ...(entry.args ? { args: entry.args } : {}),
      // The SDK merges this over its safe default environment (PATH, HOME, …)
      // rather than passing Zora's whole environment, so a server only sees the
      // secrets its own entry names (`env:NAME` references resolved at load).
      ...(entry.env ? { env: entry.env } : {}),
      // Server logs go to Zora's stderr, not into the protocol stream.
      stderr: 'inherit',
    });
  }
  if (!entry.url) throw new Error(`MCP server '${server}': http/sse transport requires a url`);
  const url = new URL(entry.url);
  const requestInit = entry.headers ? { headers: entry.headers } : undefined;
  if (entry.type === 'sse') {
    return new SSEClientTransport(url, requestInit ? { requestInit } : undefined);
  }
  return new StreamableHTTPClientTransport(url, requestInit ? { requestInit } : undefined);
}

let _shared: ExternalMcpHub | undefined;

/**
 * The process-wide hub. Every OllamaProvider shares it unless given its own, so
 * two Ollama entries in config.toml do not start a connector twice. The daemon
 * closes it on shutdown.
 */
export function sharedExternalMcpHub(): ExternalMcpHub {
  _shared ??= new ExternalMcpHub();
  return _shared;
}
