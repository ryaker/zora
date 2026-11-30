/**
 * Channel tool-access helpers (#280).
 *
 * Two dogfooding findings: every channel task failed its own preamble because
 * `check_permissions` (which the system prompt orders the agent to call first)
 * was outside low-trust allowlists, and denials said "not permitted" with no
 * next step. Read-only introspection is always available;
 * writes, exec and `request_permissions` (which opens an approval prompt for
 * the owner) stay governed by the capability set.
 */

import type { CapabilitySet } from '../types/channel.js';

/**
 * Introspection that only reads: the agent's own permission view. Memory reads
 * (#230) are NOT listed here: #286 adds them once, at the registry level
 * (MEMORY_READ_TOOLS in channel-identity-registry.ts), so there is one source
 * of truth for them.
 */
export const CHANNEL_ALWAYS_ALLOWED_TOOLS = [
  'check_permissions',
  // #329: lays out the reply Zora is already sending; it only exists on a task
  // whose channel can show cards. Pinned to Zora's own server.
  'mcp__zora-tools__show_card',
] as const;

/** Allowlist for a channel task. An empty set stays empty: that is how "denied" is expressed. */
export function withChannelBaseline(tools: readonly string[]): Set<string> {
  if (tools.length === 0) return new Set();
  return new Set([...tools, ...CHANNEL_ALWAYS_ALLOWED_TOOLS]);
}

/** Denial text that names the tool, the reason and the route forward. */
export function channelDenialMessage(
  toolName: string,
  capability: Pick<CapabilitySet, 'role' | 'allowedTools'>,
  kind: 'tool' | 'destructive',
): string {
  const role = capability.role ?? 'this channel';
  if (kind === 'destructive') {
    return `Destructive operation '${toolName}' is not permitted for ${role}: this channel's capability set has destructive operations disabled. `
      + `Tell the user what you need and why; the owner can grant it by changing the channel's capability set.`;
  }
  const reads = CHANNEL_ALWAYS_ALLOWED_TOOLS.join(', ');
  return `Tool '${toolName}' is not in the capability set for ${role}. Always available here: ${reads}. `
    + `Tell the user what you need and why; the owner can add the tool to this channel's capability set.`;
}

