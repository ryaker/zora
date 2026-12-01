/**
 * SignalIdentity — normalizes Signal sender identity from signal-cli envelope fields
 * to Zora's ChannelIdentity type.
 *
 * Maps:
 *   msg.envelope.sourceNumber → phoneNumber (E.164)
 *   msg.envelope.sourceUuid  → signalUuid
 *   msg.envelope.sourceName  → displayName
 */

import os from "node:os";
import path from "node:path";
import { ChannelIdentity, ChannelMessage } from "../../types/channel.js";
import { collectImages, loadImageFile, looksLikeImageAttachment } from "../../utils/image-input.js";

/**
 * #338: where signal-cli saves downloaded attachments (it downloads them by
 * default; Zora never passes --ignore-attachments). Same path on macOS and
 * Linux: signal-cli uses the XDG data dir on both.
 */
export function defaultSignalAttachmentsDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env["XDG_DATA_HOME"] || path.join(os.homedir(), ".local", "share");
  return path.join(base, "signal-cli", "attachments");
}

/** An attachment id names a file in that directory; nothing else. */
const SAFE_ATTACHMENT_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

// E.164 pattern: +[country code][number], 7-15 digits total
const E164_PATTERN = /^\+[1-9]\d{6,14}$/;

/**
 * Normalizes a phone number string to E.164 format.
 * Strips whitespace, dashes, parentheses.
 * Throws if result is not valid E.164.
 */
export function normalizeToE164(raw: string): string {
  // Strip common formatting characters
  const stripped = raw.replace(/[\s\-().]/g, "");

  // Already has + prefix
  if (stripped.startsWith("+")) {
    if (!E164_PATTERN.test(stripped)) {
      throw new Error(`Invalid E.164 phone number: ${raw}`);
    }
    return stripped;
  }

  // Try adding + prefix (handles "14155551234" → "+14155551234")
  const withPlus = "+" + stripped;
  if (E164_PATTERN.test(withPlus)) {
    return withPlus;
  }

  throw new Error(`Cannot normalize to E.164: ${raw}`);
}

/**
 * Maps a signal-cli message envelope to a ChannelIdentity.
 * signal-sdk envelope shape:
 *   envelope.sourceNumber  — E.164 phone string (may have formatting)
 *   envelope.sourceUuid    — Signal UUID string (optional)
 *   envelope.sourceName    — Display name (optional)
 */
export function envelopeToChannelIdentity(envelope: {
  sourceNumber?: string;
  source?: string;       // signal-sdk normalizes: source || sourceNumber
  sourceUuid?: string;
  sourceName?: string;
}): ChannelIdentity {
  // Modern Signal (sealed-sender) delivers sourceNumber as null; identity is UUID-only.
  // source field contains the UUID string when sourceNumber is absent.
  const uuid = envelope.sourceUuid;

  // Prefer explicit phone number; fall back to UUID-as-identifier for sealed-sender.
  // The E.164 field is only set when Signal provides a real phone number.
  const hasPhone = envelope.sourceNumber && envelope.sourceNumber !== 'null';
  const rawPhone = hasPhone ? envelope.sourceNumber : undefined;

  if (!rawPhone && !uuid) {
    throw new Error("Envelope missing sourceNumber and sourceUuid — cannot identify sender");
  }

  // phoneNumber field: real E.164 if available, else "uuid:<uuid>" for policy lookup.
  // Policy entries must use "uuid:<uuid>" format when phone is not shared.
  const phoneNumber = rawPhone
    ? normalizeToE164(rawPhone)
    : `uuid:${uuid}`;

  return {
    type: "signal",
    phoneNumber,
    signalUuid: envelope.sourceUuid ?? undefined,
    displayName: envelope.sourceName ?? undefined,
    isLinkedDevice: false,
  };
}

/**
 * Extracts channelId from a signal-cli message envelope.
 * Group messages have groupInfo.groupId; direct messages use "direct".
 */
export function extractChannelId(envelope: {
  dataMessage?: {
    groupInfo?: {
      groupId?: string;
    };
  };
}): { channelId: string; channelType: "direct" | "group" } {
  const groupId = envelope.dataMessage?.groupInfo?.groupId;
  if (groupId) {
    return { channelId: `group:${groupId}`, channelType: "group" };
  }
  return { channelId: "direct", channelType: "direct" };
}

/** Maximum allowed message length (DoS protection) */
export const MAX_MESSAGE_LENGTH = 10_000;

/** signal-sdk message event shape */
export interface SignalEvent {
  envelope: {
    sourceNumber?: string;
    sourceUuid?: string;
    sourceName?: string;
    timestamp?: number;
    dataMessage?: {
      message?: string;
      groupInfo?: { groupId?: string };
      attachments?: Array<{ id?: string; filename?: string; contentType?: string }>;
    };
  };
}

/**
 * Maps a full signal-sdk message event to a ChannelMessage.
 * Throws if message exceeds DoS length limit.
 */
export function signalEventToChannelMessage(
  event: SignalEvent,
  attachmentsDir: string = defaultSignalAttachmentsDir(),
): ChannelMessage {
  const { envelope } = event;
  const identity = envelopeToChannelIdentity(envelope);
  const { channelId, channelType } = extractChannelId(envelope);

  const content = envelope.dataMessage?.message ?? "";

  if (content.length > MAX_MESSAGE_LENGTH) {
    throw new Error(
      `Message from ${identity.phoneNumber} exceeds max length ` +
      `(${content.length} > ${MAX_MESSAGE_LENGTH}). Rejected.`
    );
  }

  const attachments = (envelope.dataMessage?.attachments ?? [])
    .map(a => a.filename ?? a.id ?? "unknown")
    .filter(Boolean);

  // #338: image attachments become a fetchImages the ChannelManager calls only
  // for senders whose words reach Zora. The id must be a plain file name, so a
  // crafted envelope can't point the read outside signal-cli's directory.
  const imageAttachments = (envelope.dataMessage?.attachments ?? [])
    .filter(a => looksLikeImageAttachment(a.contentType, a.filename));
  const fetchImages = imageAttachments.length > 0
    ? () => collectImages(imageAttachments.map(a => ({
        name: a.filename ?? "image",
        load: async () => {
          if (!a.id || !SAFE_ATTACHMENT_ID.test(a.id) || a.id.includes("..")) {
            return { skipped: `${a.filename ?? "image"}: attachment was not saved by signal-cli` };
          }
          return loadImageFile(path.join(attachmentsDir, a.id), a.filename ?? "image");
        },
      })))
    : undefined;

  // Capture a single timestamp to avoid id/timestamp skew when envelope.timestamp is absent
  const ts = envelope.timestamp ?? Date.now();

  return {
    id: String(ts),
    from: identity,
    channelId,
    channelType,
    content,
    timestamp: new Date(ts),
    attachments: attachments.length > 0 ? attachments : undefined,
    ...(fetchImages ? { fetchImages } : {}),
  };
}
