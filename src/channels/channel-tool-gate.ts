/**
 * Channel tool gate — the canUseTool wrapper for channel-originated tasks
 * (INVARIANT-1, INVARIANT-2). Moved out of Orchestrator.submitTask by #284 so
 * it can be tested on its own; the allowlist and destructive-op checks are
 * unchanged.
 */
import type { TaskContext } from '../types.js';
import type { CapabilitySet } from '../types/channel.js';
import { toolFilterMatches, DESTRUCTIVE_TOOL_NAMES, SHELL_TOOL_ALIASES } from '../security/tool-names.js';
import { isChannelReadCommand } from '../security/shell-validator.js';
import { withChannelBaseline, channelDenialMessage } from './channel-tool-access.js';
import { channelReadCommandsAllowed } from './channel-manager.js';
import { ownerDefaultScope, isOwnerDefaultTool, isOwnerDefaultConnectorCall } from './owner-defaults.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('channel-tool-gate');

type CanUseTool = NonNullable<TaskContext['canUseTool']>;

export interface ChannelGateOptions {
  /** #318: `[mcp.servers]` names from config.toml, for owner defaults. */
  connectorServers?: readonly string[];
}

export function buildChannelCanUseTool(
  capability: CapabilitySet,
  existingCanUseTool?: CanUseTool,
  options: ChannelGateOptions = {},
): CanUseTool {
  const allowedTools = withChannelBaseline(capability.allowedTools);
  const readCommands = channelReadCommandsAllowed(capability);
  const ownerDefaults = ownerDefaultScope(capability);
  const connectors = options.connectorServers ?? [];
  return async (toolName, input, opts) => {
    // #284: a read-only command (ls, cat, grep, find, …) from a
    // trusted sender skips the channel allowlist and the destructive-op
    // gate: reading is free. It still goes through PolicyEngine below
    // (allowed commands, denied paths), and the PreToolUse hooks have
    // already run on it.
    if (
      readCommands
      && toolFilterMatches(SHELL_TOOL_ALIASES, toolName)
      && typeof input['command'] === 'string'
      && isChannelReadCommand(input['command'])
    ) {
      return existingCanUseTool ? existingCanUseTool(toolName, input, opts) : { behavior: 'allow' };
    }
    // SEC-24: this was a hand-rolled four-way match — a fifth private
    // convention for comparing tool names, written here because the shared
    // one did not exist yet. It happened to be right; the identical
    // improvisations in RateLimitHook and IrreversibilityScorerHook were
    // not. One normaliser, used everywhere, is the whole point.
    // #318: the owner's role also gets the shipped safe-by-default tools, so
    // a new tool works from Slack without hand-editing channel-policy.toml.
    // Only reachability widens: the destructive-op gate below, PolicyEngine,
    // the approval queue and the never list all still apply.
    const ownerDefault = (ownerDefaults.tools && isOwnerDefaultTool(toolName))
      || (ownerDefaults.connectors && isOwnerDefaultConnectorCall(toolName, input, connectors));
    if (!toolFilterMatches(allowedTools, toolName) && !ownerDefault) {
      log.warn(
        { tool: toolName, channelId: capability.channelId, role: capability.role },
        'Tool blocked by channel capability set'
      );
      return { behavior: 'deny', message: channelDenialMessage(toolName, capability, 'tool') };
    }
    // Apply additional destructive ops check
    if (!capability.destructiveOpsAllowed) {
      // SEC-24: the inline set spelled `Bash`/`bash` and `Write`/`write_file`
      // twice each to work around the missing normaliser — and still let
      // `MultiEdit` and `NotebookEdit` through, so an untrusted channel could
      // modify files with them. The shared list covers every alias once.
      if (toolFilterMatches(DESTRUCTIVE_TOOL_NAMES, toolName)) {
        log.warn({ tool: toolName }, 'Destructive op blocked — capability.destructiveOpsAllowed=false');
        return { behavior: 'deny', message: channelDenialMessage(toolName, capability, 'destructive') };
      }
    }
    // Delegate to existing policy canUseTool if present
    if (existingCanUseTool) {
      return existingCanUseTool(toolName, input, opts);
    }
    return { behavior: 'allow' };
  };
}
