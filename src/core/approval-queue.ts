/**
 * ApprovalQueue — human-in-the-loop gate for high-risk tool calls.
 *
 * When IrreversibilityScorerHook returns reason="approval_required:{score}",
 * the orchestrator should call ApprovalQueue.request() before proceeding.
 * The queue sends a notification via the registered send-handler and waits
 * for a reply. Auto-denies after configurable timeout.
 */

import crypto from 'node:crypto';
import { createLogger } from '../utils/logger.js';
import { toolNameEquals } from '../security/tool-names.js';

const log = createLogger('approval-queue');

export type ApprovalDecision = 'allow' | 'deny' | 'allow-30m' | 'allow-session' | 'allow-rule';

/**
 * #308: a rule the requester derived from the action itself (never from reply
 * text). `allow-rule` approves this action and calls `apply()`, which adds the
 * rule to that job's grants. A request without a rule treats `allow-rule` as a
 * plain `allow` (once), so the reply can never widen anything.
 */
export interface ApprovalRule {
  /** One line the approver sees, e.g. `git push to origin: agent/foo`. */
  description: string;
  apply: () => void;
}

export interface ApprovalConfig {
  enabled: boolean;
  timeoutMs: number;          // default 1_800_000 (30 min) — #315
  retryAsApproval: boolean;   // reserved for future implementation
  retryWindowMs: number;      // reserved for future implementation
  /** Score ceiling for blanket-allow scopes (allow-30m / allow-session). Defaults to policy flag threshold. */
  flagThreshold?: number;
}

/** #315: what is remembered about a request that was denied without an answer. */
export interface ExpiredApproval {
  tool: string;
  detail?: string;
  endedAt: number;
  reason: 'timed out' | 'unanswerable';
}

const EXPIRED_KEEP = 50;
const EXPIRED_TTL_MS = 24 * 60 * 60 * 1000;

export interface PendingApproval {
  id: string;          // ZORA-XXXX token
  action: string;
  score: number;
  jobId: string;
  tool: string;
  /** #298: one line saying what will happen, e.g. `click "Place order" on www.example.com`. */
  detail?: string;
  rule?: ApprovalRule;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  expiresAt: number;
  createdAt: number;
}

/**
 * Delivers an approval request. #218: it may resolve to the number of approvers
 * actually reached; `0` (or a rejection) means nobody can answer, so the queue
 * denies at once rather than waiting out the timeout. `void` is accepted for
 * handlers that cannot count recipients (treated as delivered).
 */
/**
 * #298: a detail can quote a web page ("click \"<label>\""), and the page
 * chooses the label. One line, no markdown or mention syntax, bounded — so a
 * label cannot fake a second request, a token or a reply instruction.
 */
export function sanitizeDetail(detail: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = detail.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/[`*_~|<>[\]]/g, '')
    // Only the real token may look like one.
    .replace(/ZORA-[A-Z0-9]{4}/gi, 'ZORA-····')
    .replace(/\s+/g, ' ').trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}

/**
 * #327: the structured form of a question, for transports that can show it
 * as buttons (Slack Block Kit). `text` is always the full plain-text question
 * too, so a transport that can't show buttons loses nothing.
 */
export interface ApprovalPrompt {
  token: string;
  /** The question without the reply instructions (what a button UI shows). */
  body: string;
  /** One line saying how to answer by typing, shown under the buttons. */
  replyHint: string;
  /** The answers to offer, in order. Labels are fixed strings, never page text. */
  choices: Array<{ decision: ApprovalDecision; label: string; style?: 'primary' | 'danger' }>;
}

export type ApprovalSendFn = (message: string, prompt?: ApprovalPrompt) => Promise<void | number>;

/** #327: what is waiting, for a short reply that names no token. */
export interface PendingSummary {
  token: string;
  tool: string;
  detail?: string;
  /** The request offers a rule, so `allow-rule` adds it; otherwise allow-rule is once. */
  hasRule?: boolean;
}

/**
 * #327: a reply typed with one thumb (or dictated): "yes", "no",
 * "yes session", "yes F9T7". The words are a fixed list and anything else in
 * the message makes it not a short reply at all, so an ordinary sentence that
 * happens to start with "yes" goes to the pipeline as before.
 */
const YES_WORDS = new Set(['yes', 'y', 'yep', 'yeah', 'yup', 'ok', 'okay', 'k', 'sure', 'approve', 'approved',
  'allow', 'allowed', 'accept', 'go', 'do it', 'go ahead', 'confirm', 'confirmed', '👍', '✅']);
const NO_WORDS = new Set(['no', 'n', 'nope', 'nah', 'deny', 'denied', 'block', 'reject', 'cancel', "don't",
  'dont', 'decline', '👎', '❌', '🚫']);
// A Map, not an object literal: `SCOPE_WORDS["constructor"]` on a plain
// object returns Object's constructor, which would read as a decision.
const SCOPE_WORDS = new Map<string, ApprovalDecision>([
  ['once', 'allow'], ['session', 'allow-session'], ['always', 'allow-session'], ['job', 'allow-session'],
  ['30m', 'allow-30m'], ['30', 'allow-30m'], ['rule', 'allow-rule'],
]);

/**
 * #327: how a request's code is written in a reply. A four-letter suffix that
 * is also a reply word (`RULE` is a valid token and the allow-rule scope) is
 * written with its prefix, `zora-rule`, so the printed reply selects it.
 */
export function replyCode(token: string): string {
  const suffix = token.slice('ZORA-'.length);
  const word = suffix.toLowerCase();
  return SCOPE_WORDS.has(word) || FILLER_WORDS.has(word) || YES_WORDS.has(word) || NO_WORDS.has(word)
    ? `zora-${word}` : suffix;
}
const FILLER_WORDS = new Set(['please', 'pls', 'thanks', 'thank', 'you', 'thx', 'for', 'the', 'this', 'min', 'mins', 'minutes', 'to']);

export interface ShortReply {
  decision: ApprovalDecision;
  /** Full token (`ZORA-XXXX`) when the reply named one. */
  token?: string;
}

export function parseShortReply(text: string): ShortReply | null {
  const t = text.trim().toLowerCase().replace(/[.!?,]+$/g, '').replace(/\s+/g, ' ');
  if (!t || t.length > 60) return null;
  // Longest leading phrase wins, so "go ahead" is not read as "go" + "ahead".
  const lead = [...YES_WORDS, ...NO_WORDS]
    .filter((w) => t === w || t.startsWith(`${w} `))
    .sort((a, b) => b.length - a.length)[0];
  if (!lead) return null;
  const yes = YES_WORDS.has(lead);
  let decision: ApprovalDecision = yes ? 'allow' : 'deny';
  let token: string | undefined;
  for (const word of t.slice(lead.length).trim().split(' ').filter(Boolean)) {
    const scope = SCOPE_WORDS.get(word);
    if (scope) {
      // "no session" is still just no: a scope only ever widens a yes.
      if (yes) decision = scope;
      continue;
    }
    if (FILLER_WORDS.has(word)) continue;
    // Token alphabet as _generateToken: no 0, 1, I or O.
    const tok = /^(?:zora-)?([a-hj-np-z2-9]{4})$/.exec(word);
    if (tok && !token) {
      token = `ZORA-${tok[1]!.toUpperCase()}`;
      continue;
    }
    return null;
  }
  return token ? { decision, token } : { decision };
}

export class ApprovalQueue {
  private readonly _pending = new Map<string, PendingApproval>();
  /**
   * #315: requests that ended without an answer, kept so a late reply gets a
   * plain "that expired at 7:19 PM, ask me again" instead of falling through.
   * Bounded: the newest EXPIRED_KEEP entries, each for EXPIRED_TTL_MS.
   */
  private readonly _expired = new Map<string, ExpiredApproval>();
  private _sendFn: ApprovalSendFn | undefined;
  private _blanketAllowUntil = 0;         // epoch ms; 0 = no blanket; Number.MAX_SAFE_INTEGER = session
  private _blanketMaxScore = 0;           // max score covered by blanket
  private _blanketSessionScoped = false;  // true when allow-session set
  /**
   * #198: who a reply-created blanket covers. The approver saw one tool in one
   * job; the grant must not spill onto other tools or jobs. null = unscoped,
   * only for the config-driven setSessionBlanketAllow (auto_approve_low_risk).
   */
  private _blanketScope: { tool: string; jobId: string } | null = null;
  /**
   * #296: the config-driven low-risk blanket (steering.auto_approve_low_risk)
   * lives apart from reply-created grants, so an allow-30m / allow-session
   * reply can neither widen nor, on expiry, switch off configured behaviour.
   */
  private _configBlanketMaxScore = 0;     // 0 = not pre-activated

  private _blanketCovers(opts: { score: number; tool?: string; jobId?: string; bypassBlanketAllow?: boolean }): boolean {
    if (opts.bypassBlanketAllow) return false;
    if (opts.score < this._configBlanketMaxScore) return true;
    const active = this._blanketSessionScoped || Date.now() < this._blanketAllowUntil;
    if (!active || !(opts.score < this._blanketMaxScore)) return false;
    if (!this._blanketScope) return true;
    return Boolean(opts.tool) && toolNameEquals(opts.tool as string, this._blanketScope.tool) && opts.jobId === this._blanketScope.jobId;
  }

  constructor(private readonly _config: ApprovalConfig) {}

  /** Register the channel to send approval requests through */
  setSendHandler(fn: ApprovalSendFn): void {
    this._sendFn = fn;
  }

  /**
   * #218: the approver transport went away (e.g. the gateway stopped). Requests
   * already waiting can no longer be answered, so deny them now instead of
   * holding the job until the timeout. Fail closed; grants are untouched.
   */
  clearSendHandler(): void {
    this._sendFn = undefined;
    for (const entry of [...this._pending.values()]) {
      this._denyUnanswerable(entry, 'approver transport unavailable');
    }
  }

  /** Is the approval queue enabled? */
  isEnabled(): boolean {
    return this._config.enabled;
  }

  /**
   * #174: could request() with these arguments get an answer, rather than
   * auto-denying because no send handler is wired? Lets callers skip costly
   * work (LLM synthesis) whose result could only be discarded. It mirrors
   * request()'s own gates and never approves anything itself.
   */
  canDecide(opts: { score: number; tool?: string; jobId?: string; bypassBlanketAllow?: boolean }): boolean {
    if (!this._config.enabled) return false;
    if (this._blanketCovers(opts)) return true;
    return this._sendFn !== undefined;
  }

  /**
   * Request approval for a high-risk action.
   * Returns true if approved (or blanket-allowed), false if denied/timed out.
   */
  async request(opts: {
    action: string;
    score: number;
    jobId: string;
    tool: string;
    /**
     * #298: what the call will do, in words. Shown in the prompt after
     * sanitising: browser details carry page-controlled labels.
     */
    detail?: string;
    /** #308: rule offered to the approver as `allow-rule`; see ApprovalRule. */
    rule?: ApprovalRule;
    /**
     * SEC-27 (review finding): set when `score` is not a per-action
     * irreversibility score and so cannot be compared against the blanket
     * ceiling, which is configured from the per-action flag threshold.
     * Such a request always asks a human.
     */
    bypassBlanketAllow?: boolean;
  }): Promise<boolean> {
    // Check blanket allow window (session-scoped uses boolean to avoid Date(Infinity) crash)
    if (this._blanketCovers(opts)) {
      log.info({ tool: opts.tool, score: opts.score }, 'Action covered by blanket allow');
      return true;
    }

    if (!this._sendFn) {
      log.warn({ tool: opts.tool }, 'No send handler registered — auto-denying');
      return false;
    }

    return new Promise<boolean>((resolve) => {
      const id = this._generateToken();
      // Timer stored on entry so handleReply can cancel it — prevents double-resolution
      const timer = setTimeout(() => {
        const timedOut = this._pending.get(id);
        if (timedOut) {
          log.warn({ id, tool: opts.tool }, 'Approval request timed out — auto-denying');
          this._pending.delete(id);
          this._rememberExpired(timedOut, 'timed out');
          resolve(false);
        }
      }, this._config.timeoutMs);
      // Allow GC/process exit — don't hold the event loop open just for a timeout
      if (timer.unref) timer.unref();

      const entry: PendingApproval = {
        id,
        action: opts.action,
        score: opts.score,
        jobId: opts.jobId,
        tool: opts.tool,
        ...(opts.detail ? { detail: sanitizeDetail(opts.detail) } : {}),
        ...(opts.rule ? { rule: { description: sanitizeDetail(opts.rule.description), apply: opts.rule.apply } } : {}),
        resolve,
        timer,
        expiresAt: Date.now() + this._config.timeoutMs,
        createdAt: Date.now(),
      };
      this._pending.set(id, entry);
      this._sendApprovalRequest(entry).then((reached) => {
        // #218: a send that reached no approver can never be answered.
        if (reached === 0) this._denyUnanswerable(entry, 'no approver reachable');
      }).catch(err => {
        log.error({ errName: err instanceof Error ? err.name : typeof err }, 'Failed to send approval request');
        this._denyUnanswerable(entry, 'approval request could not be delivered');
      });
    });
  }

  /** #218: resolve a pending request as denied immediately (idempotent). */
  private _denyUnanswerable(entry: PendingApproval, reason: string): void {
    if (this._pending.get(entry.id) !== entry) return;
    clearTimeout(entry.timer);
    this._pending.delete(entry.id);
    this._rememberExpired(entry, 'unanswerable');
    log.warn({ id: entry.id, tool: entry.tool, reason }, 'Approval request unanswerable — denying');
    entry.resolve(false);
  }

  private _rememberExpired(entry: PendingApproval, reason: ExpiredApproval['reason']): void {
    this._expired.set(entry.id, {
      tool: entry.tool,
      ...(entry.detail ? { detail: entry.detail } : {}),
      endedAt: Date.now(),
      reason,
    });
    while (this._expired.size > EXPIRED_KEEP) {
      const oldest = this._expired.keys().next().value;
      if (oldest === undefined) break;
      this._expired.delete(oldest);
    }
  }

  /**
   * #315: if `token` named a request that ended unanswered in the last day,
   * say what it was and when it ended; otherwise undefined.
   */
  describeExpired(token: string): ExpiredApproval | undefined {
    const e = this._expired.get(token.toUpperCase());
    if (!e) return undefined;
    if (Date.now() - e.endedAt > EXPIRED_TTL_MS) {
      this._expired.delete(token.toUpperCase());
      return undefined;
    }
    return e;
  }

  /**
   * #315: does this message *try* to answer an approval, even if it does not
   * parse? Such a message is the approval machinery's to answer: it must never
   * reach the model, which would read it as a stranger asking for permissions.
   */
  looksLikeApprovalReply(text: string): boolean {
    return /^\/?approve\s+ZORA-[A-Z0-9]{4}\b/i.test(text.trim());
  }

  /**
   * Handle an approval reply from the user (called by channel handler).
   * token = "ZORA-XXXX", decision = "allow" | "deny" | "allow-30m" | "allow-session"
   */
  handleReply(token: string, decision: ApprovalDecision): boolean {
    const entry = this._pending.get(token);
    if (!entry) {
      log.warn({ token }, 'Unknown or expired approval token');
      return false;
    }
    // Cancel the timeout first to prevent double-resolution
    clearTimeout(entry.timer);
    this._pending.delete(token);

    // Blanket threshold: score must be below the configured flag threshold to qualify
    const blanketMaxScore = this.blanketCeiling();
    switch (decision) {
      case 'allow-rule': {
        if (entry.rule) {
          try {
            entry.rule.apply();
            log.warn({ tool: entry.tool, jobId: entry.jobId, rule: entry.rule.description }, 'Approval rule added to job grants');
          } catch (err) {
            log.error({ errName: err instanceof Error ? err.name : typeof err }, 'Approval rule could not be applied — approved once only');
          }
        }
        break;
      }
      case 'allow-30m': {
        this._blanketAllowUntil = Date.now() + 30 * 60 * 1000;
        this._blanketMaxScore = blanketMaxScore;
        this._blanketSessionScoped = false;
        this._blanketScope = { tool: entry.tool, jobId: entry.jobId };
        log.info({ until: new Date(this._blanketAllowUntil).toISOString() }, 'Blanket allow (30m) set');
        break;
      }
      case 'allow-session':
        this._blanketSessionScoped = true;
        this._blanketMaxScore = blanketMaxScore;
        this._blanketScope = { tool: entry.tool, jobId: entry.jobId };
        log.warn({ maxScore: blanketMaxScore, tool: entry.tool }, 'Blanket allow-session set — covers only this tool in this job, below the threshold');
        break;
    }

    const approved = decision !== 'deny';
    log.info({ token, decision, approved }, 'Approval resolved');
    entry.resolve(approved);
    return true;
  }

  /**
   * Pre-activate a session-scoped blanket allow for actions scoring below maxScore.
   * Used by steering.auto_approve_low_risk — all low-risk actions are auto-approved
   * for the duration of the process without requiring an interactive approval reply.
   */
  setSessionBlanketAllow(maxScore: number): void {
    if (!Number.isFinite(maxScore) || maxScore < 0) {
      log.warn({ maxScore }, 'setSessionBlanketAllow: invalid maxScore — blanket allow not activated');
      return;
    }
    this._configBlanketMaxScore = maxScore;
    log.info({ maxScore }, 'auto_approve_low_risk: session blanket allow pre-activated');
  }

  /** Check for pending approvals (for status display) */
  getPendingCount(): number {
    return this._pending.size;
  }

  /**
   * Parse "approve ZORA-XXXX allow" style messages. Returns null if not an approval command.
   *
   * #265: the leading slash is optional. Slack treats a DM that starts with
   * `/` as a slash command and refuses to send an unregistered one, so a
   * `/approve` reply to Zora's Slack DM never arrived. The match is anchored
   * at both ends: without the end anchor `allow-30m` matched as plain `allow`,
   * because the alternation tried `allow` first.
   *
   * #315: the prompt prints each choice as `approve ZORA-X allow — approve
   * once`, and Richard replied by copying the whole line. The decision must
   * still end at a word boundary, but it may be followed by a dash (em, en or
   * hyphen) and the description. Anything else after it still does not parse.
   */
  parseApprovalCommand(text: string): { token: string; decision: ApprovalDecision } | null {
    const match = /^\/?approve\s+(ZORA-[A-Z0-9]{4})\s+(allow-rule|allow-30m|allow-session|allow|deny)(?:\s+[—–-]+\s.*)?\s*$/is.exec(text.trim());
    if (!match) return null;
    return {
      token: match[1]!.toUpperCase(),
      decision: match[2]!.toLowerCase() as ApprovalDecision,
    };
  }

  /**
   * #327 review: when the most recent request that ended unanswered (timed
   * out or undeliverable) ended, or undefined if none in the window. A bare
   * "yes" typed for that one must not land on whatever is waiting now.
   */
  lastUnansweredEndSince(windowMs: number): number | undefined {
    let latest: number | undefined;
    const cutoff = Date.now() - windowMs;
    for (const e of this._expired.values()) {
      if (e.endedAt >= cutoff && (latest === undefined || e.endedAt > latest)) latest = e.endedAt;
    }
    return latest;
  }

  /** #327 review: the token of that most recent unanswered request. */
  lastUnansweredToken(windowMs: number): string | undefined {
    let latest: { token: string; at: number } | undefined;
    const cutoff = Date.now() - windowMs;
    for (const [token, e] of this._expired) {
      if (e.endedAt >= cutoff && (!latest || e.endedAt >= latest.at)) latest = { token, at: e.endedAt };
    }
    return latest?.token;
  }

  /** #327: the score later uses must stay below for allow-30m / allow-session to cover them. */
  blanketCeiling(): number {
    return this._config.flagThreshold ?? 80;
  }

  /** #327: the requests still waiting, oldest first. */
  listPending(): PendingSummary[] {
    return [...this._pending.values()]
      .sort((x, y) => x.createdAt - y.createdAt)
      .map((e) => ({ token: e.id, tool: e.tool, ...(e.detail ? { detail: e.detail } : {}), ...(e.rule ? { hasRule: true } : {}) }));
  }

  /**
   * #327: the question, built once for every transport. Richard answers from
   * his phone, often driving, so the plain-text form leads with what will
   * happen and asks for a one-word reply; Slack shows the same body with
   * buttons. The token stays in the body: it names the request in a "yes
   * F9T7" reply when several are waiting, and in the audit trail.
   */
  buildPrompt(entry: PendingApproval): { text: string; prompt: ApprovalPrompt } {
    const timeoutMin = Math.round(this._config.timeoutMs / 60_000);
    const short = replyCode(entry.id);
    // #327 review: allow-30m / allow-session cover later uses only *below*
    // the blanket ceiling (#198, SEC-27); say so rather than promise more.
    const ceiling = this.blanketCeiling();
    // The `What:` and `Token: \`…\`` labels are relied on by the security
    // tests that prove a page label cannot add lines or fake a token (#298).
    const body =
      `⚠️ *Zora needs your OK*\n` +
      `What: ${entry.detail ?? `use ${entry.tool}`}\n` +
      `Tool: \`${entry.tool}\` · Risk ${entry.score}/100 (${this._riskLabel(entry.score)}) · Task: \`${entry.action}\`\n` +
      `Job: \`${entry.jobId}\` · Token: \`${entry.id}\`` +
      (entry.rule ? `\nRule on offer: ${entry.rule.description}` : '');
    const expires = `Expires at ${formatClock(entry.expiresAt)} (${timeoutMin} minutes).`;
    const replyHint =
      `Reply *yes* to allow once, *no* to block, or *yes session* to also allow this tool's lower-risk uses (under ${ceiling}) for the rest of the job` +
      (entry.rule ? `, or *yes rule* to allow this and later matching actions` : '') +
      `. If several are waiting, add the code: *yes ${short}*. ${expires}`;
    const choices: ApprovalPrompt['choices'] = [
      { decision: 'allow', label: 'Allow once', style: 'primary' },
      ...(entry.rule ? [{ decision: 'allow-rule' as const, label: 'Allow + rule' }] : []),
      { decision: 'allow-session', label: `Allow + job (risk < ${ceiling})` },
      { decision: 'deny', label: 'Deny', style: 'danger' as const },
    ];
    return {
      // #265: the full form (`approve ZORA-X allow`) still parses, slash
      // optional; it is no longer printed because nobody should have to type it.
      text: `${body}\n\n${replyHint}`,
      prompt: { token: entry.id, body, replyHint, choices },
    };
  }

  private async _sendApprovalRequest(entry: PendingApproval): Promise<void | number> {
    const { text, prompt } = this.buildPrompt(entry);
    return this._sendFn!(text, prompt);
  }

  private _riskLabel(score: number): string {
    if (score >= 90) return 'critical';
    if (score >= 70) return 'high';
    if (score >= 50) return 'medium';
    return 'low';
  }

  private _generateToken(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const maxAttempts = 10;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // Use crypto.randomBytes for unpredictable tokens — these are one-time auth codes
      const bytes = crypto.randomBytes(4);
      let token = 'ZORA-';
      for (let i = 0; i < 4; i++) {
        token += chars[bytes[i]! % chars.length];
      }
      if (!this._pending.has(token)) {
        return token;
      }
    }
    throw new Error('Failed to generate unique approval token after 10 attempts');
  }
}

export const DEFAULT_APPROVAL_CONFIG: ApprovalConfig = {
  // #265: on by default. Off meant every action at or above the flag threshold
  // was a flat deny with no way for anyone to say yes, which is stricter than
  // asking, not safer. Turning it on loosens nothing by itself: with no
  // approver transport connected, request() still denies at once (#218), and
  // a timeout or a `deny` reply still denies. `[approval] enabled = false`
  // restores the old flat deny.
  enabled: true,
  // #315: 30 minutes. Five was too short for someone not watching Slack:
  // Richard answered two hours later. The job waits, not the daemon.
  timeoutMs: 1_800_000,
  retryAsApproval: true,
  retryWindowMs: 60_000,
};

/**
 * SEC-27: builds an ApprovalConfig from the raw `[approval]` config block.
 *
 * `approval` has no entry in the typed config, so reading it means casting
 * through `Record<string, unknown>` — which is exactly the kind of parsing that
 * gets copied to a second call site and drifts. It lived in `cli/daemon.ts`,
 * and the daemon was the only place that built a queue at all: on the
 * `zora-agent ask` path there was no ApprovalQueue, so every action over the
 * flag threshold was denied outright with no way to approve it. Same shape as
 * SEC-29 — a mechanism each caller configures for itself, so some caller
 * eventually doesn't. `Orchestrator.boot()` now calls this too, which is what
 * gives both entry points the same gate.
 */
export function approvalConfigFrom(raw: unknown): ApprovalConfig {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_APPROVAL_CONFIG };
  const block = raw as Record<string, unknown>;

  // SEC-27 (review finding): `setTimeout` clamps a delay above 2^31-1 ms to 1,
  // so an over-large timeout_s fires the auto-deny timer immediately and every
  // approval request is refused at once — the same failure the `0` case is
  // rejected for, reached from the opposite end. Both fall back to the default.
  const MAX_TIMEOUT_MS = 2_147_483_647;
  const timeoutSeconds = block['timeout_s'];
  const seconds = typeof timeoutSeconds === 'number'
    && Number.isFinite(timeoutSeconds)
    && timeoutSeconds > 0
    && timeoutSeconds * 1000 <= MAX_TIMEOUT_MS
    ? timeoutSeconds
    : DEFAULT_APPROVAL_CONFIG.timeoutMs / 1000;

  return {
    ...DEFAULT_APPROVAL_CONFIG,
    // #265: only an explicit `false` turns the gate off.
    enabled: block['enabled'] !== false,
    timeoutMs: seconds * 1000,
  };
}

/** #315: a wall-clock time in the daemon's own time zone, e.g. "7:19 PM". */
export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}
