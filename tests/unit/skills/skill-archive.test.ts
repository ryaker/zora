/**
 * #297: safe extraction of untrusted skill archives.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractSkillArchive, safeEntryPath, isSymlinkEntry } from '../../../src/skills/skill-archive.js';

let tmp: string;
beforeEach(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-archive-test-')); });
afterEach(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

/** AdmZip normalises names on addFile; set the raw name afterwards to plant a hostile one. */
function zipWith(entries: Array<{ name: string; data?: string; attr?: number }>): Buffer {
  const zip = new AdmZip();
  for (const [i, e] of entries.entries()) {
    zip.addFile(`placeholder-${i}`, Buffer.from(e.data ?? 'x'));
    const entry = zip.getEntries().at(-1)!;
    entry.entryName = e.name;
    if (e.attr !== undefined) entry.attr = e.attr;
  }
  return zip.toBuffer();
}

describe('safeEntryPath', () => {
  it('rejects traversal, absolute and backslash paths', () => {
    expect(safeEntryPath('../evil')).toBeNull();
    expect(safeEntryPath('a/../../evil')).toBeNull();
    expect(safeEntryPath('/etc/passwd')).toBeNull();
    expect(safeEntryPath('C:/x')).toBeNull();
    expect(safeEntryPath('a\\..\\b')).toBeNull();
    expect(safeEntryPath('./skill//SKILL.md')).toBe('skill/SKILL.md');
  });
});

describe('extractSkillArchive', () => {
  it('extracts only the selected prefix, stripped', async () => {
    const buf = zipWith([
      { name: 'repo-abc/skills/a/SKILL.md', data: 'A' },
      { name: 'repo-abc/skills/b/SKILL.md', data: 'B' },
    ]);
    const n = await extractSkillArchive(buf, tmp, { prefix: 'repo-abc/skills/a' });
    expect(n).toBe(1);
    expect(await fs.readFile(path.join(tmp, 'SKILL.md'), 'utf-8')).toBe('A');
    await expect(fs.access(path.join(tmp, 'b'))).rejects.toThrow();
  });

  it('refuses zip-slip entries', async () => {
    const buf = zipWith([{ name: 'skill/../../escaped.txt' }]);
    await expect(extractSkillArchive(buf, path.join(tmp, 'out'))).rejects.toThrow(/escapes/);
    await expect(fs.access(path.join(tmp, 'escaped.txt'))).rejects.toThrow();
  });

  it('refuses symlink entries', async () => {
    const link = (0o120777 << 16) >>> 0;
    expect(isSymlinkEntry(link)).toBe(true);
    const buf = zipWith([{ name: 'skill/SKILL.md', data: '/Users/x/.ssh/id_rsa', attr: link }]);
    await expect(extractSkillArchive(buf, tmp)).rejects.toThrow(/symlink/);
  });

  it('enforces size and count limits', async () => {
    const big = zipWith([{ name: 'skill/big.txt', data: 'a'.repeat(5000) }]);
    await expect(extractSkillArchive(big, tmp, { limits: { maxFileBytes: 1000 } })).rejects.toThrow(/too large/);
    const many = zipWith(Array.from({ length: 5 }, (_, i) => ({ name: `skill/f${i}.txt` })));
    await expect(extractSkillArchive(many, path.join(tmp, 'm'), { limits: { maxFiles: 3 } })).rejects.toThrow(/more than 3/);
  });

  it('writes nothing executable', async () => {
    const buf = zipWith([{ name: 'skill/run.sh', data: 'echo hi', attr: (0o100755 << 16) >>> 0 }]);
    await extractSkillArchive(buf, tmp);
    const st = await fs.stat(path.join(tmp, 'skill', 'run.sh'));
    expect(st.mode & 0o111).toBe(0);
  });
});

describe('readEntryBounded (#297 review)', () => {
  it('stops inflating at the cap even when the header claims size 0', async () => {
    const zip = new AdmZip();
    zip.addFile('skill/bomb.txt', Buffer.alloc(5 * 1024 * 1024, 0x61));
    const parsed = new AdmZip(zip.toBuffer());
    const entry = parsed.getEntries()[0]!;
    entry.header.size = 0; // a lying header
    const { readEntryBounded } = await import('../../../src/skills/skill-archive.js');
    expect(() => readEntryBounded(entry, 1024)).toThrow(/too large/);
    expect(readEntryBounded(entry, 6 * 1024 * 1024).length).toBe(5 * 1024 * 1024);
  });

  it('bounds directory depth', async () => {
    const deep = zipWith([{ name: Array.from({ length: 12 }, (_, i) => `d${i}`).join('/') + '/f.txt' }]);
    await expect(extractSkillArchive(deep, tmp)).rejects.toThrow(/deeper than 10/);
  });
});
