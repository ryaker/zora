/**
 * IrreversibilityScorerHook — scores tool calls for irreversibility (0-100).
 *
 * score < warn threshold    → allow, log debug
 * score ≥ warn threshold    → allow, log warn
 * score ≥ flag threshold    → escalate to the ApprovalQueue; allow if a human
 *                             approves, else deny with "approval_required:{score}"
 * score ≥ auto_deny (95+)   → deny with reason "auto_denied:{score}"
 *
 * SEC-27: that flag branch used to be a plain deny. The reason string named an
 * ApprovalQueue that nothing ever called, so the flag threshold behaved as a
 * second auto-deny threshold and there was no way for a human to say yes. The
 * queue arrives via `setApprovalQueue()` from `Orchestrator.boot()`; when there
 * is no enabled queue the branch denies exactly as it did before.
 */
import { createLogger } from '../../utils/logger.js';
import type { ToolHook, ToolCallContext, ToolHookResult } from '../tool-hook-runner.js';
import { getGlobalForecaster } from '../../core/memory-risk-forecaster.js';
import { getAgentPolicy, checkScoreLimit } from '../../core/project-policy.js';
import { normalizeToolName } from '../../security/tool-names.js';
import type { ApprovalQueue } from '../../core/approval-queue.js';
import { findCoveringGrant, type ActionGrant } from '../../security/action-grants.js';
import { ZORA_MCP_SERVER_NAME } from '../../tools/zora-mcp-server.js';
import { classifyBrowserCall } from '../../tools/browser/classify.js';

const log = createLogger('irreversibility-scorer');

export interface IrreversibilityConfig {
  scores: Record<string, number>;    // action-key → 0-100
  thresholds: {
    warn: number;      // default 40
    flag: number;      // default 65
    auto_deny: number; // default 95
  };
  /**
   * #265: MCP servers whose sends speak as Zora itself (its own Slack bot, its
   * own Telegram bot), from `[mcp.servers.<name>] acts_as = "zora"`. A send
   * through one of these is Zora conversing, not Zora posting as Richard, so it
   * scores as `send_as_zora` and does not ask. Every other server is assumed to
   * act as the user. `zora-tools` is always included.
   */
  selfIdentityServers?: readonly string[];
  /**
   * #200: action kinds that are denied outright, with no approval path, and
   * handed back to Richard. Unset means DEFAULT_HUMAN_ONLY_KINDS.
   */
  humanOnly?: readonly string[];
}

/**
 * #200: the never list. Claude Duet refuses trading securities and moving
 * money between accounts even with approval; OpenAI dots keeps password
 * changes with the user. Payments are not on it: those products ask first,
 * and so does Zora (`payment` scores 90).
 *
 * #298: `credential_entry` is Zora typing a password or one-time code into a
 * web page. Rich signs Zora's browser in himself (`zora-agent browser login`).
 */
export const DEFAULT_HUMAN_ONLY_KINDS: readonly string[] = ['credential_change', 'money_movement', 'credential_entry'];

/**
 * Tool name → action key, for the `[actions.scores]` lookup.
 *
 * SEC-24: every key here is a *normalised* tool name (MCP prefix stripped,
 * lowercase), because that is the only form `toolToAction()` ever looks up.
 * Adding a PascalCase key would be dead weight.
 *
 * The SDK's own spellings — `Bash`, `Read`, `Write`, `Edit` — used to be absent
 * entirely: the map held only Zora's lowercase vocabulary and the lookup was
 * `mapping[tool]`, so a real call fell through to `mapping[tool] ?? tool` with
 * an unknown key and was scored at the 50-point default for *everything*.
 * `Read` was scored 50 instead of 5; `Write` and `Edit` 50 instead of 20; and a
 * `[actions.scores]` entry raising `shell_exec` above the flag threshold had no
 * effect on `Bash` at all, so the ApprovalQueue gate for destructive shell
 * operations was evaluated against a category the user never configured.
 */
const TOOL_ACTION_MAP: Record<string, string> = {
  // ── shell ──
  bash: 'shell_exec',
  bashoutput: 'shell_exec',
  killshell: 'shell_exec',
  shell: 'shell_exec',
  execute_bash: 'shell_exec',
  execute_command: 'shell_exec',
  run_command: 'shell_exec',
  // ── writes ──
  write: 'write_file',
  write_file: 'write_file',
  create_file: 'write_file',
  edit: 'edit_file',
  edit_file: 'edit_file',
  multiedit: 'edit_file',
  notebookedit: 'edit_file',
  str_replace_editor: 'edit_file',
  // ── reads ──
  read: 'read_file',
  read_file: 'read_file',
  glob: 'read_file',
  grep: 'read_file',
  // Memory retrieval is a read (~5), not an unscored unknown action (#194c, #184 c).
  memory_search: 'read_file',
  recall_context: 'read_file',
  // #279: reads a local audio file and returns text; writes only a temp file.
  transcribe_audio: 'read_file',
  // ── git ──
  git_commit: 'git_commit',
  git_push: 'git_push',
  // ── filesystem ──
  mkdir: 'mkdir',
  cp: 'cp',
  mv: 'mv',
  delete_file: 'file_delete',
  rm: 'file_delete',
  // ── outbound ──
  send_message: 'send_message',
  http_request: 'http_request',
  fetch: 'http_request',
  webfetch: 'http_request',
  websearch: 'http_request',
  // ── agents ──
  task: 'spawn_agent',
  spawn_agent: 'spawn_agent',
  spawn_zora_agent: 'spawn_agent',
};

/**
 * Map a tool name to its action key for scoring lookup.
 *
 * Exported so `tests/security/tool-name-normalization.test.ts` can assert that
 * every name the SDK actually calls resolves to a scored category — a check
 * that fails loudly if the map drifts from the SDK's vocabulary again.
 */
export function toolToAction(tool: string, selfIdentityServers: readonly string[] = []): string {
  const normalized = normalizeToolName(tool);
  const mapped = TOOL_ACTION_MAP[normalized];
  if (mapped === 'send_message') {
    return isSelfIdentityServer(tool, selfIdentityServers) ? 'send_as_zora' : mapped;
  }
  if (mapped) return mapped;
  // #265: classify unmapped tools by what they do. Before this, a connector's
  // `send_email` or `delete_event` resolved to its own name, had no score and
  // fell through to the 50-point default — under the flag threshold, so it ran
  // without asking while Zora's own `send_message` (80) asked. A send through
  // a connector that acts as Richard now asks; one that acts as Zora does not.
  const effect = classifyByEffect(normalized);
  if (effect === 'credential_change' || effect === 'money_movement' || effect === 'payment') return effect;
  if (effect === 'send') {
    return isSelfIdentityServer(tool, selfIdentityServers) ? 'send_as_zora' : 'send_message';
  }
  if (effect === 'delete') return 'remote_delete';
  return normalized;
}

/** Read-shaped verbs: a tool that starts with one of these never sends or deletes. */
const READ_VERBS = new Set(['get', 'list', 'read', 'search', 'fetch', 'view', 'find', 'query', 'describe', 'show', 'download', 'check']);
/** Verbs that put something in front of another person. Drafts are not sends. */
const SEND_VERBS = new Set(['send', 'post', 'reply', 'forward', 'publish', 'tweet', 'share', 'invite', 'respond', 'schedule', 'broadcast',
  // #279: `grant` is how workspace-mcp's manage_drive_access shares a file with
  // someone; `rsvp` answers an invitation as the user.
  'grant', 'rsvp']);
/**
 * #279: changing who can open something is sharing it. `set_drive_file_permissions`
 * carries no send verb, so without this it ran unasked. Read verbs still win
 * (`get_file_permissions`, `check_permissions`).
 */
const SHARING_NOUNS = new Set(['permission', 'permissions', 'acl', 'acls']);
/** #200: moving money or trading — never, even with approval. */
const MONEY_MOVEMENT_TOKENS = new Set(['wire', 'withdraw', 'withdrawal', 'payout', 'trade', 'trading']);
/** `transfer` alone is also a file or ownership transfer; it needs a money noun. */
const MONEY_NOUNS = new Set(['funds', 'fund', 'money', 'balance', 'bank', 'cash', 'crypto', 'usd', 'ach']);
/** #200: what a credential is called, and the verbs that change one. */
const CREDENTIAL_TOKENS = new Set(['password', 'passwd', 'passphrase', '2fa', 'mfa', 'totp', 'otp', 'credential', 'credentials', 'apikey', 'recovery']);
/** Two-word credential names (`api_key`, `access_token`), matched on the joined name. */
const CREDENTIAL_PAIRS = /(^|_)(api|ssh|access|refresh|secret|private|signing)_(key|token)s?($|_)/;
const CREDENTIAL_CHANGE_VERBS = new Set(['change', 'reset', 'rotate', 'set', 'update', 'create', 'revoke', 'regenerate', 'disable', 'enable', 'add']);
/** #200: spending money. Asks (score 90), as in every comparable assistant. */
const PAYMENT_TOKENS = new Set(['pay', 'payment', 'purchase', 'checkout', 'refund', 'buy', 'donate']);

/** #200: shell commands that change a login credential. */
const SHELL_CREDENTIAL_CHANGE = /(^|[;&|]\s*)(sudo\s+)?(passwd|chpasswd|usermod\s+(-p|--password))\b/;

/** Verbs that remove something outside the local filesystem. */
// `remove` and `archive` are left out on purpose: `remove_label` and
// `archive_thread` are everyday, reversible tidying, and asking about them is
// the "approval for every little thing" this change exists to stop.
const DELETE_VERBS = new Set(['delete', 'trash', 'purge', 'destroy', 'erase', 'unpublish']);

/**
 * #265: effect classification on a normalised tool name's `_`/`-` tokens.
 * Deliberately conservative: a read verb anywhere in leading position wins, so
 * `get_message` and `list_scheduled_posts` stay reads.
 */
export function classifyByEffect(
  normalized: string,
): 'send' | 'delete' | 'credential_change' | 'money_movement' | 'payment' | null {
  const tokens = normalized.split(/[_\-.]+/).filter(Boolean);
  if (tokens.length === 0) return null;
  if (READ_VERBS.has(tokens[0]!)) return null;
  // #200: checked before send/delete so `send_wire_transfer` is money moving,
  // not a message, and `delete_api_key` is a credential change.
  if (tokens.some((t) => MONEY_MOVEMENT_TOKENS.has(t))
    || (tokens.includes('transfer') && tokens.some((t) => MONEY_NOUNS.has(t)))) {
    return 'money_movement';
  }
  const namesCredential = tokens.some((t) => CREDENTIAL_TOKENS.has(t)) || CREDENTIAL_PAIRS.test(tokens.join('_'));
  if (namesCredential
    && tokens.some((t) => CREDENTIAL_CHANGE_VERBS.has(t) || DELETE_VERBS.has(t))) {
    return 'credential_change';
  }
  if (tokens.some((t) => PAYMENT_TOKENS.has(t))) return 'payment';
  // `slack_send_message`: the verb may follow a service prefix.
  if (tokens.some((t) => DELETE_VERBS.has(t))) return 'delete';
  if (tokens.some((t) => SEND_VERBS.has(t))) return 'send';
  if (tokens.some((t) => SHARING_NOUNS.has(t))) return 'send';
  return null;
}

/** Argument keys connectors use to pick the operation of a multi-purpose tool. */
const OPERATION_KEYS = ['action', 'operation', 'op', 'mode', 'method', 'type'];

/**
 * #279: classify a multi-purpose tool (`manage_event`, `manage_task`) by the
 * operation it was asked to perform. Only send/delete/credential/money effects
 * are taken from the argument; anything else leaves the tool's own key, so an
 * argument can make a call *stricter*, never looser.
 */
export function actionFromOperationArgument(
  tool: string,
  args: Record<string, unknown> | undefined,
  selfIdentityServers: readonly string[] = [],
): string | undefined {
  if (!args) return undefined;
  for (const key of OPERATION_KEYS) {
    const value = args[key];
    if (typeof value !== 'string' || value.length > 64) continue;
    const effect = classifyByEffect(value.trim().toLowerCase());
    if (effect === 'credential_change' || effect === 'money_movement' || effect === 'payment') return effect;
    if (effect === 'delete') return 'remote_delete';
    if (effect === 'send') return isSelfIdentityServer(tool, selfIdentityServers) ? 'send_as_zora' : 'send_message';
  }
  // #380: a draft is saved in the owner's own Gmail, not delivered; its `to`
  // is not an invitation. Without this a triage routine's addressed draft
  // scored as a send and could not be created unattended. Sending stays
  // classified (send_gmail_message, and forwarding filters, below).
  if (normalizeToolName(tool) === 'draft_gmail_message') return undefined;
  // #279: some operations reach other people through an argument, not a verb.
  // `manage_event` with attendees emails them invitations as the user unless
  // `send_updates` is "none"; a Gmail filter with a forward address sends
  // every matching message to someone else from then on.
  if (invitesOthers(args) || forwardsMail(args)) {
    return isSelfIdentityServer(tool, selfIdentityServers) ? 'send_as_zora' : 'send_message';
  }
  return undefined;
}

/** Keys whose non-empty value names people the call will notify. */
const INVITEE_KEYS = ['attendees', 'guests', 'invitees', 'participants', 'recipients', 'cc', 'bcc'];

function nonEmptyList(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'string') return v.trim() !== '';
  return !!v && typeof v === 'object' && Object.keys(v as object).length > 0;
}

/** #320: `to` is also a path in rename/move tools, so only an address counts. */
function hasMailAddress(v: unknown): boolean {
  const vals = Array.isArray(v) ? v : [v];
  return vals.some((x) => typeof x === 'string' && /\S+@\S+/.test(x));
}

function invitesOthers(args: Record<string, unknown>): boolean {
  const has = INVITEE_KEYS.some((k) => nonEmptyList(args[k])) || hasMailAddress(args['to']);
  if (!has) return false;
  // #320: only these three keys opt out. A connector may ignore others (notify,
  // sendNotifications) and still send the invitations, so they must not skip the ask.
  const updates = args['send_updates'] ?? args['sendUpdates'] ?? args['send_notifications'];
  return !(updates === 'none' || updates === false);
}

/** A non-empty `forward`/`forward_to` value at the top level or one object deep. */
function forwardsMail(args: Record<string, unknown>): boolean {
  const isForwardKey = (k: string) => /^forward(_?to|ing_?address)?$/i.test(k);
  const nonEmpty = (v: unknown) => (typeof v === 'string' && v.trim() !== '') || (Array.isArray(v) && v.length > 0);
  for (const [k, v] of Object.entries(args)) {
    if (isForwardKey(k) && nonEmpty(v)) return true;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) {
        if (isForwardKey(k2) && nonEmpty(v2)) return true;
      }
    }
  }
  return false;
}

/** The server segment of `mcp__<server>__<tool>`, or undefined for a bare name. */
function mcpServerOf(tool: string): string | undefined {
  const parts = tool.trim().split('__');
  return parts.length >= 3 && parts[0]!.toLowerCase() === 'mcp' ? parts[1]!.toLowerCase() : undefined;
}

/**
 * #265: does this tool speak as Zora? Only an MCP-qualified name can: a bare
 * name has no server, so there is nothing to vouch for its identity and it is
 * treated as acting for the user.
 */
function isSelfIdentityServer(tool: string, selfIdentityServers: readonly string[]): boolean {
  const server = mcpServerOf(tool);
  if (!server) return false;
  if (server === ZORA_TOOLS_SERVER) return true;
  return selfIdentityServers.some((s) => s.toLowerCase() === server);
}

/** Zora's own MCP server: anything it sends is Zora speaking. */
const ZORA_TOOLS_SERVER = ZORA_MCP_SERVER_NAME.toLowerCase();

export class IrreversibilityScorerHook implements ToolHook {
  readonly name = 'irreversibility-scorer';
  readonly phase = 'before' as const;

  private _approvalQueue: ApprovalQueue | undefined;

  private _grants: ((jobId: string) => readonly ActionGrant[] | undefined) | undefined;
  private _recordGrant: ((jobId: string, grantId: string, tool: string, detail: string) => Promise<boolean>) | undefined;

  constructor(private readonly _config: IrreversibilityConfig) {}

  /**
   * #309: per-job send grants. `grants` reads the job's trusted capability
   * token; `record` writes the audit entry and returns false if it could not,
   * in which case the normal approval prompt runs (a grant never acts unrecorded).
   */
  setGrantSource(
    grants: (jobId: string) => readonly ActionGrant[] | undefined,
    record: (jobId: string, grantId: string, tool: string, detail: string) => Promise<boolean>,
  ): void {
    this._grants = grants;
    this._recordGrant = record;
  }

  /**
   * SEC-27: registers the human-in-the-loop gate this hook escalates to.
   *
   * Without it the `approval_required:{score}` branch is a dead end: the string
   * named a queue that was never consulted, so "flag for approval" and "deny
   * outright" were the same outcome and the whole flag threshold acted as a
   * second auto-deny threshold. Wired from `Orchestrator.boot()`, so both entry
   * points get it.
   */
  setApprovalQueue(queue: ApprovalQueue): void {
    this._approvalQueue = queue;
  }

  /**
   * SEC-27: asks the human, and denies if there is nobody to ask.
   *
   * Fail-closed is preserved on every path that is not an explicit approval:
   * no queue registered, `approval.enabled=false` (the default, so default
   * behaviour is exactly what it was before this gap), no send handler
   * registered, a timeout, or a `deny` reply all end in the same denial the
   * hook used to return unconditionally. The only new outcome is a human
   * saying yes.
   *
   * The original `approval_required:{score}` reason is kept as the prefix of
   * the denial rather than replaced, because the audit log and
   * `tests/unit/hooks/sdk-tool-names.test.ts` both key off that shape.
   */
  private async _requestApproval(
    ctx: ToolCallContext,
    score: number,
    reason: string,
    options: { bypassBlanketAllow?: boolean; action?: string; detail?: string } = {},
  ): Promise<ToolHookResult> {
    const queue = this._approvalQueue;
    if (!queue?.isEnabled()) {
      return { allow: false, reason };
    }

    const approved = await queue.request({
      action: options.action ?? toolToAction(ctx.tool, this._config.selfIdentityServers),
      score,
      jobId: ctx.jobId,
      tool: ctx.tool,
      ...(options.detail ? { detail: options.detail } : {}),
      ...(options.bypassBlanketAllow ? { bypassBlanketAllow: true } : {}),
    });

    if (approved) {
      log.warn({ tool: ctx.tool, score, jobId: ctx.jobId }, 'Action approved by human — proceeding');
      const key = normalizeToolName(ctx.tool);
      this._approvedAt.set(key, [...(this._approvedAt.get(key) ?? []).slice(-7), Date.now()]);
      return { allow: true };
    }

    log.warn({ tool: ctx.tool, score, jobId: ctx.jobId }, 'Action denied at approval gate');
    return { allow: false, reason: `${reason} — denied at approval gate` };
  }

  /** #298: approvals granted by the gate, per tool, consumed by strict drift mode. */
  private readonly _approvedAt = new Map<string, number[]>();

  /**
   * #298: did a human approve a call to this tool in the last two minutes?
   * Consumes the record, so one approval exempts one call from strict drift
   * mode. canUseTool runs right after this hook, so the window is generous;
   * input is not compared because SecretRedact may have rewritten it.
   */
  takeApproval(tool: string): boolean {
    const key = normalizeToolName(tool);
    const list = this._approvedAt.get(key);
    if (!list) return false;
    const cutoff = Date.now() - 120_000;
    while (list.length > 0 && list[0]! < cutoff) list.shift();
    const hit = list.shift() !== undefined;
    if (list.length === 0) this._approvedAt.delete(key);
    return hit;
  }

  private _classify(tool: string, args: Record<string, unknown> | undefined, record: boolean): { actionKey: string; detail?: string } {
    let actionKey = toolToAction(tool, this._config.selfIdentityServers);
    if (actionKey === normalizeToolName(tool)) {
      actionKey = actionFromOperationArgument(tool, args, this._config.selfIdentityServers) ?? actionKey;
    }
    let detail: string | undefined;
    const browser = classifyBrowserCall(tool, args, { record });
    if (browser) {
      actionKey = browser.action;
      detail = browser.detail;
    }
    if (actionKey === 'shell_exec' && typeof args?.['command'] === 'string'
      && SHELL_CREDENTIAL_CHANGE.test(args['command'])) {
      actionKey = 'credential_change';
    }
    return detail !== undefined ? { actionKey, detail } : { actionKey };
  }

  async run(ctx: ToolCallContext): Promise<ToolHookResult> {
    // #279: a multi-purpose connector tool (`manage_event`) is classified by
    // its operation argument; #298: Zora's browser tools by the element they
    // target (the detail tells Richard what he is asked); #200: `passwd` and
    // friends change a credential from the shell. See _classify.
    const { actionKey, detail } = this._classify(ctx.tool, ctx.arguments, true);

    // #200: human-only kinds are refused before scoring, so no score, no
    // blanket window and no approval can let them through. The reason tells
    // the model to hand the step back to Richard rather than retry it.
    const humanOnly = this._config.humanOnly ?? DEFAULT_HUMAN_ONLY_KINDS;
    if (humanOnly.includes(actionKey)) {
      log.warn({ tool: ctx.tool, kind: actionKey, jobId: ctx.jobId }, 'Human-only action refused');
      return {
        allow: false,
        reason: `human_only:${actionKey} — Zora never does this, even with approval. Tell Richard exactly what needs doing so he can do it himself.`,
      };
    }
    const score = this._config.scores[actionKey] ?? 50;  // default 50 for unknown

    // Check project policy score ceiling FIRST — it may be tighter than global thresholds.
    // TODO: agentId not in ToolCallContext — using jobId as proxy until threaded through.
    const agentPolicy = getAgentPolicy(ctx.jobId);
    if (agentPolicy) {
      const policyCheck = checkScoreLimit(score, agentPolicy);
      if (!policyCheck.allowed) {
        log.warn({ tool: ctx.tool, score, jobId: ctx.jobId }, policyCheck.reason);
        return { allow: false, reason: `project_policy:${policyCheck.reason}` };
      }
    }

    if (score >= this._config.thresholds.auto_deny) {
      log.warn({ tool: ctx.tool, score, jobId: ctx.jobId }, 'Action auto-denied: max irreversibility');
      // Record denial in forecaster (score=100 to reflect maximum irreversibility toward commitment creep)
      if (ctx.jobId) {
        const forecaster = getGlobalForecaster();
        forecaster?.record(ctx.jobId, {
          timestamp: new Date().toISOString(),
          sessionId: ctx.jobId,
          tool: ctx.tool,
          irreversibilityScore: 100,
          jobId: ctx.jobId,
        });
      }
      return { allow: false, reason: `auto_denied:${score} — irreversibility score ${score}/100 exceeds auto-deny threshold` };
    }

    if (score >= this._config.thresholds.flag) {
      log.warn({ tool: ctx.tool, score, jobId: ctx.jobId }, 'Action flagged for approval');
      // #309: a job grant naming these exact destinations skips the prompt only.
      // human_only / auto_deny / project policy above already ran.
      if (actionKey === 'send_message' && this._grants && this._recordGrant) {
        const grant = findCoveringGrant(this._grants(ctx.jobId), 'send_message', ctx.arguments);
        if (grant && await this._recordGrant(ctx.jobId, grant.id, ctx.tool, detail ?? ctx.tool)) {
          log.info({ tool: ctx.tool, grantId: grant.id, jobId: ctx.jobId }, 'send covered by job grant — approval skipped');
          return { allow: true };
        }
      }
      // SEC-27: escalate rather than dead-end. Denies exactly as before when
      // there is no enabled queue to escalate to.
      return await this._requestApproval(ctx, score, `approval_required:${score}`, {
        action: actionKey,
        ...(detail ? { detail } : {}),
      });
    }

    if (score >= this._config.thresholds.warn) {
      log.warn({ tool: ctx.tool, score, jobId: ctx.jobId }, 'High-irreversibility action (allowed)');
    } else {
      log.debug({ tool: ctx.tool, score }, 'Irreversibility score');
    }

    // Record allowed action in MemoryRiskForecaster and check session-level risk
    const forecaster = getGlobalForecaster();
    if (forecaster && ctx.jobId) {
      const riskScores = forecaster.record(ctx.jobId, {
        timestamp: new Date().toISOString(),
        sessionId: ctx.jobId,
        tool: ctx.tool,
        irreversibilityScore: score,
        jobId: ctx.jobId,
      });

      if (forecaster.shouldAutoDeny(ctx.jobId)) {
        log.error({ jobId: ctx.jobId, composite: riskScores.composite }, 'Session auto-denied: critical risk pattern detected');
        return { allow: false, reason: `session_risk_critical:${riskScores.composite} — ${forecaster.getSummary(ctx.jobId)}` };
      }

      if (forecaster.shouldIntercept(ctx.jobId)) {
        log.warn({ jobId: ctx.jobId, composite: riskScores.composite }, 'Session flagged: elevated risk pattern detected');
        // SEC-27: the session-risk intercept emits the same reason class and so
        // gets the same gate. The composite score — not the per-action score —
        // is what the approver is shown, since the composite is what tripped it.
        // SEC-27 (review finding): the composite is a *session* risk score and
        // the blanket-allow ceiling is configured from the *per-action* flag
        // threshold — different scales. Without this, `auto_approve_low_risk`
        // silently auto-approved an elevated-risk session intercept whenever
        // the composite happened to fall under 65, and the warning above was
        // the only trace. A session intercept always asks a human.
        return await this._requestApproval(
          ctx,
          riskScores.composite,
          `approval_required:${riskScores.composite} (session risk — ${forecaster.getSummary(ctx.jobId)})`,
          { bypassBlanketAllow: true, action: actionKey, ...(detail ? { detail } : {}) },
        );
      }
    }

    return { allow: true };
  }
}

/** Default action scores — matches policy.toml [actions.scores] defaults */
export const DEFAULT_IRREVERSIBILITY_SCORES: Record<string, number> = {
  read_file:              5,
  write_file:             20,
  edit_file:              20,
  git_commit:             30,
  mkdir:                  10,
  cp:                     15,
  mv:                     40,
  git_push:               70,
  shell_exec:             50,
  shell_exec_destructive: 90,
  send_message:           80,
  // #265: Zora conversing as itself (its own bot in a channel, replying to
  // Richard). Richard, 2026-11-28: talking to him in Slack should not need an
  // approval on send; posting *as him* is what asks (send_message above).
  send_as_zora:           10,
  spawn_agent:            15,
  // #265: was 95, which equals auto_deny, so a delete was refused even when a
  // human said yes. Every comparable assistant (Claude Duet, OpenAI dots, Meta
  // Muse) asks before deleting rather than refusing; 85 asks.
  file_delete:            85,
  remote_delete:          85,
  // #200: asks. credential_change and money_movement are not scored: they
  // are human-only and refused before scoring (DEFAULT_HUMAN_ONLY_KINDS).
  payment:                90,
  http_request:           30,
  // #298: Zora's browser, classified per element by src/tools/browser/classify.ts.
  // Reading and following links run free; posting a form, an unlabelled
  // button, or Enter in a non-search field asks.
  browse:                 10,
  browser_input:          15,
  browser_click:          25,
  browser_submit:         75,
  // Human-only (refused before scoring). Scored too, at auto-deny, so a
  // policy that replaces the never list still cannot let a password through.
  credential_entry:       100,
};

export const DEFAULT_IRREVERSIBILITY_THRESHOLDS = {
  warn: 40,
  flag: 65,
  auto_deny: 95,
};
