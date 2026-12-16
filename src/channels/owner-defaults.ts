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
import { isConnectorRead, normalizeToolName } from '../security/tool-names.js';
import { classifyByEffect, actionFromOperationArgument } from '../hooks/built-in/irreversibility-scorer.js';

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
  // #353: Zora's own scheduled jobs. Offered only on the owner's own tasks
  // (Orchestrator._routineToolsFor), report-only, and they post back only to
  // the conversation they were made in.
  'create_routine', 'list_routines', 'stop_routine',
  // #353: GET-only GitHub reads with the owner's own login. Only built for
  // the owner's tasks (Orchestrator._githubToolFor), so trusted_user never has it.
  'github_api',
  // TypeSafe (Jev) judgments; built only for the owner's tasks (Orchestrator._typesafeToolFor).
  'typesafe_judge',
  'classify_mail',
];

export const OWNER_DEFAULT_TOOLS: readonly string[] = [
  ...BUILTIN_READS,
  ...ZORA_TOOLS.map(qualifyZoraToolName),
];

const DEFAULT_SET = new Set(OWNER_DEFAULT_TOOLS.map(t => t.toLowerCase()));

/** Roles that get configured connectors by default: the owner only. */
export const CONNECTOR_DEFAULT_ROLES: readonly string[] = ['trusted_admin'];

export interface OwnerDefaultScope {
  /** Zora's own and the built-in tools above. */
  tools: boolean;
  /** Configured `[mcp.servers]` connectors (reads, and calls that ask). */
  connectors: boolean;
}

/**
 * Which owner defaults does this capability set get? An empty set stays
 * denied. #319 review: connectors default to `trusted_admin` only. Connector
 * reads ask nobody, so a `trusted_user` (anyone else the owner lists) reaching
 * them unlisted could read the owner's mail and Drive. `owner_defaults = true`
 * opts any role into both; `false` opts out of both.
 */
export function ownerDefaultScope(capability: Pick<CapabilitySet, 'role' | 'allowedTools' | 'ownerDefaults'>): OwnerDefaultScope {
  if (capability.allowedTools.length === 0) return { tools: false, connectors: false };
  if (typeof capability.ownerDefaults === 'boolean') {
    return { tools: capability.ownerDefaults, connectors: capability.ownerDefaults };
  }
  return {
    tools: OWNER_DEFAULT_ROLES.includes(capability.role),
    connectors: CONNECTOR_DEFAULT_ROLES.includes(capability.role),
  };
}

/** Zora's own and the built-in defaults: exact full name only. */
export function isOwnerDefaultTool(toolName: string): boolean {
  return DEFAULT_SET.has(toolName.trim().toLowerCase());
}

/**
 * Is this connector call an owner default? `connectorServers` are the
 * `[mcp.servers]` names from config.toml.
 *
 * #319 review: a connector tool is a default only when it reads, or when the
 * IrreversibilityScorer will make this call ask (send, share, invite, delete,
 * by the tool's name or, for `create_event` with attendees and other
 * multi-purpose tools, by its arguments). A write it can't classify
 * (`create_drive_file`, label changes, drafts) scores the 50-point default
 * and would run unasked past `destructive_ops = false`, so it is not a
 * default: it still has to be listed in channel-policy.toml, as before.
 * Credential and money effects count as "asks" here because the never list
 * refuses them outright.
 */
export function isOwnerDefaultConnectorCall(
  toolName: string,
  input: Record<string, unknown> | undefined,
  connectorServers: readonly string[],
): boolean {
  const full = toolName.trim().toLowerCase();
  const onConnector = connectorServers.some((server) => {
    const prefix = `mcp__${server.trim().toLowerCase()}__`;
    return prefix !== 'mcp____' && full.startsWith(prefix) && full.length > prefix.length;
  });
  if (!onConnector) return false;
  if (isConnectorRead(toolName)) return true;
  if (classifyByEffect(normalizeToolName(toolName)) !== null) return true;
  return actionFromOperationArgument(toolName, input) !== undefined;
}
