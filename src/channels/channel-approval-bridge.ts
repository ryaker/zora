/**
 * ChannelApprovalBridge — carries ApprovalQueue questions and answers over the
 * ChannelManager adapters (Slack, Signal, Telegram) — #265.
 *
 * Before this, the only approval transport was the Telegram *steering*
 * gateway, and the daemon skips that gateway whenever `channel-policy.toml`
 * exists. So on the multi-channel setup (Slack, Signal) nothing registered a
 * send handler, and every action that should have asked was denied at once
 * (#218). Richard asked for approvals to reach him where he already talks to
 * Zora.
 *
 * Security shape:
 *  - Questions go only to approvers, by direct message.
 *  - An answer is accepted only from an approver, and only after the sender
 *    has passed the channel policy gate (ChannelManager calls `tryHandle()`
 *    after `canIntake()`), so both the platform identity and Zora's own
 *    allowlist vouch for it.
 *  - The answer is parsed by a fixed regex (`ApprovalQueue.parseApprovalCommand`)
 *    and never reaches an LLM, so it does not need the quarantine step: there
 *    is no model to inject into. Anything that is not exactly an approval
 *    command falls through to the normal pipeline untouched.
 *  - Team mailbox adapters never carry approvals: a mailbox is a third party,
 *    not a human approver.
 *  - Fail closed: no approver reachable means the send handler reports 0
 *    deliveries and the queue denies at once.
 *
 * #327: approving must not need typing. Richard answers from his phone, often
 * driving, and copying a token out of a Slack message is not a security
 * property, only friction. Two ways in now, each keeping the properties that
 * matter (only an approver can answer, an answer applies to one pending
 * request, and nothing an LLM reads or writes can answer):
 *  - Buttons, where the adapter can show them (Slack). A button press arrives
 *    as a platform interaction event over the adapter's authenticated
 *    connection, carrying the presser's platform user ID; it cannot be
 *    produced by posting a message, so text injected anywhere cannot press it.
 *    `handleAction()` checks the presser against the approver list and the
 *    token against the pending requests.
 *  - A one-word reply ("yes", "no", "yes session") in a direct message from an
 *    approver, parsed by a fixed word list (`parseShortReply`). It is only
 *    taken as an answer when something is actually waiting; with several
 *    waiting it must name one ("yes F9T7"), and the confirmation says what was
 *    approved. With nothing waiting, "yes" is ordinary chat and goes on to the
 *    pipeline.
 */
import { formatClock, parseShortReply, replyCode, type ApprovalDecision, type ApprovalPrompt, type ApprovalQueue, type PendingSummary } from '../core/approval-queue.js';
import type { ChannelMessage, ChannelIdentity } from '../types/channel.js';
import type { IChannelAdapter } from './channel-adapter.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('channel-approval-bridge');

export interface ApproverIdentity {
  /** Adapter name, e.g. "slack", "signal", "telegram". */
  adapter: string;
  /** Platform identity the adapter reports as `from.phoneNumber`. */
  id: string;
}

/** Adapters that may carry approvals. A team mailbox is never an approver. */
function isHumanAdapter(name: string): boolean {
  return name !== 'team' && !name.startsWith('team:');
}

/**
 * Parse `[approval] approvers = ["slack:U0123", "signal:+14155551234"]`.
 * Entries that are not `<adapter>:<id>` strings are dropped with a warning
 * rather than guessed at.
 */
export function parseApprovers(raw: unknown): ApproverIdentity[] {
  if (!Array.isArray(raw)) return [];
  const out: ApproverIdentity[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      log.warn({ entryType: typeof entry }, 'approval.approvers entry is not a string — ignoring');
      continue;
    }
    const idx = entry.indexOf(':');
    const adapter = idx > 0 ? entry.slice(0, idx).trim().toLowerCase() : '';
    const id = idx > 0 ? entry.slice(idx + 1).trim() : '';
    if (!adapter || !id || !isHumanAdapter(adapter)) {
      log.warn({ entry }, 'approval.approvers entry must look like "slack:U0123" — ignoring');
      continue;
    }
    out.push({ adapter, id });
  }
  return out;
}

/**
 * #327 review: how long after a request expires unanswered a bare "yes" is
 * treated as possibly meant for it. Matches the 10 minutes a late reply
 * plausibly trails a prompt by; a named code ("yes F9T7") is never affected.
 */
const RECENT_EXPIRY_MS = 10 * 60 * 1000;

const DECISIONS: readonly ApprovalDecision[] = ['allow', 'deny', 'allow-30m', 'allow-session', 'allow-rule'];
function isDecision(value: string): value is ApprovalDecision {
  return (DECISIONS as readonly string[]).includes(value);
}

export class ChannelApprovalBridge {
  private readonly _approvers: ApproverIdentity[];

  constructor(
    private readonly _queue: ApprovalQueue,
    approvers: ApproverIdentity[],
    private readonly _adapters: () => IChannelAdapter[],
  ) {
    this._approvers = approvers.filter((a) => isHumanAdapter(a.adapter));
  }

  get approverCount(): number {
    return this._approvers.length;
  }

  /** Register this bridge as the queue's transport. */
  attach(): void {
    this._queue.setSendHandler((message, prompt) => this._broadcast(message, prompt));
    log.info({ approvers: this._approvers.length }, 'ApprovalQueue wired to channel adapters');
  }

  /** Detach on shutdown: pending requests are denied (#218). */
  detach(): void {
    this._queue.clearSendHandler();
  }

  isApprover(adapterName: string, senderId: string): boolean {
    return this._approvers.some((a) => a.adapter === adapterName && a.id === senderId);
  }

  /**
   * Called by ChannelManager after the policy gate. Returns true when the
   * message was an approval command and has been consumed (answered or
   * refused); false means "not mine, run the normal pipeline".
   */
  async tryHandle(adapter: IChannelAdapter, msg: ChannelMessage): Promise<{ consumed: boolean; accepted?: boolean }> {
    const cmd = this._queue.parseApprovalCommand(msg.content);
    // #315: anything that tries to answer an approval is ours, parsed or not.
    // Before, a reply the parser rejected went to the model, which read it as
    // a stranger asking for permissions and refused at length.
    if (!cmd && !this._queue.looksLikeApprovalReply(msg.content)) {
      return this._tryShortReply(adapter, msg);
    }

    if (!this.isApprover(adapter.name, msg.from.phoneNumber)) {
      log.warn({ adapter: adapter.name, sender: msg.from.phoneNumber }, 'Approval reply from a non-approver — refused');
      await this._safeSend(adapter, msg.from, msg.channelId, '⛔ You are not an approver for this Zora.');
      return { consumed: true, accepted: false };
    }

    if (!cmd) {
      await this._safeSend(adapter, msg.from, msg.channelId,
        'I couldn\'t read that approval. Reply with `approve ZORA-XXXX` and then one of `allow`, `allow-30m`, `allow-session` or `deny`.');
      return { consumed: true, accepted: false };
    }

    const target = this._queue.listPending().find((p) => p.token === cmd.token);
    const resolved = this._queue.handleReply(cmd.token, cmd.decision);
    await this._safeSend(adapter, msg.from, msg.channelId,
      resolved && target ? this.outcomeText(target, cmd.decision) : this._notOpen(cmd.token));
    return { consumed: true, accepted: resolved };
  }

  /**
   * #327: "yes" / "no" / "yes session" / "yes F9T7" from an approver, in a
   * direct message, while something is waiting. Anything else is not ours.
   */
  private async _tryShortReply(adapter: IChannelAdapter, msg: ChannelMessage): Promise<{ consumed: boolean; accepted?: boolean }> {
    // A group channel is a conversation with other people in it; a bare
    // "yes" there is not addressed to the approval prompt, which only ever
    // goes by direct message.
    if (msg.channelType !== 'direct') return { consumed: false };
    if (!this.isApprover(adapter.name, msg.from.phoneNumber)) return { consumed: false };
    const reply = parseShortReply(msg.content);
    if (!reply) return { consumed: false };
    const pending = this._queue.listPending();
    if (pending.length === 0) return { consumed: false };

    let target: PendingSummary | undefined;
    if (reply.token) {
      target = pending.find((p) => p.token === reply.token);
      if (!target) {
        await this._safeSend(adapter, msg.from, msg.channelId,
          `${this._notOpen(reply.token)}\n${this._waitingList(pending)}`);
        return { consumed: true, accepted: false };
      }
    } else if (pending.length === 1 && (reply.decision === 'deny' || !this._recentlyExpired())) {
      target = pending[0];
    } else if (pending.length === 1) {
      // #327 review: a request just expired unanswered, so this "yes" may be
      // for that one, typed late, rather than for the newer one Richard may
      // not have seen yet. Ask for the code instead of guessing. A bare "no"
      // still resolves: blocking the wrong request is safe, approving is not.
      const e = this._queue.describeExpired(this._lastExpiredToken() ?? '');
      const lead = e ? `An earlier request (${e.detail ?? e.tool}) expired at ${formatClock(e.endedAt)}, so I won't guess which one you mean.` : 'An earlier request just expired, so I won\'t guess which one you mean.';
      await this._safeSend(adapter, msg.from, msg.channelId, `${lead} Ask me again for that one.\n${this._waitingList(pending)}`);
      return { consumed: true, accepted: false };
    } else {
      await this._safeSend(adapter, msg.from, msg.channelId,
        `${pending.length} requests are waiting, so tell me which one.\n${this._waitingList(pending)}`);
      return { consumed: true, accepted: false };
    }

    const resolved = this._queue.handleReply(target!.token, reply.decision);
    await this._safeSend(adapter, msg.from, msg.channelId,
      resolved ? this.outcomeText(target!, reply.decision) : this._notOpen(target!.token));
    return { consumed: true, accepted: resolved };
  }

  /**
   * #327: a button press from an adapter that shows the question with
   * buttons. The adapter supplies the presser's platform ID from the
   * interaction event itself; ChannelManager has already run the policy gate.
   * Returns the line the adapter shows in place of the buttons.
   */
  async handleAction(adapterName: string, presserId: string, token: string, decision: string): Promise<{ accepted: boolean; text: string }> {
    if (!this.isApprover(adapterName, presserId)) {
      log.warn({ adapter: adapterName, sender: presserId }, 'Approval button from a non-approver — refused');
      return { accepted: false, text: '⛔ You are not an approver for this Zora.' };
    }
    if (!isDecision(decision)) {
      log.warn({ adapter: adapterName, decision }, 'Approval button with an unknown decision — refused');
      return { accepted: false, text: '⚠️ I didn\'t recognise that button. Nothing was approved.' };
    }
    const target = this._queue.listPending().find((p) => p.token === token);
    if (!target || !this._queue.handleReply(token, decision)) {
      return { accepted: false, text: this._notOpen(token) };
    }
    return { accepted: true, text: this.outcomeText(target, decision) };
  }

  /** #327: say what was approved, in words, so a wrong "yes" is visible at once. */
  outcomeText(target: PendingSummary, decision: ApprovalDecision): string {
    const what = target.detail ?? target.tool;
    switch (decision) {
      case 'deny': return `🚫 Blocked: ${what} (${target.token})`;
      case 'allow-session': return `✅ Allowed: ${what} (${target.token}). Later uses of ${target.tool} in this job under risk ${this._queue.blanketCeiling()} won't ask again.`;
      case 'allow-30m': return `✅ Allowed: ${what} (${target.token}). For 30 minutes, later uses of ${target.tool} in this job under risk ${this._queue.blanketCeiling()} won't ask again.`;
      // #327 review: a request without a rule treats allow-rule as once (#308).
      case 'allow-rule': return target.hasRule
        ? `✅ Allowed, with its rule: ${what} (${target.token})`
        : `✅ Allowed once: ${what} (${target.token})`;
      default: return `✅ Allowed once: ${what} (${target.token})`;
    }
  }

  private _recentlyExpired(): boolean {
    return this._queue.lastUnansweredEndSince(RECENT_EXPIRY_MS) !== undefined;
  }

  private _lastExpiredToken(): string | undefined {
    return this._queue.lastUnansweredToken(RECENT_EXPIRY_MS);
  }

  private _waitingList(pending: PendingSummary[]): string {
    const lines = pending.slice(0, 5).map((p) => `• *yes ${replyCode(p.token)}* for ${p.detail ?? p.tool}`);
    return `Waiting:\n${lines.join('\n')}`;
  }

  /** #315: a short, plain answer for a token that is no longer waiting. */
  private _notOpen(token: string): string {
    const e = this._queue.describeExpired(token);
    if (!e) return `⚠️ ${token} isn't a request I'm waiting on. If you still want it done, ask me again.`;
    const what = e.detail ? `${e.tool} (${e.detail})` : e.tool;
    const why = e.reason === 'timed out' ? 'expired unanswered' : 'was denied because no approver could be reached';
    return `⚠️ ${token} for ${what} ${why} at ${formatClock(e.endedAt)}, so I didn't do it. Ask me again and I'll ask you again.`;
  }

  private async _broadcast(message: string, prompt?: ApprovalPrompt): Promise<number> {
    const adapters = new Map(this._adapters().filter((a) => isHumanAdapter(a.name)).map((a) => [a.name, a]));
    let delivered = 0;
    for (const approver of this._approvers) {
      const adapter = adapters.get(approver.adapter);
      if (!adapter) continue;
      const to: ChannelIdentity = { type: approver.adapter, phoneNumber: approver.id, isLinkedDevice: false };
      // #327: with buttons where the adapter can show them.
      const ok = prompt && adapter.sendApprovalPrompt
        ? await this._safeSendPrompt(adapter, to, prompt, message)
        : await this._safeSend(adapter, to, 'direct', message);
      if (ok) delivered++;
    }
    if (delivered === 0) log.warn('No approver reachable on any channel — the request will be denied');
    return delivered;
  }

  private async _safeSendPrompt(adapter: IChannelAdapter, to: ChannelIdentity, prompt: ApprovalPrompt, text: string): Promise<boolean> {
    try {
      await adapter.sendApprovalPrompt!(to, prompt, text);
      return true;
    } catch (err) {
      log.warn({ adapter: adapter.name, errName: err instanceof Error ? err.name : typeof err }, 'Approval prompt with buttons failed — sending as text');
      return this._safeSend(adapter, to, 'direct', text);
    }
  }

  private async _safeSend(adapter: IChannelAdapter, to: ChannelIdentity, channelId: string, text: string): Promise<boolean> {
    try {
      await adapter.send(to, channelId, text);
      return true;
    } catch (err) {
      log.warn({ adapter: adapter.name, errName: err instanceof Error ? err.name : typeof err }, 'Approval message send failed');
      return false;
    }
  }
}
