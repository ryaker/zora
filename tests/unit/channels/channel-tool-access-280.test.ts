import { describe, it, expect } from 'vitest';
import {
  withChannelBaseline,
  channelDenialMessage,
  CHANNEL_ALWAYS_ALLOWED_TOOLS,
} from '../../../src/channels/channel-tool-access.js';
import { toolFilterMatches, DESTRUCTIVE_TOOL_NAMES } from '../../../src/security/tool-names.js';

describe('#280 channel baseline tools', () => {
  it('low-trust set can call check_permissions, including MCP-qualified names', () => {
    const allowed = withChannelBaseline(['Read']);
    for (const t of ['check_permissions']) {
      expect(toolFilterMatches(allowed, t)).toBe(true);
    }
    expect(toolFilterMatches(allowed, 'mcp__zora-tools__check_permissions')).toBe(true);
  });

  it('does not grant writes, exec or request_permissions', () => {
    const allowed = withChannelBaseline(['Read']);
    for (const t of ['Bash', 'Write', 'Edit', 'request_permissions', 'memory_save', 'memory_forget']) {
      expect(toolFilterMatches(allowed, t)).toBe(false);
    }
    expect(CHANNEL_ALWAYS_ALLOWED_TOOLS.some(t => toolFilterMatches(DESTRUCTIVE_TOOL_NAMES, t))).toBe(false);
  });

  it('an empty set stays empty (denied role is still denied)', () => {
    expect(withChannelBaseline([]).size).toBe(0);
  });

  it('denial messages name the tool, the role and a route forward', () => {
    const cap = { role: 'read_only', allowedTools: ['Read'] };
    const tool = channelDenialMessage('Bash', cap, 'tool');
    expect(tool).toContain("'Bash'");
    expect(tool).toContain('read_only');
    expect(tool).toContain('check_permissions');
    expect(tool).toMatch(/Tell the user/);
    const d = channelDenialMessage('Write', cap, 'destructive');
    expect(d).toContain("'Write'");
    expect(d).toMatch(/capability set/);
  });
});

describe('#280 buildChannelCanUseTool applies the baseline', () => {
  it('allows check_permissions and gives an actionable denial for Bash', async () => {
    const { buildChannelCanUseTool } = await import('../../../src/channels/channel-tool-gate.js');
    const cap = { channelId: 'c', role: 'read_only', allowedTools: ['Read'], destructiveOpsAllowed: false } as any;
    const gate = buildChannelCanUseTool(cap);
    expect((await gate('check_permissions', {}, {} as any)).behavior).toBe('allow');
    const denied: any = await gate('Bash', { command: 'rm -rf x' }, {} as any);
    expect(denied.behavior).toBe('deny');
    expect(denied.message).toMatch(/Tell the user/);
  });
});
