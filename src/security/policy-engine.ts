/**
 * PolicyEngine — Enforcement of the Zora security policy.
 *
 * Spec §5.3 "Capability Policy Engine":
 *   - Path resolution (resolving ~, canonicalization)
 *   - Symlink handling (follow_symlinks check)
 *   - Command allowlist validation
 *   - Chained command splitting
 *
 * Security Hardening (Feb 2026):
 *   - Action Budgeting (LLM06/LLM10): per-session limits on tool invocations
 *   - Dry Run Mode (ASI02): preview write operations without executing
 *   - Intent Capsule integration (ASI01): goal drift detection hooks
 *
 * Shell parsing (tokenization, command splitting, base command extraction)
 * is delegated to ./shell-validator.ts.
 *
 * Policy serialization (summary, TOML persistence) is delegated to
 * ./policy-serializer.ts.
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import type { ZoraPolicy, FilesystemPolicy } from '../types.js';
import { DRIFT_MISMATCH_MAX, type DriftScorer } from './drift-scorer.js';
import { DEFAULT_DRIFT_BLOCKING_MODE } from '../config/defaults.js';
import type { BudgetStatus, DryRunResult } from './security-types.js';
import type { IntentCapsuleManager } from './intent-capsule.js';
import type { AuditLogger } from './audit-logger.js';
import type { ApprovalQueue } from '../core/approval-queue.js';
import { buildReversal, realReversalEnv, ownCommit, gitOut } from './reversal.js';
import { findCoveringGrant, parseGitPush, type ActionGrant } from './action-grants.js';
import {
  shellTokenize,
  splitChainedCommands,
  extractBaseCommand,
  isReadOnlyCommand,
} from './shell-validator.js';
import {
  getPolicySummary as _getPolicySummary,
  writePolicyFile,
} from './policy-serializer.js';
import { createLogger } from '../utils/logger.js';
import { normalizeToolName, toolFilterMatches, isDriftSafeRead, isDriftSafeMemoryWrite, isDriftSafeOwnRoutineCall, isDriftSafeOptedInTriageCall } from './tool-names.js';
import { isDriftSafeBrowserCall, isDriftExemptBrowserOpen, zoraBrowserToolName } from '../tools/browser/classify.js';

function reversalKey(tool: string, input: Record<string, unknown>): string {
  return `${normalizeToolName(tool)}|${JSON.stringify(input)}`;
}

const log = createLogger('policy-engine');

export interface ValidationResult {
  allowed: boolean;
  reason?: string;
  resolvedPath?: string;
}

export interface AccessCheckResult {
  paths: Record<string, { allowed: boolean; reason?: string }>;
  commands: Record<string, { allowed: boolean; reason?: string }>;
  suggestion?: string;
}

/**
 * Callback for flagged actions. Return true to allow, false to deny.
 * Used when always_flag is configured in policy.
 */
export type FlagCallback = (action: string, detail: string) => Promise<boolean>;

/**
 * Request to expand the policy at runtime.
 */
export interface PolicyExpansionRequest {
  paths?: string[];
  commands?: string[];
}

/**
 * Root-aware containment (#216): a root that already ends in a separator (the
 * filesystem root '/' or 'C:\\') must match its descendants, not only itself.
 */
export function isWithinRoot(p: string, root: string): boolean {
  if (p === root) return true;
  return p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

export class PolicyEngine {
  private _policy: ZoraPolicy;
  private readonly _homeDir: string;
  private _flagCallback?: FlagCallback;
  private _approvalGated?: (tool: string, input: Record<string, unknown>) => boolean;
  private _policyFilePath?: string;

  // ─── Budget Tracking (LLM06/LLM10) ──────────────────────────────
  private _actionCounts: Map<string, number> = new Map();
  private _totalActions = 0;
  private _tokensUsed = 0;
  private _sessionId: string | null = null;

  // ─── Dry Run (ASI02) ────────────────────────────────────────────
  private _dryRunLog: DryRunResult[] = [];

  /**
   * SEC-24: normalised tool names (see `src/security/tool-names.ts`). These sets
   * are only ever probed with `normalizeToolName()` output, so a PascalCase
   * entry here would be dead.
   */
  private static readonly WRITE_TOOLS = new Set([
    'write', 'edit', 'multiedit', 'notebookedit', 'bash',
    'write_file', 'edit_file', 'create_file',
  ]);

  /** Tools whose argument names a single file the policy must validate. */
  private static readonly FILE_PATH_TOOLS = new Set([
    'read', 'write', 'edit', 'multiedit', 'notebookedit',
    'read_file', 'write_file', 'edit_file', 'create_file',
  ]);

  // ─── Intent Capsule (ASI01) ─────────────────────────────────────
  private _intentCapsuleManager?: IntentCapsuleManager;
  private _driftScorer?: DriftScorer;
  private _auditLogger?: AuditLogger;
  /** #310: reversals recorded before a call ran, waiting for its outcome. */
  private readonly _pendingReversals = new Map<string, { reversalId: string; jobId: string; kind: string; repo?: string; baseHead?: string }>();
  /** #325: see setHaltCheck(). */
  private _haltCheck?: () => string | null;

  // ─── ApprovalQueue fallback (SEC-FIX-2) ─────────────────────────
  private _approvalQueue?: ApprovalQueue;

  // ─── Drift Blocking Mode (ASI02) ────────────────────────────────
  private _driftBlockingMode: 'advisory' | 'strict' | 'paranoid';
  /** #394: an explicit policy.toml value always wins over the judge-dependent default. */
  private readonly _driftModeExplicit: boolean;

  constructor(policy: ZoraPolicy, flagCallback?: FlagCallback) {
    this._policy = policy;
    this._homeDir = os.homedir();
    this._flagCallback = flagCallback;
    this._driftModeExplicit = policy.drift_blocking_mode !== undefined;
    this._driftBlockingMode = policy.drift_blocking_mode ?? DEFAULT_DRIFT_BLOCKING_MODE;
  }

  /**
   * Sets the path to the policy.toml file for runtime persistence.
   */
  setPolicyFilePath(filePath: string): void {
    this._policyFilePath = filePath;
  }

  /**
   * Sets the flag callback for always_flag enforcement.
   */
  setFlagCallback(callback: FlagCallback): void {
    this._flagCallback = callback;
  }

  /**
   * Sets an optional AuditLogger for dry-run and budget event logging.
   */
  setAuditLogger(logger: AuditLogger): void {
    this._auditLogger = logger;
  }

  /**
   * #298: lets strict drift mode see that a human just approved this call
   * (IrreversibilityScorerHook.takeApproval, which consumes a record the
   * approval gate wrote). Unset = never.
   */
  setApprovalGatedCheck(check: (tool: string, input: Record<string, unknown>) => boolean): void {
    this._approvalGated = check;
  }

  /**
   * Sets an optional IntentCapsuleManager for goal drift detection.
   */
  /** #385: optional relevance scorer; may only clear keyword-only drift. See drift-scorer.ts. */
  setDriftScorer(scorer: DriftScorer | undefined): void {
    this._driftScorer = scorer;
    // #394: enforcement is the default only when a judge can tell meaning from
    // wording; keyword-only strict is what blocked Gmail triage. An explicit
    // drift_blocking_mode in policy.toml is never overridden.
    if (!this._driftModeExplicit) this._driftBlockingMode = scorer ? 'strict' : DEFAULT_DRIFT_BLOCKING_MODE;
  }

  get driftBlockingMode(): 'advisory' | 'strict' | 'paranoid' {
    return this._driftBlockingMode;
  }

  /**
   * #394: ask the judge about a keyword-only flag. One retry on failure; a
   * second failure is "unavailable" and the keyword verdict stands. Audited.
   */
  private async _judgeDrift(toolName: string, driftAction: string, goal: string, input: Record<string, unknown>): Promise<{ cleared: boolean; unavailable: boolean }> {
    const scorer = this._driftScorer;
    if (!scorer) return { cleared: false, unavailable: false };
    let scored = await scorer(goal, toolName, input);
    if (!scored) scored = await scorer(goal, toolName, input);
    const result = scored
      ? { cleared: scored.score > DRIFT_MISMATCH_MAX, unavailable: false }
      : { cleared: false, unavailable: true };
    log.info({ sessionId: this._sessionId, driftAction, tool: toolName, score: scored?.score, ...result }, 'Goal drift judged');
    if (this._auditLogger) {
      try {
        await this._auditLogger.log({
          jobId: this._sessionId ?? 'unknown',
          eventType: 'goal_drift',
          timestamp: new Date().toISOString(),
          provider: 'policy-engine',
          toolName,
          parameters: { judged: true, action: driftAction, score: scored?.score ?? null },
          result,
        });
      } catch (err) {
        log.error({ err }, 'could not audit drift judgement');
      }
    }
    return result;
  }

  setIntentCapsuleManager(manager: IntentCapsuleManager): void {
    this._intentCapsuleManager = manager;
  }

  /**
   * #325: the kill switch. When the check returns a message, every
   * canUseTool built by this engine denies with it, before any other rule.
   * Living here rather than only in the orchestrator's per-job wrapper is what
   * covers the heartbeat, extraction and compression loops, which build their
   * canUseTool straight from the engine.
   */
  setHaltCheck(check: () => string | null): void {
    this._haltCheck = check;
  }

  /**
   * Sets an optional ApprovalQueue to use as the enforcement path when no
   * flagCallback is registered but always_flag matches an action (SEC-FIX-2).
   * This closes the silent-pass gap in _shouldFlag handling.
   */
  setApprovalQueue(queue: ApprovalQueue): void {
    this._approvalQueue = queue;
  }

  // ─── Budget Management (LLM06/LLM10) ─────────────────────────────

  /**
   * Initialize a new session's budget tracking.
   */
  startSession(sessionId: string): void {
    this._sessionId = sessionId;
    this.resetBudget();
  }

  /**
   * Record an action against the budget. Returns whether the action is allowed.
   */
  recordAction(actionType: string): ValidationResult {
    const budget = this._policy.budget;
    if (!budget) return { allowed: true };

    this._totalActions++;
    this._actionCounts.set(actionType, (this._actionCounts.get(actionType) ?? 0) + 1);

    // Check total session limit
    if (budget.max_actions_per_session > 0 && this._totalActions > budget.max_actions_per_session) {
      return {
        allowed: false,
        reason: `Session action budget exceeded: ${this._totalActions}/${budget.max_actions_per_session} total actions used`,
      };
    }

    // Check per-type limit
    const typeLimit = budget.max_actions_per_type[actionType];
    if (typeLimit !== undefined && typeLimit > 0) {
      const typeCount = this._actionCounts.get(actionType) ?? 0;
      if (typeCount > typeLimit) {
        return {
          allowed: false,
          reason: `Action type '${actionType}' budget exceeded: ${typeCount}/${typeLimit}`,
        };
      }
    }

    return { allowed: true };
  }

  /**
   * Record token usage. Returns whether the token budget is still within limits.
   */
  recordTokenUsage(tokens: number): ValidationResult {
    const budget = this._policy.budget;
    if (!budget) return { allowed: true };

    this._tokensUsed += tokens;

    if (budget.token_budget > 0 && this._tokensUsed > budget.token_budget) {
      return {
        allowed: false,
        reason: `Token budget exceeded: ${this._tokensUsed}/${budget.token_budget} tokens used`,
      };
    }

    return { allowed: true };
  }

  /**
   * Query current budget status.
   */
  getBudgetStatus(): BudgetStatus {
    const budget = this._policy.budget;
    const exceededCategories: string[] = [];

    if (budget) {
      if (budget.max_actions_per_session > 0 && this._totalActions > budget.max_actions_per_session) {
        exceededCategories.push('total_actions');
      }
      if (budget.token_budget > 0 && this._tokensUsed > budget.token_budget) {
        exceededCategories.push('tokens');
      }
      for (const [type, limit] of Object.entries(budget.max_actions_per_type)) {
        if (limit > 0 && (this._actionCounts.get(type) ?? 0) > limit) {
          exceededCategories.push(type);
        }
      }
    }

    const actionsPerType: Record<string, { used: number; limit: number }> = {};
    if (budget) {
      for (const [type, limit] of Object.entries(budget.max_actions_per_type)) {
        actionsPerType[type] = { used: this._actionCounts.get(type) ?? 0, limit };
      }
    }
    // Also include types that have been used but aren't in the limit config
    for (const [type, count] of this._actionCounts) {
      if (!(type in actionsPerType)) {
        actionsPerType[type] = { used: count, limit: 0 };
      }
    }

    return {
      totalActionsUsed: this._totalActions,
      totalActionsLimit: budget?.max_actions_per_session ?? 0,
      actionsPerType,
      tokensUsed: this._tokensUsed,
      tokenLimit: budget?.token_budget ?? 0,
      exceeded: exceededCategories.length > 0,
      exceededCategories,
    };
  }

  /**
   * Reset budget counters (e.g., for a new session).
   */
  resetBudget(): void {
    this._actionCounts = new Map();
    this._totalActions = 0;
    this._tokensUsed = 0;
  }

  // ─── Dry Run (ASI02) ─────────────────────────────────────────────

  /**
   * Get all dry-run interceptions for the current session.
   */
  getDryRunLog(): DryRunResult[] {
    return [...this._dryRunLog];
  }

  /**
   * Clear the dry-run log.
   */
  clearDryRunLog(): void {
    this._dryRunLog = [];
  }

  /**
   * Check if a tool invocation should be intercepted for dry-run.
   *
   * Dry-run interception follows a three-stage filter:
   *  1. If `dry_run.tools` is non-empty, only intercept those specific tools.
   *  2. If `dry_run.tools` is empty, intercept all tools in WRITE_TOOLS (Write, Edit, Bash).
   *  3. For Bash specifically, skip read-only commands (ls, cat, git status, etc.)
   *     so they execute normally even in dry-run mode.
   *
   * @returns A DryRunResult if intercepted, null if the tool should execute normally.
   */
  private _checkDryRun(toolName: string, input: Record<string, unknown>): DryRunResult | null {
    const dryRun = this._policy.dry_run;
    if (!dryRun?.enabled) return null;

    // SEC-24: `dry_run.tools` is a user-written policy.toml list — realistically
    // `["bash", "write_file"]` — and this compared it to the SDK's `Bash` with a
    // case-sensitive includes(). A configured dry run intercepted nothing, and
    // reported nothing, because "no tool matched" and "dry run disabled" look
    // identical from outside.
    const tool = normalizeToolName(toolName);

    // If specific tools listed, only intercept those
    if (dryRun.tools.length > 0 && !toolFilterMatches(dryRun.tools, toolName)) return null;

    // If no specific tools listed, intercept all write operations
    if (dryRun.tools.length === 0 && !PolicyEngine.WRITE_TOOLS.has(tool)) return null;

    // For Bash: only intercept if command modifies state (not read-only commands)
    if (tool === 'bash') {
      const command = (input['command'] as string) ?? '';
      if (isReadOnlyCommand(command)) return null;
    }

    const wouldExecute = this._describeAction(toolName, input);
    const result: DryRunResult = {
      intercepted: true,
      toolName,
      input,
      wouldExecute,
      timestamp: new Date().toISOString(),
    };
    this._dryRunLog.push(result);

    // Audit log if configured
    if (dryRun.audit_dry_runs && this._auditLogger) {
      this._auditLogger.log({
        jobId: this._sessionId ?? 'unknown',
        eventType: 'dry_run',
        timestamp: new Date().toISOString(),
        provider: 'policy-engine',
        toolName,
        parameters: input,
        result: { dry_run: true, would_execute: wouldExecute },
      });
    }

    return result;
  }

  /**
   * #308: the rule an approver may keep for the rest of this job, derived from
   * the parsed push itself, never from reply text. Only an explicit, wildcard-free
   * branch on a named remote qualifies; anything ambiguous offers no rule.
   */
  private _pushRule(
    action: string,
    input: Record<string, unknown>,
    addGrant: ((grant: ActionGrant) => void) | undefined,
  ): { rule?: { description: string; apply: () => void } } {
    if (action !== 'git_push' || !addGrant) return {};
    const parsed = parseGitPush(typeof input['command'] === 'string' ? input['command'] : '');
    if (!parsed || parsed.branches.length === 0 || parsed.branches.some(b => /[*?[\]\s]/.test(b))) return {};
    const { remote, branches } = parsed;
    const jobId = this._sessionId ?? 'unknown';
    return {
      rule: {
        description: `git push to ${remote}: ${branches.join(', ')}`,
        apply: () => addGrant({ id: `rule:${jobId}:git_push:${remote}:${branches.join('+')}`, action: 'git_push', branches: [...branches], remotes: [remote] }),
      },
    };
  }

  /**
   * #233: write a grant-covered action to the hash-chained audit log.
   * Returns false only when a logger is wired and the write failed. With no
   * logger wired (unit tests, library use) it returns true: the orchestrator
   * wires one at boot, so production never skips a prompt unrecorded.
   * `detail` is the command text and may hold secrets; it goes through the
   * logger's normal path, which is the same data the tool log already holds.
   */
  private async _recordGrantUse(
    grantId: string,
    action: string,
    toolName: string,
    detail: string,
    input: Record<string, unknown> = {},
    /** The originating job's id (not the shared boot session id), so `job undo <job>` finds these entries. */
    jobId: string = this._sessionId ?? 'unknown',
  ): Promise<boolean> {
    if (!this._auditLogger) return true;
    try {
      // #310: the inverse is worked out and written BEFORE the action runs, in the
      // same entry that records the skipped prompt. buildReversal never throws.
      const reversal = { ...(await buildReversal(action, toolName, input, realReversalEnv())), reversalId: randomUUID() };
      await this._auditLogger.log({
        jobId,
        eventType: 'grant_applied',
        timestamp: new Date().toISOString(),
        provider: 'policy-engine',
        toolName,
        parameters: { action, grantId, detail, reversal },
        result: { approvalSkipped: true },
      });
      this._pendingReversals.set(reversalKey(toolName, input), {
        reversalId: reversal.reversalId,
        jobId,
        kind: reversal.kind,
        ...(reversal.kind === 'git_commit' ? { repo: reversal.repo, baseHead: reversal.baseHead } : {}),
      });
      return true;
    } catch (err) {
      log.error({ err, grantId, action }, 'could not audit grant use — falling back to approval');
      return false;
    }
  }

  /**
   * #310: called after a grant-covered tool finishes. Writes the outcome entry
   * that links back to the `reversal` by id: `applied:false` makes undo skip the
   * item; for a commit it also records the sha this job made, so undo never
   * reverts a commit it did not record. No-op when the call had no reversal.
   */
  // Keyed on tool+args only: two identical calls in flight overwrite each other, so the first gets no
  // grant_result. That fails safe: undo treats a missing outcome as blocked ("outcome not recorded") and never
  // reverts a commit with no recorded sha. Do not "fix" this in a way that weakens those checks.
  async settleReversal(toolName: string, input: Record<string, unknown>, failed: boolean): Promise<void> {
    const key = reversalKey(toolName, input);
    const pending = this._pendingReversals.get(key);
    if (!pending || !this._auditLogger) return;
    this._pendingReversals.delete(key);
    try {
      let commit: string | undefined;
      if (!failed && pending.kind === 'git_commit' && pending.repo && pending.baseHead) {
        // Read HEAD from the recorded repo; keep it only if it sits directly on baseHead (a no-op commit leaves HEAD == baseHead).
        const head = await realReversalEnv(pending.repo).gitHead(pending.repo);
        if (head && await ownCommit(gitOut, pending.repo, pending.baseHead, head)) commit = head;
      }
      await this._auditLogger.log({
        jobId: pending.jobId,
        eventType: 'grant_result',
        timestamp: new Date().toISOString(),
        provider: 'policy-engine',
        toolName,
        parameters: { reversalId: pending.reversalId, applied: !failed, ...(commit ? { commit } : {}) },
        result: {},
      });
    } catch (err) {
      log.error({ err }, 'could not audit grant outcome — undo will rely on state checks');
    }
  }

  /**
   * Human-readable description of what a tool would do.
   */
  private _describeAction(toolName: string, input: Record<string, unknown>): string {
    // SEC-24: switch on the normalised name — `case 'Write':` never fired for a
    // provider reporting `write_file`, so the dry-run preview degraded to the
    // generic JSON dump.
    switch (normalizeToolName(toolName)) {
      case 'write':
      case 'write_file':
      case 'create_file':
        return `Would write to file: ${input['file_path']}`;
      case 'edit':
      case 'edit_file':
      case 'multiedit':
      case 'notebookedit':
        return `Would edit file: ${input['file_path'] ?? input['notebook_path']}`;
      case 'bash':
        return `Would execute shell command: ${input['command']}`;
      default:
        return `Would invoke ${toolName} with: ${JSON.stringify(input).slice(0, 200)}`;
    }
  }

  // ─── Path Validation ──────────────────────────────────────────────

  /**
   * Validates if a filesystem path is allowed according to policy.
   *
   * Evaluation order (short-circuits on first denial):
   *  1. Resolve ~ and make the path absolute.
   *  2. If path is a symlink and follow_symlinks is false, resolve the real target
   *     and check it against both denied and allowed paths.
   *  3. Check denied_paths (deny always wins over allow).
   *  4. Check allowed_paths.
   */
  validatePath(targetPath: string): ValidationResult {
    const fsPolicy = this._policy.filesystem;

    // 1. Resolve path (expand ~ and make absolute)
    const homeResolved = this._resolveHome(targetPath);
    const absolutePath = path.resolve(homeResolved);

    // 2. Canonicalize (#216). Judging only the final component let a symlinked
    //    ANCESTOR (allowed/link -> /outside) pass. The deepest existing ancestor
    //    is resolved with realpath, so not-yet-existing write targets are covered
    //    too. Anything unresolvable (loops, EACCES) fails closed. This is a
    //    policy check, not a race-free open: a link swapped after this call is
    //    outside what a path check can guarantee.
    let realPath: string;
    try {
      // Target consistency (#216): path.resolve() collapses '..' lexically but the
      // OS applies '..' after following a symlink, and Node's realpath also
      // normalizes before it walks, so no check here can prove it judges the
      // target the operation will open. Reject parent-directory segments at this
      // boundary (fail closed) rather than guess; callers pass a clean path.
      if (/(^|[\\/])\.\.([\\/]|$)/.test(homeResolved)) {
        throw new Error("parent-directory ('..') segments are not accepted in policy-checked paths");
      }
      realPath = this._canonicalize(absolutePath);
    } catch (err: unknown) {
      return {
        allowed: false,
        reason: `Error resolving path ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const viaLink = realPath !== absolutePath;

    // 3. Deny takes precedence — lexically, and on the canonical path even when
    //    follow_symlinks is true (a link must never reach a denied path).
    if (this._isWithinDeniedPaths(absolutePath, fsPolicy)) {
      return {
        allowed: false,
        reason: `Access to ${targetPath} is explicitly denied by security policy`,
      };
    }
    let deniedCanonically: boolean;
    try {
      deniedCanonically = this._isWithinDeniedPaths(absolutePath, fsPolicy, true)
        || this._isWithinDeniedPaths(realPath, fsPolicy, true);
    } catch (err: unknown) {
      // The policy cannot establish a deny boundary: refuse rather than guess.
      return {
        allowed: false,
        reason: `Cannot resolve a denied path boundary for ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (deniedCanonically) {
      return {
        allowed: false,
        reason: viaLink
          ? `Symlink target ${realPath} is explicitly denied by security policy`
          : `Access to ${targetPath} is explicitly denied by security policy`,
      };
    }

    // 4. Spec §5.3: don't follow symlinks outside allowed boundaries.
    if (!fsPolicy.follow_symlinks && viaLink && !this._isWithinAllowedPaths(realPath, fsPolicy, true)) {
      return {
        allowed: false,
        reason: `Symlink target ${realPath} is outside allowed boundaries`,
      };
    }

    // 5. Allowlist: lexical, or canonical against canonicalized roots (so an
    //    explicitly configured symlinked workspace root keeps working).
    if (!this._isWithinAllowedPaths(absolutePath, fsPolicy)
      && !this._isWithinAllowedPaths(realPath, fsPolicy, true)) {
      return {
        allowed: false,
        reason: `Access to ${targetPath} is not permitted by current capability policy`,
      };
    }

    return { allowed: true, resolvedPath: absolutePath };
  }

  /**
   * Validates if a shell command is allowed.
   * Splits chained commands if configured and validates each component.
   */
  validateCommand(command: string): ValidationResult {
    const shellPolicy = this._policy.shell;

    // In deny_all mode, no shell commands should be executed at all.
    if (shellPolicy.mode === 'deny_all') {
      return {
        allowed: false,
        reason: 'Shell command execution is disabled by security policy',
      };
    }

    if (shellPolicy.mode === 'allowlist') {
      const commandsToValidate = shellPolicy.split_chained_commands
        ? splitChainedCommands(command)
        : [command];

      for (const cmd of commandsToValidate) {
        const baseCommand = extractBaseCommand(cmd);

        // Check denied list first
        if (shellPolicy.denied_commands.includes(baseCommand)) {
          return {
            allowed: false,
            reason: `Command '${baseCommand}' is explicitly forbidden by security policy`,
          };
        }

        // Check allowlist
        if (!shellPolicy.allowed_commands.includes(baseCommand)) {
          return {
            allowed: false,
            reason: `Command '${baseCommand}' is not in the allowlist. Only pre-approved commands are permitted.`,
          };
        }
      }
    } else {
      // Denylist mode (less secure, but supported)
      const baseCommand = extractBaseCommand(command);
      if (shellPolicy.denied_commands.includes(baseCommand)) {
        return {
          allowed: false,
          reason: `Command '${baseCommand}' is forbidden by security policy`,
        };
      }
    }

    // Check command arguments against denied filesystem paths
    const pathCheckResult = this._checkCommandPaths(command);
    if (!pathCheckResult.allowed) {
      return pathCheckResult;
    }

    return { allowed: true };
  }

  /**
   * Extracts path-like arguments from a shell command and validates
   * them against the filesystem policy (denied_paths).
   */
  private _checkCommandPaths(command: string): ValidationResult {
    const fsPolicy = this._policy.filesystem;
    if (!fsPolicy || fsPolicy.denied_paths.length === 0) {
      return { allowed: true };
    }

    // Use proper shell tokenizer to extract arguments
    const tokens = shellTokenize(command);
    for (const token of tokens.slice(1)) { // skip the command itself
      if (token.startsWith('/') || token.startsWith('~') || token.startsWith('./') || token.startsWith('../')) {
        const resolved = path.resolve(this._resolveHome(token));
        if (this._isWithinDeniedPaths(resolved, fsPolicy)) {
          return {
            allowed: false,
            reason: `Path '${token}' is within a denied directory — access blocked by security policy`,
          };
        }
      }
    }
    return { allowed: true };
  }

  // ─── SDK Integration ──────────────────────────────────────────────

  /**
   * Creates a canUseTool callback compatible with the Claude Agent SDK.
   * Maps Zora's policy validation to SDK permission decisions.
   *
   * The SDK calls this before every tool execution. Return:
   *   { behavior: 'allow', updatedInput } to permit
   *   { behavior: 'deny', message } to block
   *
   * Enforcement order within the callback:
   *  1. Tool-specific validation (Bash -> validateCommand, Read/Write/Edit -> validatePath, etc.)
   *  2. Budget enforcement -- record the action and check session/type limits.
   *  3. always_flag check -- prompt user for approval if the action category is flagged.
   *  4. Intent capsule drift check -- detect if the action diverges from the original task goal.
   *  5. Dry-run interception -- if enabled, deny with a preview message instead of executing.
   */
  createCanUseTool(
    getGrants?: () => readonly ActionGrant[] | undefined,
    /** #308: adds a grant to the calling job (trusted; invoked only from an approver's allow-rule reply). */
    addGrant?: (grant: ActionGrant) => void,
    /** #310: the calling job's id, recorded on grant entries. Never read from tool input. */
    jobId?: string,
    /** #380 follow-up: the Gmail triage tools strict drift may let through for this job (trusted, built by the orchestrator; read lazily, never from tool input). */
    getAllowedTools?: () => readonly string[] | undefined,
  ): (
    toolName: string,
    input: Record<string, unknown>,
    options: { signal: AbortSignal },
  ) => Promise<
    | { behavior: 'allow'; updatedInput: Record<string, unknown> }
    | { behavior: 'deny'; message: string }
  > {
    return async (
      toolName: string,
      input: Record<string, unknown>,
      _options: { signal: AbortSignal },
    ) => {
      // SEC-24: every comparison below reads the normalised name. They were
      // written against the SDK's PascalCase spellings and were correct *for the
      // SDK* — but they were a fourth private convention, and the identical
      // pattern in RateLimitHook, IrreversibilityScorerHook and _checkDryRun()
      // was silently inert. Anything reaching canUseTool through a non-SDK path
      // (an MCP-qualified name, a provider that reports `bash`) used to skip the
      // path and command validation entirely.
      const tool = normalizeToolName(toolName);

      // #325: a halted Zora runs nothing, whatever grants or rules say.
      const halted = this._haltCheck?.();
      if (halted) return { behavior: 'deny' as const, message: halted };

      // Bash / shell commands
      if (tool === 'bash') {
        const command = input['command'] as string | undefined;
        if (!command) {
          return {
            behavior: 'deny' as const,
            message: 'Bash tool invoked without a command — denied by policy',
          };
        }
        const result = this.validateCommand(command);
        if (!result.allowed) {
          return {
            behavior: 'deny' as const,
            message: result.reason ?? 'Command denied by policy',
          };
        }
      }

      // File operations: Read, Write, Edit, MultiEdit, NotebookEdit
      if (PolicyEngine.FILE_PATH_TOOLS.has(tool)) {
        // NotebookEdit names its target `notebook_path`; everything else uses
        // `file_path`. Both are checked so adding NotebookEdit to the gate does
        // not deny it for a missing argument it never had.
        const filePath = (input['file_path'] ?? input['notebook_path']) as string | undefined;
        if (!filePath) {
          return {
            behavior: 'deny' as const,
            message: `${toolName} tool invoked without a file_path — denied by policy`,
          };
        }
        const result = this.validatePath(filePath);
        if (!result.allowed) {
          return {
            behavior: 'deny' as const,
            message: result.reason ?? 'Path denied by policy',
          };
        }
      }

      // Glob — validate the search path if provided
      if (tool === 'glob') {
        const globPath = input['path'] as string | undefined;
        if (!globPath) {
          return {
            behavior: 'deny' as const,
            message: 'Glob tool invoked without a path — denied by policy',
          };
        }
        const result = this.validatePath(globPath);
        if (!result.allowed) {
          return {
            behavior: 'deny' as const,
            message: result.reason ?? 'Path denied by policy',
          };
        }
      }

      // Grep — validate the search path if provided
      if (tool === 'grep') {
        const grepPath = input['path'] as string | undefined;
        if (!grepPath) {
          return {
            behavior: 'deny' as const,
            message: 'Grep tool invoked without a path — denied by policy',
          };
        }
        const result = this.validatePath(grepPath);
        if (!result.allowed) {
          return {
            behavior: 'deny' as const,
            message: result.reason ?? 'Path denied by policy',
          };
        }
      }

      // ─── Budget enforcement (LLM06/LLM10) ─────────────────────────
      if (this._policy.budget) {
        const actionType = this._classifyAction(toolName, input) ?? 'unknown';
        const budgetResult = this.recordAction(actionType);
        if (!budgetResult.allowed) {
          if (this._policy.budget.on_exceed === 'flag' && this._flagCallback) {
            const approved = await this._flagCallback('budget_exceeded', budgetResult.reason!);
            if (!approved) {
              return { behavior: 'deny' as const, message: budgetResult.reason! };
            }
          } else {
            return { behavior: 'deny' as const, message: budgetResult.reason! };
          }
        }
      }

      // Check always_flag for actions that require approval
      const action = this._classifyAction(toolName, input);
      if (action && this._shouldFlag(action)) {
        const detail = tool === 'bash'
          ? `Command: ${input['command']}`
          : `${toolName}: ${input['file_path'] ?? JSON.stringify(input)}`;

        // #233: a per-job grant skips the prompt for exactly the action/scope it names.
        // Everything above (path/command validation, budget) already ran, and drift
        // checks below still run, so a grant cannot allow anything policy forbids.
        let grant = findCoveringGrant(getGrants?.(), action, input);
        if (grant) {
          // #233: "every action is still written to the audit log with the grant ID".
          // Skipping the prompt without a durable record would make a grant invisible,
          // so when an audit logger is wired and the write fails we fall back to the
          // normal approval path instead of running unrecorded.
          const recorded = await this._recordGrantUse(grant.id, action, toolName, detail, input, jobId);
          if (!recorded) grant = null;
        }
        if (grant) {
          log.info({ action, grantId: grant.id, tool: toolName }, 'always_flag action covered by job grant — approval skipped');
        } else if (this._flagCallback) {
          const approved = await this._flagCallback(action, detail);
          if (!approved) {
            return {
              behavior: 'deny' as const,
              message: `Action '${action}' was flagged for approval and denied by user`,
            };
          }
        } else if (this._approvalQueue?.isEnabled()) {
          // SEC-FIX-2: No flagCallback but ApprovalQueue is available — route through it.
          // Use score=85 (above the default blanketMaxScore of 80) so blanket-allow
          // windows never auto-approve always_flag actions. Use trusted _sessionId,
          // not the user-controlled __jobId from tool input, to prevent audit spoofing.
          const approved = await this._approvalQueue.request({
            action,
            score: 85,
            jobId: this._sessionId ?? 'unknown',
            tool: toolName,
            ...this._pushRule(action, input, addGrant),
          });
          if (!approved) {
            return {
              behavior: 'deny' as const,
              message: `Action '${action}' was flagged for approval and denied (ApprovalQueue)`,
            };
          }
        } else {
          // No enforcement path available — deny to fail-closed (config declared, no gate wired).
          log.error({ action, tool: toolName }, 'always_flag matched but no approval path registered — denying');
          return {
            behavior: 'deny' as const,
            message: `Action '${action}' requires approval but no approval path is registered`,
          };
        }
      }

      // ─── Intent capsule drift check (ASI01) ────────────────────────
      if (this._intentCapsuleManager) {
        const driftAction = this._classifyAction(toolName, input) ?? 'unknown';
        const detail = tool === 'bash'
          ? (input['command'] as string) ?? ''
          : `${toolName}: ${input['file_path'] ?? JSON.stringify(input)}`;
        const driftResult = this._intentCapsuleManager.checkDrift(driftAction, detail);

        // #385/#394: keywords may only clear a call, never block one on their own
        // word. The judge is asked lazily, at the point where the mode would act
        // (prompt, deny), so it is never called when its answer changes nothing.
        // It sees the goal and this call only, can only CLEAR keyword-only drift,
        // and a failure keeps the keyword verdict and the mode (fail closed).
        const keywordOnlyDrift = !driftResult.consistent && driftResult.keywordOnly === true;
        let judged: { cleared: boolean; unavailable: boolean } | undefined;
        const judgeClears = async (): Promise<boolean> => {
          if (!keywordOnlyDrift || !this._driftScorer) return false;
          judged ??= await this._judgeDrift(toolName, driftAction, this._intentCapsuleManager?.getActiveCapsule()?.mandate ?? '', input);
          return judged.cleared;
        };
        const unavailableNote = (): string => (judged?.unavailable ? ' (the drift judge was unavailable)' : '');

        if (!driftResult.consistent) {
          // Flag for human review rather than blocking outright
          if (this._flagCallback && await judgeClears()) {
            log.info({ sessionId: this._sessionId, driftAction }, 'Goal drift cleared by judge');
          } else if (this._flagCallback) {
            const approved = await this._flagCallback(
              'goal_drift',
              `Potential goal drift detected: ${driftResult.reason}. Action: ${detail}`,
            );
            if (!approved) {
              return { behavior: 'deny' as const, message: `Goal drift detected: ${driftResult.reason}` };
            }
          } else {
            // No flagCallback — apply drift blocking mode
            if (this._driftBlockingMode === 'strict') {
              // #277: a read-only tool (Read/Glob/Grep, memory_search,
              // recall_context, graph_recall) classifies as 'unknown', and strict
              // mode treated unknown as destructive. A vague chat goal then made
              // every memory lookup a hard deny. A read changes nothing; sending
              // what it found is gated on its own.
              // #298: the same for Zora's browser (reading, and clicks that run
              // unasked) and connector reads. Clicks that ask still ask.
              // #277 follow-up: Zora's own memory_save is logged, not denied.
              // Its own gates (validation, save cap, #325 provenance) do not
              // depend on the goal. But a save off the goal is not evidence of
              // what Richard asked, so it may not carry his top-trust label:
              // the same one-way cap #325 applies by origin, applied by drift.
              // Otherwise a page read mid-chat could plant a "user_instruction"
              // that every later session trusts most.
              const ownMemorySave = driftAction === 'unknown' && isDriftSafeMemoryWrite(toolName);
              if (ownMemorySave && input['source_type'] === 'user_instruction') {
                input = { ...input, source_type: 'agent_analysis' };
              }
              const mandate = this._intentCapsuleManager.getActiveCapsule()?.mandate;
              const driftExempt = driftAction === 'unknown'
                && (isDriftSafeRead(toolName, input) || isDriftSafeBrowserCall(toolName, input)
                  || isDriftExemptBrowserOpen(toolName, input, mandate)
                  || ownMemorySave
                  // #353: Zora's own report-only routines; gated by their own limits.
                  || isDriftSafeOwnRoutineCall(toolName)
                  // #380 follow-up: a triage routine's Gmail tools, only when its scope lists them.
                  || isDriftSafeOptedInTriageCall(toolName, getAllowedTools?.()));
              // A call Richard approved moments ago in the PreToolUse gate (it
              // runs before this) has his yes; drift must not undo it. This is
              // a record of an approval, not a prediction, so a path that
              // skipped the gate gets no exemption.
              const approved = !driftExempt && this._approvalGated?.(toolName, input) === true;
              const destructive = !driftExempt && !approved && ['shell_exec_destructive', 'write_file', 'edit_file', 'shell_exec', 'git_push', 'unknown'].includes(driftAction);
              // #298 (review of #305): opening a URL the model composed, off
              // the goal, is how a hijacked Zora would send what it read out
              // (in the query, the path or a subdomain). Not a hard deny, so
              // "open Hacker News" still works: Richard sees the exact URL and
              // says yes or no. bypassBlanketAllow: a blanket (auto_approve_low_risk,
              // an "allow session" reply) must never answer it, whatever the
              // flag threshold (review of #305). No approval path → deny, as before.
              const judgeCleared = destructive ? await judgeClears() : false;
              if (judgeCleared) {
                log.info({ sessionId: this._sessionId, driftAction }, 'Goal drift cleared by judge (strict mode)');
              } else if (destructive && zoraBrowserToolName(toolName) === 'browser_open' && this._approvalQueue?.isEnabled()) {
                const url = typeof input['url'] === 'string' ? input['url'] : '';
                const ok = await this._approvalQueue.request({
                  action: 'browse_off_goal',
                  score: 85,
                  jobId: this._sessionId ?? 'unknown',
                  tool: toolName,
                  detail: `open ${url.slice(0, 300)} (not a link on a page Zora read, and not a site the task named)`,
                  bypassBlanketAllow: true,
                });
                if (!ok) {
                  return { behavior: 'deny' as const, message: `Goal drift: opening ${url.slice(0, 200)} was not approved` };
                }
              } else if (destructive) {
                log.warn({ sessionId: this._sessionId, driftAction, reason: driftResult.reason }, 'Goal drift blocked (strict mode)');
                return { behavior: 'deny' as const, message: `Goal drift blocked (strict mode): ${driftResult.reason}${unavailableNote()}` };
              }
            } else if (this._driftBlockingMode === 'paranoid' && !(await judgeClears())) {
              log.warn({ sessionId: this._sessionId, driftAction, reason: driftResult.reason }, 'Goal drift blocked (paranoid mode)');
              return { behavior: 'deny' as const, message: `Goal drift blocked (paranoid mode): ${driftResult.reason}${unavailableNote()}` };
            }
            // advisory mode, or strict mode with a non-destructive action: log only
            log.warn({ sessionId: this._sessionId, driftAction, reason: driftResult.reason, mode: this._driftBlockingMode }, 'Goal drift detected — allowing');
          }
        }
      }

      // ─── Dry-run interception (ASI02) ──────────────────────────────
      const dryRunResult = this._checkDryRun(toolName, input);
      if (dryRunResult) {
        return {
          behavior: 'deny' as const,
          message: `[DRY RUN] ${dryRunResult.wouldExecute}`,
        };
      }

      // #325: re-check the switch before allowing. The rules above can await
      // (approval prompts, dry-run), and a halt sent meanwhile must still win.
      const haltedLate = this._haltCheck?.();
      if (haltedLate) return { behavior: 'deny' as const, message: haltedLate };

      // Default: allow the tool call
      return { behavior: 'allow' as const, updatedInput: input };
    };
  }

  /**
   * Maps a tool call to an action category for always_flag matching.
   */
  private _classifyAction(toolName: string, input: Record<string, unknown>): string | null {
    const tool = normalizeToolName(toolName);
    if (tool === 'bash') {
      const command = (input['command'] as string | undefined) ?? '';
      const base = extractBaseCommand(command);

      // Map common commands to action categories
      if (base === 'git') {
        const args = command.trim().split(/\s+/);
        if (args.includes('push')) return 'git_push';
        if (args.includes('reset') && args.includes('--hard')) return 'shell_exec_destructive';
        return 'git_operation';
      }
      if (['rm', 'rmdir'].includes(base)) return 'shell_exec_destructive';
      if (['chmod', 'chown'].includes(base)) return 'shell_exec_destructive';
      return 'shell_exec';
    }

    if (tool === 'write' || tool === 'write_file' || tool === 'create_file') return 'write_file';
    if (tool === 'edit' || tool === 'edit_file' || tool === 'multiedit' || tool === 'notebookedit') {
      return 'edit_file';
    }

    return null;
  }

  /**
   * Checks if an action matches any entry in the always_flag list.
   */
  private _shouldFlag(action: string): boolean {
    const flagList = this._policy.actions.always_flag;
    if (flagList.length === 0) return false;
    return flagList.includes('*') || flagList.includes(action);
  }

  // ─── Policy Inspection ──────────────────────────────────────────────

  /**
   * Checks access for multiple paths and commands at once.
   * Used by the check_permissions tool so the agent can plan around its boundaries.
   */
  checkAccess(paths: string[], commands: string[]): AccessCheckResult {
    const pathResults: Record<string, { allowed: boolean; reason?: string }> = {};
    for (const p of paths) {
      const v = this.validatePath(p);
      pathResults[p] = { allowed: v.allowed, ...(v.reason ? { reason: v.reason } : {}) };
    }

    const commandResults: Record<string, { allowed: boolean; reason?: string }> = {};
    for (const c of commands) {
      const v = this.validateCommand(c);
      commandResults[c] = { allowed: v.allowed, ...(v.reason ? { reason: v.reason } : {}) };
    }

    const denied = [
      ...Object.entries(pathResults).filter(([, v]) => !v.allowed).map(([k]) => k),
      ...Object.entries(commandResults).filter(([, v]) => !v.allowed).map(([k]) => k),
    ];

    return {
      paths: pathResults,
      commands: commandResults,
      ...(denied.length > 0 ? { suggestion: 'To access denied resources, ask the user to grant access via `zora init --force` or by editing ~/.zora/policy.toml.' } : {}),
    };
  }

  /**
   * Returns a short text summary of the current policy for system prompt injection.
   * Intentionally terse to minimize context usage.
   */
  getPolicySummary(): string {
    return _getPolicySummary(this._policy);
  }

  /**
   * Returns the raw policy object (read-only access for serialization).
   */
  get policy(): ZoraPolicy {
    return this._policy;
  }

  // ─── Runtime Policy Expansion ──────────────────────────────────────

  /**
   * Expands the policy at runtime. Validates against permanent deny-list.
   * Persists changes to policy.toml if a file path is configured.
   */
  expandPolicy(request: PolicyExpansionRequest): void {
    // Validate: requested paths must not be in permanent deny-list
    if (request.paths) {
      for (const p of request.paths) {
        const abs = path.resolve(this._resolveHome(p));
        if (this._isWithinDeniedPaths(abs, this._policy.filesystem)) {
          throw new Error(`Cannot grant access to ${p} — permanently denied by policy`);
        }
      }

      // Add new paths (deduplicate)
      const existing = new Set(this._policy.filesystem.allowed_paths);
      for (const p of request.paths) {
        existing.add(p);
      }
      this._policy.filesystem.allowed_paths = [...existing];
    }

    // Expand shell commands
    if (request.commands) {
      const existing = new Set(this._policy.shell.allowed_commands);
      for (const c of request.commands) {
        // Don't allow adding denied commands
        if (this._policy.shell.denied_commands.includes(c)) {
          throw new Error(`Cannot allow command '${c}' — permanently denied by policy`);
        }
        existing.add(c);
      }
      this._policy.shell.allowed_commands = [...existing];

      // If we're adding commands and mode was deny_all, switch to allowlist
      if (this._policy.shell.mode === 'deny_all') {
        this._policy.shell.mode = 'allowlist';
      }
    }

    // Persist if we have a file path
    if (this._policyFilePath) {
      writePolicyFile(this._policy, this._policyFilePath);
    }
  }

  // ─── Private Helpers ──────────────────────────────────────────────

  private _resolveHome(p: string): string {
    if (p === '~') return this._homeDir;
    if (p.startsWith('~/')) return path.join(this._homeDir, p.slice(2));
    return p;
  }

  /**
   * #216: realpath of the deepest existing ancestor plus the not-yet-existing
   * remainder. ENOENT/ENOTDIR walk upward; every other error is thrown so the
   * caller fails closed.
   */
  private _canonicalize(abs: string): string {
    let current = abs;
    const rest: string[] = [];
    for (;;) {
      try {
        return path.join(fs.realpathSync(current), ...rest);
      } catch (err: unknown) {
        // Only a genuinely absent entry may be treated as a missing suffix.
        // ENOTDIR, ELOOP, EACCES... are unresolved filesystem state: throw.
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        // realpath reports ENOENT for a DANGLING symlink too. If the entry
        // itself exists (lstat succeeds) it is unresolved, not missing.
        try {
          fs.lstatSync(current);
          throw new Error(`unresolvable existing entry ${current}`);
        } catch (lerr: unknown) {
          if ((lerr as NodeJS.ErrnoException)?.code !== 'ENOENT') throw lerr;
        }
        const parent = path.dirname(current);
        if (parent === current) throw new Error(`no existing ancestor for ${abs}`);
        rest.unshift(path.basename(current));
        current = parent;
      }
    }
  }

  /**
   * Lexical form of a configured root, plus its canonical form when requested.
   * An allowed root that cannot be canonicalized contributes only its lexical
   * form (never more permissive). A DENIED root that cannot be canonicalized
   * throws so the caller denies: the boundary cannot be established.
   */
  private _rootForms(root: string, canonical: boolean, strict: boolean): string[] {
    const lexical = path.resolve(this._resolveHome(root));
    if (!canonical) return [lexical];
    try {
      return [lexical, this._canonicalize(lexical)];
    } catch (err) {
      if (strict) throw err;
      return [lexical];
    }
  }

  private _isWithinAllowedPaths(p: string, policy: FilesystemPolicy, canonical = false): boolean {
    return policy.allowed_paths.some(allowed =>
      this._rootForms(allowed, canonical, false).some(r => isWithinRoot(p, r)));
  }

  private _isWithinDeniedPaths(p: string, policy: FilesystemPolicy, canonical = false): boolean {
    return policy.denied_paths.some(denied =>
      this._rootForms(denied, canonical, true).some(r => isWithinRoot(p, r)));
  }
}
