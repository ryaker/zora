/**
 * Owner defaults (#318) — the tools a trusted owner gets in a channel without
 * listing them in `channel-policy.toml`.
 *
 * Every capability merged on 2026-11-28 (recall_context, the Google connector,
 * the browser, request_permissions, memory_save, read-only shell) then failed
 * live from Slack, because the owner's role in the local channel-policy file
 * didn't name the new tool and had to be hand-edited each time. A tool on this
 * list is safe to hand the owner because the rest of the chain already decides
 * what asks: the IrreversibilityScorer sends risky browser clicks, connector
 * sends and deletes to the approval queue; the never list still denies; and
 * PolicyEngine's denied paths still apply to reads. So this list widens which
 * tools are *reachable*, not what they may do unasked.
 *
 * Matching is by the tool's full name only, never by base name: a connector
 * that happens to expose `browser_open` or `read` does not inherit the
 * default meant for Zora's own tool or the SDK built-in.
 */

import { qualifyZoraToolName } from '../tools/zora-mcp-server.js';
import type { CapabilitySet } from '../types/channel.js';

/** Roles that get owner defaults when the capability set doesn't say. */
export const OWNER_DEFAULT_ROLES: readonly string[] = ['trusted_admin', 'trusted_user'];

/** SDK / local built-ins that only read. Bash reads are handled by #284. */
const BUILTIN_READS = ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'];

/** Zora's own tools, pinned to the zora-tools server. */
const ZORA_TOOLS = [
  // Introspection and asking for more (request_permissions opens an approval prompt).
  'check_permissions', 'request_permissions',
  // Memory: reads, and saving (screened by the memory validation pipeline). Not memory_forget.
  'memory_search', 'recall_context', 'graph_recall', 'memory_save',
  // The browser: risky clicks and typing are classified per element and ask (#298).
  'browser_open', 'browser_read', 'browser_click', 'browser_type', 'browser_select',
  'browser_scroll', 'browser_back', 'browser_screenshot', 'browser_close',
  // Local speech-to-text, inside [filesystem] allowed_paths.
  'transcribe_audio',
];

export const OWNER_DEFAULT_TOOLS: readonly string[] = [
  ...BUILTIN_READS,
  ...ZORA_TOOLS.map(qualifyZoraToolName),
];

const DEFAULT_SET = new Set(OWNER_DEFAULT_TOOLS.map(t => t.toLowerCase()));

/** Does this capability set get owner defaults? An empty set stays denied. */
export function ownerDefaultsApply(capability: Pick<CapabilitySet, 'role' | 'allowedTools' | 'ownerDefaults'>): boolean {
  if (capability.allowedTools.length === 0) return false;
  return capability.ownerDefaults ?? OWNER_DEFAULT_ROLES.includes(capability.role);
}

/**
 * Is `toolName` an owner default? `connectorServers` are the `[mcp.servers]`
 * names from config.toml: a connector the owner configured is one they meant
 * Zora to use, and its sends and deletes ask (#265, #279).
 */
export function isOwnerDefaultTool(toolName: string, connectorServers: readonly string[] = []): boolean {
  const full = toolName.trim().toLowerCase();
  if (DEFAULT_SET.has(full)) return true;
  for (const server of connectorServers) {
    const prefix = `mcp__${server.trim().toLowerCase()}__`;
    if (prefix !== 'mcp____' && full.startsWith(prefix) && full.length > prefix.length) return true;
  }
  return false;
}
