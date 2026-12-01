/**
 * #338: images Zora can look at.
 *
 * Every model Zora runs on (Ollama's vision models, Claude) takes images, but
 * until #338 every path dropped them: Slack ignored uploads, Signal and
 * Telegram kept only a filename, both providers sent text only, and connector
 * results replaced images with "[image content omitted]".
 *
 * This module is the one place that turns bytes into an `ImageInput`. The type
 * is decided from the file's own magic bytes, never from what the sender or
 * platform claims, and only the four formats both Claude and Ollama accept get
 * through. Anything else becomes a short `skipped` note the model can relay
 * ("photo.heic: format not supported"), so a dropped image is never silent.
 *
 * An image is data like any other inbound content: it can contain text written
 * to look like instructions. Callers label it as untrusted where it is shown to
 * the model; nothing here grants it any authority.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ImageInput, ImageMediaType } from '../types.js';

/** Claude's per-image API limit; Ollama has none of its own, so it is the cap for both. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Images forwarded from one message or one tool result. */
export const MAX_IMAGES_PER_MESSAGE = 4;

export interface ImageLoadResult {
  images: ImageInput[];
  /** One line per attachment that was not forwarded, saying why. */
  skipped: string[];
}

/** The image format of `buf` from its leading bytes, or null if it is not one we forward. */
export function sniffImageType(buf: Uint8Array): ImageMediaType | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return 'image/gif';
  if (buf.length >= 12 && ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** HEIC/HEIF (iPhone camera default): common, but neither Claude nor Ollama reads it. */
function looksLikeHeic(buf: Uint8Array): boolean {
  return buf.length >= 12 && ascii(buf, 4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1|heim|heis)$/.test(ascii(buf, 8, 12));
}

function ascii(buf: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...buf.subarray(start, end));
}

/**
 * Bytes → ImageInput, or the reason it can't be one. `name` is display text
 * only (a filename from the platform); it never decides anything.
 */
export function imageFromBuffer(
  buf: Uint8Array,
  name?: string,
): { image: ImageInput } | { skipped: string } {
  const label = displayName(name);
  if (buf.length === 0) return { skipped: `${label}: empty file` };
  if (buf.length > MAX_IMAGE_BYTES) {
    return { skipped: `${label}: too large to view (${mb(buf.length)}; the limit is ${mb(MAX_IMAGE_BYTES)})` };
  }
  const mediaType = sniffImageType(buf);
  if (!mediaType) {
    return { skipped: looksLikeHeic(buf) ? `${label}: HEIC photos can't be viewed; send it as JPEG or PNG` : `${label}: not an image format I can view (PNG, JPEG, GIF, WebP)` };
  }
  return { image: { mediaType, data: Buffer.from(buf).toString('base64'), ...(name ? { name: label } : {}) } };
}

/** Read an image file from disk. Size is checked before the file is read. */
export async function loadImageFile(filePath: string, name = path.basename(filePath)): Promise<{ image: ImageInput } | { skipped: string }> {
  const stat = await fs.stat(filePath);
  if (stat.size > MAX_IMAGE_BYTES) {
    return { skipped: `${displayName(name)}: too large to view (${mb(stat.size)}; the limit is ${mb(MAX_IMAGE_BYTES)})` };
  }
  return imageFromBuffer(await fs.readFile(filePath), name);
}

/**
 * Collect results into an ImageLoadResult, applying the per-message cap. The
 * loaders run in order so a message's first images are the ones kept.
 */
export async function collectImages(
  loaders: Array<{ name: string; load: () => Promise<{ image: ImageInput } | { skipped: string }> }>,
): Promise<ImageLoadResult> {
  const out: ImageLoadResult = { images: [], skipped: [] };
  for (const { name, load } of loaders) {
    if (out.images.length >= MAX_IMAGES_PER_MESSAGE) {
      out.skipped.push(`${displayName(name)}: only the first ${MAX_IMAGES_PER_MESSAGE} images are viewed`);
      continue;
    }
    try {
      const r = await load();
      if ('image' in r) out.images.push(r.image);
      else out.skipped.push(r.skipped);
    } catch (err) {
      out.skipped.push(`${displayName(name)}: couldn't be downloaded (${err instanceof Error ? err.message.split('\n')[0]!.slice(0, 120) : 'unknown error'})`);
    }
  }
  return out;
}

/** Whether a platform-declared MIME type or filename suggests an image worth fetching. */
export function looksLikeImageAttachment(mimeType?: string, name?: string): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith('image/')) return true;
  return !!name && /\.(png|jpe?g|gif|webp|heic|heif)$/i.test(name);
}

/** Filenames come from senders: keep them short and on one line. */
function displayName(name?: string): string {
  const clean = (name ?? 'image').replace(/[\r\n\t<>]/g, ' ').trim();
  return (clean || 'image').slice(0, 80);
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * #338: a tool result that includes images (Read on a PNG, a connector that
 * returns a screenshot). Providers with their own tool loop (Ollama) show the
 * images to the model after the tool message; `text` is what the hooks, the
 * audit log and a model that cannot see receive.
 */
export interface ToolOutputWithImages {
  text: string;
  images: ImageInput[];
}

export type ToolOutput = string | ToolOutputWithImages;

export function toolOutputText(out: ToolOutput): string {
  return typeof out === 'string' ? out : out.text;
}

export function toolOutputImages(out: ToolOutput): ImageInput[] {
  return typeof out === 'string' ? [] : out.images;
}
