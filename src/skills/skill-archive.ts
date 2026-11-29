/**
 * Safe extraction of skill archives (#297).
 *
 * Skills Zora fetches herself are untrusted third-party archives. AdmZip's
 * `extractAllTo` trusts entry names and attributes, so a crafted archive can
 * write outside the target (`../../.zshrc`, zip-slip), plant a symlink that a
 * later read follows (`SKILL.md -> ~/.ssh/id_rsa`), or decompress into
 * gigabytes. This module extracts entry by entry and refuses all three.
 *
 * Only entries under `prefix` are extracted, so a whole-repo zipball can be
 * reduced to the one skill directory without unpacking the rest.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import AdmZip from 'adm-zip';

export interface ExtractLimits {
  /** Max number of files extracted. Default 300. */
  maxFiles?: number;
  /** Max total uncompressed bytes extracted. Default 10 MiB. */
  maxTotalBytes?: number;
  /** Max uncompressed bytes for one file. Default 2 MiB. */
  maxFileBytes?: number;
  /** Max path depth inside the skill. Default 10. */
  maxDepth?: number;
}

export const DEFAULT_EXTRACT_LIMITS: Required<ExtractLimits> = {
  maxFiles: 300,
  maxTotalBytes: 10 * 1024 * 1024,
  maxFileBytes: 2 * 1024 * 1024,
  maxDepth: 10,
};

/**
 * Inflate one entry with a hard output cap. AdmZip's getData() inflates the
 * whole entry before anyone can look at its size, and an entry that declares
 * size 0 gets no output limit at all, so a zip bomb would be fully allocated
 * first. This reads the raw compressed bytes and inflates them with zlib's
 * maxOutputLength, which aborts during inflation (#297 review).
 */
export function readEntryBounded(entry: AdmZip.IZipEntry, maxBytes: number): Buffer {
  const name = entry.entryName;
  if ((entry.header.flags & 1) !== 0) throw new Error(`Archive entry is encrypted: ${name}`);
  const raw = entry.getCompressedData();
  let data: Buffer;
  if (entry.header.method === 0) {
    data = raw;
  } else if (entry.header.method === 8) {
    try {
      data = zlib.inflateRawSync(raw, { maxOutputLength: maxBytes + 1 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|buffer/i.test(String(err))) {
        throw new Error(`Archive file too large: ${name} (over ${maxBytes} bytes)`);
      }
      throw new Error(`Cannot inflate ${name}: ${(err as Error).message}`);
    }
  } else {
    throw new Error(`Unsupported compression method ${entry.header.method} for ${name}`);
  }
  if (data.length > maxBytes) throw new Error(`Archive file too large: ${name} (${data.length} bytes)`);
  return data;
}

/** Unix mode bits live in the top 16 bits of a zip entry's external attributes. */
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

export function isSymlinkEntry(attr: number): boolean {
  return ((attr >>> 16) & S_IFMT) === S_IFLNK;
}

/**
 * Normalise an entry name and reject anything that could escape the target:
 * absolute paths, drive letters, backslashes, and `..` segments.
 */
export function safeEntryPath(entryName: string): string | null {
  if (entryName.includes('\0') || entryName.includes('\\')) return null;
  if (entryName.startsWith('/') || /^[A-Za-z]:/.test(entryName)) return null;
  const parts = entryName.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) return null;
  return parts.join('/');
}

/**
 * Extract `archive` (a path or buffer) into `destDir`, keeping only entries
 * under `prefix` (with the prefix stripped). Throws on the first unsafe entry
 * rather than skipping it: an archive that tries this is not one to install.
 * Returns the number of files written.
 */
export async function extractSkillArchive(
  archive: string | Buffer,
  destDir: string,
  opts: { prefix?: string; limits?: ExtractLimits } = {},
): Promise<number> {
  const limits = { ...DEFAULT_EXTRACT_LIMITS, ...opts.limits };
  let zip: AdmZip;
  try {
    zip = new AdmZip(archive);
  } catch (err) {
    throw new Error(`Cannot read archive: ${err instanceof Error ? err.message : String(err)}`);
  }

  const prefix = opts.prefix ? safeEntryPath(opts.prefix) : '';
  if (prefix === null) throw new Error(`Unsafe path in archive selector: ${opts.prefix}`);

  const root = path.resolve(destDir);
  let files = 0;
  let total = 0;
  // Directories count too (explicit and implied), so an archive cannot stay
  // under the file cap while creating an unbounded tree.
  const dirs = new Set<string>();
  const maxEntries = limits.maxFiles * 2;

  const noteDirs = (inner: string, isDir: boolean): void => {
    const parts = inner.split('/');
    if (parts.length > limits.maxDepth) throw new Error(`Archive path nests deeper than ${limits.maxDepth}: ${inner}`);
    const upto = isDir ? parts.length : parts.length - 1;
    for (let i = 1; i <= upto; i++) dirs.add(parts.slice(0, i).join('/'));
    if (dirs.size + files > maxEntries) throw new Error(`Archive has more than ${maxEntries} entries`);
  };

  for (const entry of zip.getEntries()) {
    const rel = safeEntryPath(entry.entryName);
    if (rel === null) throw new Error(`Archive entry escapes the skill directory: ${entry.entryName}`);
    if (prefix && rel !== prefix && !rel.startsWith(prefix + '/')) continue;
    const inner = prefix ? rel.slice(prefix.length).replace(/^\//, '') : rel;
    if (inner === '') continue;

    if (isSymlinkEntry(entry.attr)) {
      throw new Error(`Archive contains a symlink (${entry.entryName}); skills may not contain links`);
    }

    const out = path.resolve(root, inner);
    if (out !== root && !out.startsWith(root + path.sep)) {
      throw new Error(`Archive entry escapes the skill directory: ${entry.entryName}`);
    }

    noteDirs(inner, entry.isDirectory);
    if (entry.isDirectory) {
      await fs.mkdir(out, { recursive: true });
      continue;
    }

    if (entry.header.size > limits.maxFileBytes) {
      throw new Error(`Archive file too large: ${inner} (${entry.header.size} bytes)`);
    }
    files += 1;
    if (files > limits.maxFiles) throw new Error(`Archive has more than ${limits.maxFiles} files`);
    const data = readEntryBounded(entry, Math.min(limits.maxFileBytes, limits.maxTotalBytes - total));
    total += data.length;

    await fs.mkdir(path.dirname(out), { recursive: true });
    // 0o644: nothing extracted is executable until something chooses to run it
    // through the tool chain (Bash goes through ShellSafety and the policy).
    await fs.writeFile(out, data, { mode: 0o644, flag: 'wx' });
  }

  return files;
}

/** List the top-level directory names an archive would produce (for selection errors). */
export function listArchiveDirs(archive: string | Buffer): string[] {
  const zip = new AdmZip(archive);
  const dirs = new Set<string>();
  for (const e of zip.getEntries()) {
    const rel = safeEntryPath(e.entryName);
    if (!rel) continue;
    const first = rel.split('/')[0];
    if (first && (rel.includes('/') || e.isDirectory)) dirs.add(first);
  }
  return [...dirs];
}
