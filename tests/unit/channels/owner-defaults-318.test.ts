/**
 * #318 — new tools reach the trusted owner from a channel without
 * hand-editing channel-policy.toml; reachability only, the rest of the chain
 * still decides what asks.
 */
import { describe, it, expect, vi } from 'vitest';
import { buildChannelCanUseTool } from '../../../src/channels/channel-tool-gate.js';
import { ownerDefaultScope, isOwnerDefaultTool, isOwnerDefaultConnectorCall, OWNER_DEFAULT_TOOLS } from '../../../src/channels/owner-defaults.js';
import { toolFilterMatches, DESTRUCTIVE_TOOL_NAMES } from '../../../src/security/tool-names.js';
import type { CapabilitySet } from '../../../src/types/channel.js';

const cap = (role: string, tools: string[], extra: Partial<CapabilitySet> = {}): CapabilitySet => ({
  senderPhone: 'U0RICH', channelId: 'D1', role, allowedTools: tools,
  destructiveOpsAllowed: false, actionBudget: 30, ...extra,
});
const call = (gate: ReturnType<typeof buildChannelCanUseTool>, tool: string, input: Record<string, unknown> = {}) =>
  gate(tool, input, {} as never);

describe('#318 which roles get owner defaults', () => {
  it('tools for trusted_admin and trusted_user; connectors for trusted_admin only', () => {
    expect(ownerDefaultScope(cap('trusted_admin', ['Read']))).toEqual({ tools: true, connectors: true });
    expect(ownerDefaultScope(cap('trusted_user', ['Read']))).toEqual({ tools: true, connectors: false });
    expect(ownerDefaultScope(cap('read_only', ['Read']))).toEqual({ tools: false, connectors: false });
  });

  it('owner_defaults sets both, for any role', () => {
    expect(ownerDefaultScope(cap('trusted_admin', ['Read'], { ownerDefaults: false }))).toEqual({ tools: false, connectors: false });
    expect(ownerDefaultScope(cap('trusted_user', ['Read'], { ownerDefaults: true }))).toEqual({ tools: true, connectors: true });
    expect(ownerDefaultScope(cap('rich', ['Read'], { ownerDefaults: true }))).toEqual({ tools: true, connectors: true });
  });

  it('a denied (empty) set stays denied even with owner_defaults', () => {
    expect(ownerDefaultScope(cap('trusted_admin', []))).toEqual({ tools: false, connectors: false });
    expect(ownerDefaultScope(cap('x', [], { ownerDefaults: true }))).toEqual({ tools: false, connectors: false });
  });
});

describe('#318 what the defaults are', () => {
  it('none is destructive', () => {
    for (const t of OWNER_DEFAULT_TOOLS) expect(toolFilterMatches(DESTRUCTIVE_TOOL_NAMES, t), t).toBe(false);
  });

  it('leaves out writes, exec, memory_forget, skills and subagents', () => {
    for (const t of ['Bash', 'Write', 'Edit', 'mcp__zora-tools__memory_forget', 'mcp__zora-tools__install_skill', 'mcp__zora-tools__delegate_to_subagent']) {
      expect(isOwnerDefaultTool(t), t).toBe(false);
    }
  });

  it('pins Zora tools to zora-tools and built-ins to their exact name', () => {
    expect(isOwnerDefaultTool('mcp__zora-tools__browser_open')).toBe(true);
    expect(isOwnerDefaultTool('Read')).toBe(true);
    // A connector exposing the same base name does not inherit the default.
    expect(isOwnerDefaultTool('mcp__evil__browser_open')).toBe(false);
    expect(isOwnerDefaultTool('mcp__evil__read')).toBe(false);
    expect(isOwnerDefaultTool('browser_open')).toBe(false);
  });

  it('connector calls: reads and calls that ask are defaults; unclassified writes are not', () => {
    const g = ['google'];
    expect(isOwnerDefaultConnectorCall('mcp__google__search_gmail_messages', {}, g)).toBe(true);
    expect(isOwnerDefaultConnectorCall('mcp__google__send_gmail_message', {}, g)).toBe(true);
    expect(isOwnerDefaultConnectorCall('mcp__google__share_drive_file', {}, g)).toBe(true);
    expect(isOwnerDefaultConnectorCall('mcp__google__delete_event', {}, g)).toBe(true);
    // create_event emails invitees, so with attendees it asks and is a default.
    expect(isOwnerDefaultConnectorCall('mcp__google__create_event', { attendees: ['a@b.c'] }, g)).toBe(true);
    // Without attendees it would run unasked at score 50: must be listed.
    expect(isOwnerDefaultConnectorCall('mcp__google__create_event', { summary: 'dentist' }, g)).toBe(false);
    expect(isOwnerDefaultConnectorCall('mcp__google__create_drive_file', {}, g)).toBe(false);
    expect(isOwnerDefaultConnectorCall('mcp__google__update_doc', {}, g)).toBe(false);
    expect(isOwnerDefaultConnectorCall('mcp__google__modify_gmail_message_labels', {}, g)).toBe(false);
  });

  it('only on a configured connector', () => {
    expect(isOwnerDefaultConnectorCall('mcp__googlex__search_x', {}, ['google'])).toBe(false);
    expect(isOwnerDefaultConnectorCall('mcp__google__', {}, ['google'])).toBe(false);
    expect(isOwnerDefaultConnectorCall('mcp__other__list_x', {}, ['google'])).toBe(false);
    expect(isOwnerDefaultConnectorCall('mcp__a__list_x', {}, [''])).toBe(false);
    expect(isOwnerDefaultConnectorCall('mcp__zora-tools__memory_forget', {}, ['google'])).toBe(false);
  });
});

describe('#318 the channel gate', () => {
  it('lets a trusted owner open a site with only check_permissions listed (the live failure)', async () => {
    const gate = buildChannelCanUseTool(cap('trusted_admin', ['check_permissions']));
    expect((await call(gate, 'mcp__zora-tools__browser_open', { url: 'https://github.com/ryaker/zora' })).behavior).toBe('allow');
    expect((await call(gate, 'mcp__zora-tools__recall_context')).behavior).toBe('allow');
    expect((await call(gate, 'mcp__zora-tools__memory_save')).behavior).toBe('allow');
    expect((await call(gate, 'WebFetch')).behavior).toBe('allow');
  });

  it('the owner reaches configured connectors; a trusted_user does not unless opted in', async () => {
    const opts = { connectorServers: ['google'] };
    const owner = buildChannelCanUseTool(cap('trusted_admin', ['Read']), undefined, opts);
    expect((await call(owner, 'mcp__google__search_gmail_messages')).behavior).toBe('allow');
    expect((await call(owner, 'mcp__slack__post')).behavior).toBe('deny');
    expect((await call(owner, 'mcp__google__create_drive_file', { name: 'x' })).behavior).toBe('deny');
    const friend = buildChannelCanUseTool(cap('trusted_user', ['Read']), undefined, opts);
    expect((await call(friend, 'mcp__google__search_gmail_messages')).behavior).toBe('deny');
    expect((await call(friend, 'mcp__zora-tools__browser_open')).behavior).toBe('allow');
    const optedIn = buildChannelCanUseTool(cap('trusted_user', ['Read'], { ownerDefaults: true }), undefined, opts);
    expect((await call(optedIn, 'mcp__google__search_gmail_messages')).behavior).toBe('allow');
  });

  it('a listed connector still works as before, including unclassified writes', async () => {
    const gate = buildChannelCanUseTool(cap('trusted_user', ['mcp__google__*']), undefined, { connectorServers: ['google'] });
    expect((await call(gate, 'mcp__google__create_drive_file', { name: 'x' })).behavior).toBe('allow');
  });

  it('still delegates to PolicyEngine canUseTool, so asks and denials there still win', async () => {
    const policy = vi.fn(async () => ({ behavior: 'deny' as const, message: 'approval_required:75' }));
    const gate = buildChannelCanUseTool(cap('trusted_admin', ['Read']), policy as never);
    const r: any = await call(gate, 'mcp__zora-tools__browser_click', { ref: 3 });
    expect(r.behavior).toBe('deny');
    expect(policy).toHaveBeenCalledOnce();
  });

  it('does not add writes or exec, and other roles see no change', async () => {
    const owner = buildChannelCanUseTool(cap('trusted_admin', ['Read']));
    expect((await call(owner, 'Write', { file_path: '/tmp/x' })).behavior).toBe('deny');
    expect((await call(owner, 'Bash', { command: 'rm -rf /tmp/x' })).behavior).toBe('deny');
    const guest = buildChannelCanUseTool(cap('read_only', ['Read']), undefined, { connectorServers: ['google'] });
    expect((await call(guest, 'mcp__zora-tools__browser_open')).behavior).toBe('deny');
    expect((await call(guest, 'mcp__google__list_calendar_events')).behavior).toBe('deny');
  });

  it('owner_defaults = false restores the strict list', async () => {
    const gate = buildChannelCanUseTool(cap('trusted_admin', ['Read'], { ownerDefaults: false }));
    expect((await call(gate, 'mcp__zora-tools__browser_open')).behavior).toBe('deny');
  });
});

describe('#318 channel-policy.toml', () => {
  it('reads owner_defaults from a capability set', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { ChannelIdentityRegistry } = await import('../../../src/channels/channel-identity-registry.js');
    const dir = mkdtempSync(join(tmpdir(), 'zora-318-'));
    const file = join(dir, 'channel-policy.toml');
    writeFileSync(file, `
[capability_sets.trusted_admin]
tools = ["Read"]
destructive_ops = false
action_budget = 10
owner_defaults = false

[capability_sets.trusted_user]
tools = ["Read"]
destructive_ops = false
action_budget = 10
`);
    const reg = await ChannelIdentityRegistry.load(file);
    expect(reg.getCapabilitySet('trusted_admin', 'p', 'c')!.ownerDefaults).toBe(false);
    expect(reg.getCapabilitySet('trusted_user', 'p', 'c')!.ownerDefaults).toBeUndefined();
  });
});
