/**
 * IChannelAdapter — Abstract interface for Zora communication channels.
 *
 * All external integrations (Signal, Telegram, Slack, etc.) implement this
 * to participate in the secure ChannelManager pipeline.
 */

import { ChannelIdentity, ChannelMessage } from '../types/channel.js';
import type { ApprovalPrompt } from '../core/approval-queue.js';
import type { ReplyCard } from './cards/card-schema.js';

/**
 * #327: a button press on an approval question. `fromId` is the presser's
 * platform user ID as the platform's interaction event reports it, never
 * anything taken from message text.
 */
export interface ApprovalAction {
  fromId: string;
  /** "direct" for a DM, else the platform channel ID — as ChannelMessage. */
  channelId: string;
  token: string;
  decision: string;
}

export interface SendOptions {
  /** Original message ID for quoting/replying (used by Telegram and other platforms) */
  quoteMessageId?: string;
  /** Original message timestamp for quoting (used by Signal group replies) */
  quoteTimestamp?: number;
  /** Author identifier for the quoted message (phone or UUID) */
  quoteAuthor?: string;
}

export interface IChannelAdapter {
  /**
   * Unique name for this adapter instance (e.g. "signal", "telegram").
   */
  readonly name: string;

  /**
   * Start the adapter (connect to daemon, start polling, etc.)
   */
  start(): Promise<void>;

  /**
   * Gracefully stop the adapter.
   */
  stop(): Promise<void>;

  /**
   * Register the message handler called for every inbound message.
   * Only one handler is supported per adapter.
   */
  onMessage(handler: (msg: ChannelMessage) => Promise<void>): void;

  /**
   * Send a response message back to the channel.
   *
   * @param to - Recipient identity
   * @param channelId - Target channel ("direct" or group ID)
   * @param content - Text response
   * @param options - Optional quoting context
   */
  send(
    to: ChannelIdentity,
    channelId: string,
    content: string,
    options?: SendOptions
  ): Promise<void>;

  /**
   * Accept an inbound webhook delivery — INVARIANT-10.
   *
   * Optional: an adapter that receives by polling or over a local intake
   * process (SignalAdapter) has no webhook path, and omitting this is what
   * makes `WebhookServer` answer 501 for it rather than inventing one.
   *
   * `WebhookServer` calls this only after the platform's signature validator
   * has authenticated the request, so an implementation may treat the payload
   * as coming from the platform. It must still not trust the *content*: that
   * proves the sender, not the sender's intent, and inbound text stays subject
   * to the ChannelManager quarantine pipeline (INVARIANT-9).
   *
   * Takes and returns Fetch types because the chat SDK's webhook handlers do;
   * the returned status is relayed to the platform, which is what drives retry.
   */
  handleWebhook?(request: Request): Promise<Response>;

  /**
   * #329: send a reply laid out as a card. Optional: only an adapter with it
   * offers the model the `show_card` tool. `text` is the model's reply text
   * (possibly empty); the adapter shows it with the card and uses it for the
   * notification. Routing and threading are as `send()`.
   */
  sendCard?(
    to: ChannelIdentity,
    channelId: string,
    text: string,
    card: ReplyCard,
    options?: SendOptions,
  ): Promise<void>;

  /**
   * #327: send an approval question with buttons. Optional: an adapter
   * without it gets the plain-text question through `send()`, answered by a
   * typed reply. `text` is the full plain-text question, for notifications and
   * clients that can't show buttons.
   */
  sendApprovalPrompt?(to: ChannelIdentity, prompt: ApprovalPrompt, text: string): Promise<void>;

  /**
   * #327: register the handler for approval button presses. It resolves to the
   * line the adapter shows in place of the buttons. Only adapters that
   * implement `sendApprovalPrompt` need this.
   */
  onApprovalAction?(handler: (action: ApprovalAction) => Promise<string>): void;
}
