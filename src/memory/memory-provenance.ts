/**
 * Memory provenance — who a memory's "user_instruction" label can come from.
 *
 * Recall ranks a memory by how it was learned (`SalienceScorer.trustScore`):
 * `user_instruction` counts most, then `agent_analysis`, then `tool_output`.
 * Until #325 that label was the model's own claim. `memory_save` took
 * `source_type` straight from its input, and post-task extraction took it from
 * an LLM reading the conversation. So a task started by a teammate agent, or
 * by a sender who is not Richard, could save a memory labelled as Richard's
 * instruction, and every later session would trust it most. That is the
 * multiagent failure Lesse describes: an injected instruction lands in memory
 * and a future agent trusts it.
 *
 * The fix is to decide the ceiling from where the task came from, which the
 * orchestrator knows and the model cannot change, and only ever lower the
 * model's label. This module holds that rule so both write paths (the
 * `memory_save` tool, via the per-job canUseTool, and post-task extraction)
 * apply the same one.
 */

import type { CapabilitySet } from '../types/channel.js';
import type { SourceType } from './memory-types.js';
import { toolNameEquals } from '../security/tool-names.js';

/** Where a task came from, as far as memory trust is concerned. */
export interface TaskOrigin {
  /**
   * May memories from this task be labelled `user_instruction`? True only when
   * the request is Richard's own: the CLI, the dashboard, his routines, or a
   * channel message from a trusted_admin sender who is a person.
   */
  ownerInstructed: boolean;
  /** Short description for logs, e.g. "cli" or "channel:trusted_user". */
  label: string;
}

/** The role that marks the owner in channel-policy.toml. */
export const OWNER_CHANNEL_ROLE = 'trusted_admin';

/** Team mailbox identities are `team:<agent>` (mailbox-channel-adapter.ts). */
const TEAM_SENDER_PREFIX = 'team:';

/**
 * #325: derive a task's origin from its channel context.
 *
 * No channel context means the owner submitted it directly (CLI `ask`,
 * dashboard, or a routine he configured). A teammate agent is never the owner,
 * whatever role its `team:<agent>` entry was given.
 */
export function originFromChannel(capability?: CapabilitySet): TaskOrigin {
  if (!capability) return { ownerInstructed: true, label: 'direct' };
  if (capability.senderPhone.startsWith(TEAM_SENDER_PREFIX)) {
    return { ownerInstructed: false, label: `team:${capability.role}` };
  }
  return {
    ownerInstructed: capability.role === OWNER_CHANNEL_ROLE,
    label: `channel:${capability.role}`,
  };
}

/** Used when a task's origin was not recorded: fail closed. */
export const UNKNOWN_ORIGIN: TaskOrigin = { ownerInstructed: false, label: 'unknown' };

/**
 * Subagent and workflow children. Their tools are built once at boot and
 * cannot see which task called them, so a child cannot inherit "the owner
 * asked" from a parent that might have been a teammate's task. Not the owner.
 */
export const DELEGATED_ORIGIN: TaskOrigin = { ownerInstructed: false, label: 'delegated' };

const VALID: readonly SourceType[] = ['user_instruction', 'agent_analysis', 'tool_output'];

/**
 * #325: the label a memory may carry, given what was asked for and where the
 * task came from. Only lowers: `user_instruction` from a task that is not the
 * owner's becomes `agent_analysis`. Anything unrecognised becomes
 * `agent_analysis`, the tool's documented default.
 */
export function capSourceType(requested: unknown, origin: TaskOrigin): SourceType {
  const asked = VALID.includes(requested as SourceType) ? (requested as SourceType) : 'agent_analysis';
  if (asked === 'user_instruction' && !origin.ownerInstructed) return 'agent_analysis';
  return asked;
}

/**
 * #325: rewrite a `memory_save` call's arguments so its `source_type` respects
 * the task's origin. Returns the input unchanged for any other tool.
 *
 * Applied in the per-job canUseTool, whose `updatedInput` is what the tool runs
 * with on both the Claude SDK path and Ollama's `authorizeToolCall` path.
 */
export function applyMemoryProvenance(
  tool: string,
  input: Record<string, unknown>,
  origin: TaskOrigin,
): Record<string, unknown> {
  if (!toolNameEquals(tool, 'memory_save')) return input;
  const capped = capSourceType(input['source_type'], origin);
  if (input['source_type'] === capped) return input;
  return { ...input, source_type: capped };
}
