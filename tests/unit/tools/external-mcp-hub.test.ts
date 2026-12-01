/**
 * #279 — ExternalMcpHub: connection reuse, back-off, naming and result flattening.
 * The end-to-end enforcement tests (real stdio server, real chain) live in
 * tests/security/connector-tool-enforcement.test.ts.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  ExternalMcpHub,
  flattenToolResult,
  isValidServerName,
  type McpClientLike,
} from '../../../src/tools/external-mcp-hub.js';

function fakeClient(tools: string[], onCall?: (name: string) => unknown): McpClientLike {
  return {
    listTools: vi.fn(async () => ({ tools: tools.map(name => ({ name, inputSchema: { type: 'object' } })) })),
    callTool: vi.fn(async (p: { name: string }) => onCall?.(p.name) ?? { content: [{ type: 'text', text: `ran ${p.name}` }] }),
    close: vi.fn(async () => undefined),
  };
}

describe('ExternalMcpHub', () => {
  it('connects once and reuses the connection across tasks', async () => {
    const factory = vi.fn(async () => fakeClient(['list_events']));
    const hub = new ExternalMcpHub({ factory });
    const servers = { calendar: { command: 'x' } };
    const a = await hub.listTools(servers);
    const b = await hub.listTools(servers);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(a.map(t => t.qualifiedName)).toEqual(['mcp__calendar__list_events']);
    expect(b).toEqual(a);
  });

  it('concurrent first tasks share one connection attempt', async () => {
    const factory = vi.fn(async () => fakeClient(['t']));
    const hub = new ExternalMcpHub({ factory });
    const servers = { s: { command: 'x' } };
    await Promise.all([hub.listTools(servers), hub.listTools(servers), hub.listTools(servers)]);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('reconnects when the entry changes', async () => {
    const first = fakeClient(['a']);
    const factory = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(fakeClient(['b']));
    const hub = new ExternalMcpHub({ factory });
    await hub.listTools({ s: { command: 'one' } });
    const tools = await hub.listTools({ s: { command: 'two' } });
    expect(tools.map(t => t.name)).toEqual(['b']);
    expect(first.close).toHaveBeenCalled();
  });

  it('backs off a failing server instead of stalling every task', async () => {
    let now = 0;
    const factory = vi.fn(async () => { throw new Error('needs oauth'); });
    const hub = new ExternalMcpHub({ factory, now: () => now });
    const servers = { google: { command: 'x' } };
    expect(await hub.listTools(servers)).toEqual([]);
    expect(await hub.listTools(servers)).toEqual([]);
    expect(factory).toHaveBeenCalledTimes(1);
    now = 6 * 60_000;
    await hub.listTools(servers);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('one broken server does not hide the others', async () => {
    const factory = vi.fn(async (name: string) => {
      if (name === 'bad') throw new Error('boom');
      return fakeClient(['ok_tool']);
    });
    const hub = new ExternalMcpHub({ factory });
    const tools = await hub.listTools({ bad: { command: 'x' }, good: { command: 'y' } });
    expect(tools.map(t => t.qualifiedName)).toEqual(['mcp__good__ok_tool']);
  });

  it('refuses server names that would make mcp__<server>__<tool> ambiguous', async () => {
    const factory = vi.fn(async () => fakeClient(['t']));
    const hub = new ExternalMcpHub({ factory });
    expect(await hub.listTools({ 'a__b': { command: 'x' }, '': { command: 'x' }, 'sp ace': { command: 'x' } })).toEqual([]);
    expect(factory).not.toHaveBeenCalled();
    expect(isValidServerName('google')).toBe(true);
    expect(isValidServerName('zora-slack')).toBe(true);
    expect(isValidServerName('my_google')).toBe(true);
    expect(isValidServerName('a__b')).toBe(false);
    expect(isValidServerName('_lead')).toBe(false);
  });

  it('follows listTools pagination', async () => {
    const client = fakeClient([]);
    client.listTools = vi.fn()
      .mockResolvedValueOnce({ tools: [{ name: 'p1', inputSchema: {} }], nextCursor: 'c2' })
      .mockResolvedValueOnce({ tools: [{ name: 'p2', inputSchema: {} }] });
    const hub = new ExternalMcpHub({ factory: async () => client });
    const tools = await hub.listTools({ s: { command: 'x' } });
    expect(tools.map(t => t.name)).toEqual(['p1', 'p2']);
  });

  it('throws a tool-level error with the server\'s text', async () => {
    const hub = new ExternalMcpHub({ factory: async () => fakeClient(['t'], () => ({ isError: true, content: [{ type: 'text', text: 'rate limited' }] })) });
    const [tool] = await hub.listTools({ s: { command: 'x' } });
    await expect(hub.callTool(tool!, {})).rejects.toThrow('rate limited');
  });

  it('drops a connection whose transport failed, so the next task reconnects', async () => {
    const broken = fakeClient(['t'], () => { throw new Error('EPIPE'); });
    const factory = vi.fn().mockResolvedValueOnce(broken).mockResolvedValueOnce(fakeClient(['t']));
    const hub = new ExternalMcpHub({ factory });
    const [tool] = await hub.listTools({ s: { command: 'x' } });
    await expect(hub.callTool(tool!, {})).rejects.toThrow('EPIPE');
    await hub.listTools({ s: { command: 'x' } });
    expect(factory).toHaveBeenCalledTimes(2);
  });
});

describe('flattenToolResult', () => {
  it('joins text blocks and notes non-text ones', () => {
    // #338: an image that isn't one (here, bytes that decode to nothing) is
    // noted with the reason; real images are kept (tests/unit/images-338.test.ts).
    expect(flattenToolResult({ content: [{ type: 'text', text: 'a' }, { type: 'image', data: 'x' }, { type: 'text', text: 'b' }] }))
      .toEqual({ text: 'a\n[image: empty file]\nb', isError: false, images: [] });
  });

  it('falls back to structuredContent', () => {
    expect(flattenToolResult({ content: [], structuredContent: { n: 1 } }).text).toBe('{"n":1}');
  });

  it('truncates huge results', () => {
    const { text } = flattenToolResult({ content: [{ type: 'text', text: 'x'.repeat(150_000) }] });
    expect(text.length).toBeLessThan(101_000);
    expect(text).toMatch(/truncated 50000 characters/);
  });
});
