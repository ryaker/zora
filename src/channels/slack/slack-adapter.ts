/**
 * SlackAdapter — Slack implementation of IChannelAdapter over Socket Mode.
 *
 * Socket Mode is an outbound WebSocket, so Zora needs no public URL and no
 * webhook route (INVARIANT-10 does not apply: there is no inbound HTTP to
 * authenticate; the connection itself is authenticated by the app token).
 *
 * Every inbound message ends in the same handler as Signal/Telegram, so
 * identity resolution, the policy gate and CaMeL quarantine (INVARIANT-9) all
 * apply. This adapter only translates; it decides nothing about trust.
 *
 * Which events are answered:
 *  - DMs (`message` with channel_type "im")           → channelId "direct"
 *  - channel mentions (`app_mention`)                 → channelId = Slack channel ID
 *  - #306: replies in a thread Zora has answered in   → same, no mention needed
 *    (needs the `message.channels` event; without it only mentions arrive)
 * Other channel chatter is ignored on purpose: Zora acts on what it is
 * addressed with. When a thread reply also mentions Zora, `message` and
 * `app_mention` both fire; the seen-set below runs it once.
 *
 * #327: approval questions carry Block Kit buttons (Allow once / Allow for
 * this job / Deny). A press arrives as an `interactive` envelope on the same
 * Socket Mode connection; the presser is `body.user.id` as Slack reports it.
 * This needs Interactivity turned on in the Slack app settings (no request
 * URL under Socket Mode). Without it Slack refuses the press on the client,
 * and a typed "yes" / "no" still works.
 *
 * #329: a reply can carry a card (`sendCard`), rendered to Block Kit from
 * Zora's small card catalog; see src/channels/cards/.
 *
 * #338: images uploaded with a message (screenshots, photos) are passed on as
 * `fetchImages`, fetched only if the ChannelManager decides the sender's words
 * reach Zora. Downloading needs the bot token with the `files:read` scope; the
 * token is sent only to Slack's own file hosts.
 *
 * Credentials (bot token xoxb-…, app token xapp-…) are never read here; the
 * caller passes them in. Under OneCLI they are placeholders and the gateway
 * injects the real tokens; if HTTPS_PROXY is set the SDK clients route through
 * it (see slackProxyAgent).
 */

import { SocketModeClient } from '@slack/socket-mode';
import { WebClient } from '@slack/web-api';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { Agent } from 'node:http';
import { ChannelIdentity, ChannelMessage } from '../../types/channel.js';
import type { ApprovalAction, IChannelAdapter, SendOptions } from '../channel-adapter.js';
import type { ApprovalPrompt } from '../../core/approval-queue.js';
import type { ReplyCard } from '../cards/card-schema.js';
import { renderCardForSlack, escapeSlack, CARD_CHOICE_ACTION, CARD_CHOICE_BLOCK } from '../cards/render-slack.js';
import { createLogger } from '../../utils/logger.js';
import https from 'node:https';
import {
  collectImages,
  imageFromBuffer,
  looksLikeImageAttachment,
  MAX_IMAGE_BYTES,
  type ImageLoadResult,
} from '../../utils/image-input.js';

const log = createLogger('slack-adapter');

/** Minimal surface of SocketModeClient we depend on (lets tests inject a fake). */
export interface SlackSocket {
  on(event: string, listener: (args: any) => void): unknown; // eslint-disable-line @typescript-eslint/no-explicit-any
  start(): Promise<unknown>;
  disconnect(): Promise<unknown>;
}

/** Minimal surface of WebClient we depend on. */
export interface SlackWeb {
  auth: { test(): Promise<{ user_id?: string }> };
  conversations: { open(args: { users: string }): Promise<{ channel?: { id?: string } }> };
  chat: {
    postMessage(args: {
      channel: string;
      text: string;
      thread_ts?: string;
      blocks?: unknown[];
    }): Promise<unknown>;
    update(args: { channel: string; ts: string; text: string; blocks?: unknown[] }): Promise<unknown>;
  };
}

export interface SlackAdapterOptions {
  socket?: SlackSocket;
  web?: SlackWeb;
  /** #338: fetch a Slack file URL with the bot token. Injected by tests. */
  downloadFile?: (url: string) => Promise<Buffer>;
}

/** #338: the fields of a Slack file object Zora reads. */
interface SlackFile {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private?: string;
  url_private_download?: string;
  thumb_1024?: string;
  thumb_720?: string;
  thumb_480?: string;
}

/** Formats a model can take as they are; anything else is fetched as Slack's JPEG/PNG thumbnail. */
const DIRECT_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/**
 * #338: Slack file hosts. The bot token goes only to these, so a file URL in
 * an event (or a redirect) can't carry it anywhere else.
 */
export function isSlackFileUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    return /(^|\.)slack\.com$/.test(u.hostname) || /(^|\.)slack-edge\.com$/.test(u.hostname) || /(^|\.)slack-files\.com$/.test(u.hostname);
  } catch {
    return false;
  }
}

/** Which URL to fetch for a file: the original when a model can take it, else a thumbnail. */
export function slackImageUrl(file: SlackFile): string | undefined {
  const mime = (file.mimetype ?? '').toLowerCase();
  const original = file.url_private_download ?? file.url_private;
  const fits = typeof file.size !== 'number' || file.size <= MAX_IMAGE_BYTES;
  if (DIRECT_IMAGE_TYPES.has(mime) && fits && original) return original;
  return file.thumb_1024 ?? file.thumb_720 ?? file.thumb_480 ?? original;
}

/** Slack caps message text around 40k chars; chunk well below to stay readable. */
const MAX_CHUNK = 3500;
/** Remember recent message IDs so Slack redeliveries don't run a task twice. */
const SEEN_LIMIT = 500;
/** Threads Zora has replied in, remembered so a reply there needs no mention (#306). */
const THREAD_LIMIT = 500;
/** #327: action_id prefix on approval buttons; the rest is the decision. */
const APPROVAL_ACTION = 'zora_approval:';

/**
 * Build an HTTP(S) proxy agent from the standard proxy env vars, or undefined.
 *
 * Why: when Zora runs behind the OneCLI gateway (dogfooding on the M2 Air), the
 * real Slack tokens never enter the process — it sends placeholder tokens and
 * the gateway injects the real ones. Node's http/https/ws stack ignores
 * HTTPS_PROXY on its own, so without an explicit agent the Slack calls would go
 * direct and be rejected (invalid_auth). The SDKs reuse this agent for the
 * Socket Mode WebSocket too. (#235)
 */
export function slackProxyAgent(env: NodeJS.ProcessEnv = process.env): Agent | undefined {
  const url = env['HTTPS_PROXY'] ?? env['https_proxy'];
  if (!url) return undefined;
  return new HttpsProxyAgent(url);
}

export class SlackAdapter implements IChannelAdapter {
  readonly name = 'slack';
  private readonly _socket: SlackSocket;
  private readonly _web: SlackWeb;
  private _botUserId: string | null = null;
  private _handler: ((msg: ChannelMessage) => Promise<void>) | null = null;
  private _approvalHandler: ((action: ApprovalAction) => Promise<string>) | null = null;
  private readonly _seen = new Set<string>();
  private readonly _threads = new Set<string>();
  /**
   * #327 review: the first outcome shown on each approval message. A second
   * press that lands before the buttons are gone finds nothing waiting; it
   * must not overwrite "✅ Allowed" with "not a request I'm waiting on".
   */
  private readonly _outcomes = new Map<string, string>();
  /** #329: cards whose choice buttons have been pressed (first press wins). */
  private readonly _answeredCards = new Set<string>();
  private readonly _download: (url: string) => Promise<Buffer>;

  constructor(botToken: string, appToken: string, options: SlackAdapterOptions = {}) {
    const agent = slackProxyAgent();
    this._socket =
      options.socket ??
      (new SocketModeClient({
        appToken,
        ...(agent ? { clientOptions: { agent } } : {}),
      }) as unknown as SlackSocket);
    this._web =
      options.web ?? (new WebClient(botToken, agent ? { agent } : {}) as unknown as SlackWeb);
    this._download = options.downloadFile ?? ((url) => downloadSlackFile(url, botToken, agent));
  }

  async start(): Promise<void> {
    // Our own user ID lets us drop our own posts and strip our mention.
    const auth = await this._web.auth.test();
    this._botUserId = auth.user_id ?? null;

    this._socket.on('message', (args) => void this._onEvent(args, 'message'));
    this._socket.on('app_mention', (args) => void this._onEvent(args, 'app_mention'));
    this._socket.on('interactive', (args) => void this._onInteractive(args));
    await this._socket.start();
    log.info('[slack] Slack adapter ready (Socket Mode)');
  }

  async stop(): Promise<void> {
    await this._socket.disconnect();
    log.info('[slack] Slack adapter stopped');
  }

  onMessage(handler: (msg: ChannelMessage) => Promise<void>): void {
    this._handler = handler;
  }

  onApprovalAction(handler: (action: ApprovalAction) => Promise<string>): void {
    this._approvalHandler = handler;
  }

  /** #327: the approval question as Block Kit, with one button per choice. */
  async sendApprovalPrompt(to: ChannelIdentity, prompt: ApprovalPrompt, text: string): Promise<void> {
    const opened = await this._web.conversations.open({ users: to.phoneNumber });
    const channel = opened.channel?.id;
    if (!channel) throw new Error('[slack] conversations.open returned no channel');
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: prompt.body.slice(0, 2900) } },
      {
        type: 'actions',
        block_id: `zora_approval_${prompt.token}`,
        elements: prompt.choices.map((c) => ({
          type: 'button',
          action_id: `${APPROVAL_ACTION}${c.decision}`,
          text: { type: 'plain_text', text: c.label },
          value: prompt.token,
          ...(c.style ? { style: c.style } : {}),
        })),
      },
      { type: 'context', elements: [{ type: 'mrkdwn', text: `Or ${prompt.replyHint.charAt(0).toLowerCase()}${prompt.replyHint.slice(1)}`.slice(0, 2900) }] },
    ];
    // `text` is the notification and the fallback for clients without blocks.
    await this._web.chat.postMessage({ channel, text: text.slice(0, MAX_CHUNK), blocks });
    log.info({ channel, token: prompt.token }, '[slack] Approval prompt sent');
  }

  /**
   * #327: a button press. Ack at once (Slack shows an error after 3s), hand
   * the press to the approval handler, then replace the buttons with the
   * outcome so the question can't be pressed twice or read as still open.
   */
  private async _onInteractive(args: { body?: any; ack?: () => Promise<void> }): Promise<void> { // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      await args.ack?.();
    } catch (err) {
      log.warn({ err }, '[slack] ack failed');
    }
    try {
      const body = args.body;
      if (!body || body.type !== 'block_actions') return;
      const action = Array.isArray(body.actions) ? body.actions[0] : undefined;
      const actionId = typeof action?.action_id === 'string' ? action.action_id : '';
      // #329: a card choice is a message from the presser, never an approval.
      if (actionId.startsWith(CARD_CHOICE_ACTION)) {
        await this._onCardChoice(body, action);
        return;
      }
      if (!actionId.startsWith(APPROVAL_ACTION) || !this._approvalHandler) return;
      const userId = body.user?.id;
      const token = action.value;
      if (typeof userId !== 'string' || typeof token !== 'string') return;
      const channel: string | undefined = body.channel?.id ?? body.container?.channel_id;
      const ts: string | undefined = body.message?.ts ?? body.container?.message_ts;
      // Approval questions go by DM only (D… channels); report anything else
      // as its channel so the policy gate judges it like a message there.
      const channelId = channel && channel.startsWith('D') ? 'direct' : String(channel ?? 'unknown');

      const key = channel && ts ? `${channel}:${ts}` : undefined;
      const fresh = await this._approvalHandler({
        fromId: userId,
        channelId,
        token,
        decision: actionId.slice(APPROVAL_ACTION.length),
      });
      // Only a decision (✅ / 🚫) is kept; a refusal or error never hides one.
      const terminal = /^(✅|🚫)/u.test(fresh);
      const shown = key ? this._outcomes.get(key) : undefined;
      const outcome = !terminal && shown ? shown : fresh;
      if (key && terminal && !shown) {
        this._outcomes.set(key, fresh);
        if (this._outcomes.size > SEEN_LIMIT) {
          const oldest = this._outcomes.keys().next().value;
          if (oldest !== undefined) this._outcomes.delete(oldest);
        }
      }

      if (channel && ts) {
        const question = Array.isArray(body.message?.blocks) ? body.message.blocks.filter((b: any) => b?.type === 'section').slice(0, 1) : []; // eslint-disable-line @typescript-eslint/no-explicit-any
        await this._web.chat.update({
          channel,
          ts,
          text: outcome,
          blocks: [...question, { type: 'context', elements: [{ type: 'mrkdwn', text: outcome.slice(0, 2900) }] }],
        });
      }
    } catch (err) {
      log.error({ err }, '[slack] Failed to handle approval button');
    }
  }

  /**
   * #329: a press on one of Zora's card buttons. It becomes an ordinary
   * inbound message from the presser, whose text is the label they saw, so
   * the policy gate, quarantine and the presser's own role all apply as if
   * they had typed it. The first press answers the card: the buttons are
   * replaced by what was picked, so the choice can't run twice.
   */
  private async _onCardChoice(body: any, action: any): Promise<void> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const userId = body.user?.id;
    const label = action?.text?.text;
    // value is the label (render-slack.ts); a mismatch is not our button.
    if (typeof userId !== 'string' || typeof label !== 'string' || action?.value !== label) return;
    const channel: string | undefined = body.channel?.id ?? body.container?.channel_id;
    const ts: string | undefined = body.message?.ts ?? body.container?.message_ts;
    if (!channel || !ts || !this._handler) return;

    const key = `${channel}:${ts}`;
    if (this._answeredCards.has(key)) return;
    remember(this._answeredCards, key, SEEN_LIMIT);

    const blocks = Array.isArray(body.message?.blocks) ? body.message.blocks : [];
    try {
      await this._web.chat.update({
        channel,
        ts,
        text: body.message?.text ?? label,
        blocks: [
          ...blocks.filter((b: any) => b?.block_id !== CARD_CHOICE_BLOCK), // eslint-disable-line @typescript-eslint/no-explicit-any
          { type: 'context', elements: [{ type: 'mrkdwn', text: `<@${userId}> picked: ${escapeSlack(label)}` }] },
        ],
      });
    } catch (err) {
      log.warn({ err }, '[slack] Could not mark the card answered');
    }

    const isDM = channel.startsWith('D');
    // Zora's card sits in a thread (or is the thread root); the reply goes there.
    const threadTs: string = body.message?.thread_ts ?? ts;
    if (!isDM) remember(this._threads, `${channel}:${threadTs}`, THREAD_LIMIT);
    await this._handler({
      id: threadTs,
      from: { type: 'slack', phoneNumber: userId, isLinkedDevice: false },
      channelId: isDM ? 'direct' : channel,
      channelType: isDM ? 'direct' : 'group',
      content: label,
      timestamp: new Date(),
      fromCardButton: true,
    });
  }

  async send(
    to: ChannelIdentity,
    channelId: string,
    content: string,
    options?: SendOptions,
  ): Promise<void> {
    const { target, threadTs } = await this._resolveTarget(to, channelId, options);
    for (const text of chunk(content)) {
      await this._web.chat.postMessage({ channel: target, text, thread_ts: threadTs });
    }
    log.info({ channel: target, chars: content.length }, '[slack] Response sent');
  }

  /**
   * #329: a reply with a card, as one message: the reply text leads, the card
   * follows. The blocks come only from renderCardForSlack, which escapes the
   * model's text and builds every link itself.
   */
  async sendCard(
    to: ChannelIdentity,
    channelId: string,
    text: string,
    card: ReplyCard,
    options?: SendOptions,
  ): Promise<void> {
    const { target, threadTs } = await this._resolveTarget(to, channelId, options);
    const message = renderCardForSlack(text, card);
    await this._web.chat.postMessage({ channel: target, text: message.text, blocks: message.blocks, thread_ts: threadTs });
    log.info({ channel: target, blocks: message.blocks.length }, '[slack] Card reply sent');
  }

  /** Where a reply goes: the DM channel, or the thread of the message answered. */
  private async _resolveTarget(
    to: ChannelIdentity,
    channelId: string,
    options?: SendOptions,
  ): Promise<{ target: string; threadTs?: string }> {
    if (channelId === 'direct') {
      const opened = await this._web.conversations.open({ users: to.phoneNumber });
      const id = opened.channel?.id;
      if (!id) throw new Error('[slack] conversations.open returned no channel');
      return { target: id };
    }
    // Reply in the thread of the message we are answering.
    const threadTs = options?.quoteMessageId;
    if (threadTs) remember(this._threads, `${channelId}:${threadTs}`, THREAD_LIMIT);
    return { target: channelId, threadTs };
  }

  private async _onEvent(
    args: { event?: any; ack?: () => Promise<void> }, // eslint-disable-line @typescript-eslint/no-explicit-any
    kind: 'message' | 'app_mention',
  ): Promise<void> {
    // Ack first: Slack redelivers anything not acknowledged within ~3s, and
    // the task itself can take far longer than that.
    try {
      await args.ack?.();
    } catch (err) {
      log.warn({ err }, '[slack] ack failed');
    }

    try {
      const msg = this._toChannelMessage(args.event, kind);
      if (!msg || !this._handler) return;
      await this._handler(msg);
    } catch (err) {
      log.error({ err }, '[slack] Failed to handle inbound event');
    }
  }

  private _toChannelMessage(
    event: any, // eslint-disable-line @typescript-eslint/no-explicit-any
    kind: 'message' | 'app_mention',
  ): ChannelMessage | null {
    if (!event || typeof event.user !== 'string' || typeof event.ts !== 'string') return null;
    // Edits, joins, bot posts etc. carry a subtype; a user message has none
    // (file_share is a user message with an upload).
    if (event.subtype && event.subtype !== 'file_share') return null;
    if (event.bot_id) return null;
    if (this._botUserId && event.user === this._botUserId) return null;

    const isDM = event.channel_type === 'im';
    // #306: a channel `message` counts only as a reply in a thread Zora is in.
    const inOurThread =
      typeof event.thread_ts === 'string' && this._threads.has(`${event.channel}:${event.thread_ts}`);
    if (kind === 'message' && !isDM && !inOurThread) return null;
    if (kind === 'app_mention' && isDM) return null;

    if (this._seen.has(event.ts + ':' + event.channel)) return null;
    remember(this._seen, event.ts + ':' + event.channel, SEEN_LIMIT);

    let text = typeof event.text === 'string' ? event.text : '';
    if (this._botUserId) {
      text = text.split(`<@${this._botUserId}>`).join('').trim();
    }

    return {
      id: event.thread_ts ?? event.ts,
      from: {
        type: 'slack',
        // Platform user ID (U…), the key used in channel-policy.toml.
        phoneNumber: event.user,
        isLinkedDevice: false,
      },
      channelId: isDM ? 'direct' : String(event.channel),
      channelType: isDM ? 'direct' : 'group',
      content: text,
      timestamp: new Date(Number(event.ts) * 1000),
      ...this._imageFetcher(event.files),
    };
  }

  /**
   * #338: a `fetchImages` for the message's image uploads, or nothing. Nothing
   * is downloaded here; the ChannelManager calls it after the policy gate.
   */
  private _imageFetcher(files: unknown): { fetchImages?: () => Promise<ImageLoadResult> } {
    if (!Array.isArray(files)) return {};
    const images = (files as SlackFile[]).filter((f) => f && looksLikeImageAttachment(f.mimetype, f.name));
    if (images.length === 0) return {};
    return {
      fetchImages: () => collectImages(images.map((f) => ({
        name: f.name ?? 'image',
        load: async () => {
          const url = slackImageUrl(f);
          if (!url || !isSlackFileUrl(url)) return { skipped: `${f.name ?? 'image'}: no downloadable copy from Slack` };
          return imageFromBuffer(await this._download(url), f.name);
        },
      }))),
    };
  }
}

/**
 * #338: GET a Slack file with the bot token. Under OneCLI the token is a
 * placeholder the gateway swaps, so the request goes through the same proxy
 * agent as the Slack API calls. Redirects are followed only to Slack hosts,
 * and the body is capped just above the image limit.
 */
export function downloadSlackFile(url: string, botToken: string, agent?: Agent, redirects = 3): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!isSlackFileUrl(url)) {
      reject(new Error('not a Slack file URL'));
      return;
    }
    const req = https.get(url, { headers: { Authorization: `Bearer ${botToken}` }, ...(agent ? { agent } : {}), timeout: 30_000 }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) { reject(new Error('too many redirects')); return; }
        const next = new URL(res.headers.location, url).toString();
        downloadSlackFile(next, botToken, agent, redirects - 1).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        res.resume();
        reject(new Error(status === 403 || status === 401 ? `Slack refused the download (HTTP ${status}); the app needs the files:read scope` : `HTTP ${status}`));
        return;
      }
      // Without files:read Slack answers 200 with its sign-in page, not a 403.
      if (/text\/html/i.test(String(res.headers['content-type'] ?? ''))) {
        res.resume();
        reject(new Error('Slack sent a sign-in page instead of the file; the app needs the files:read scope'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_IMAGE_BYTES + 1) {
          req.destroy(new Error('file too large'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('download timed out')));
    req.on('error', reject);
  });
}

/** Add to a bounded set, evicting the oldest entry past the limit. */
function remember(set: Set<string>, value: string, limit: number): void {
  set.add(value);
  if (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

/**
 * #353: split at a line break (else a space) so a long report doesn't break a
 * word or a <url|label> link in two; a hard cut only when neither is in the
 * second half of the chunk.
 */
export function chunk(text: string, max = MAX_CHUNK): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf('\n');
    if (cut < max / 2) cut = window.lastIndexOf(' ');
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^[\n ]/, '');
  }
  out.push(rest);
  return out;
}
