/**
 * #297: parsing skill sources and fetching them pinned to a commit.
 */

import fs from 'node:fs/promises';
import AdmZip from 'adm-zip';
import { describe, expect, it, vi } from 'vitest';
import { fetchSkill, parseSkillSource } from '../../../src/skills/skill-fetcher.js';

const SHA = 'a'.repeat(40);

function repoZip(files: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, data] of Object.entries(files)) zip.addFile(`owner-repo-aaaaaaa/${name}`, Buffer.from(data));
  return zip.toBuffer();
}

function fakeGitHub(zip: Buffer) {
  return vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes('/commits/')) return new Response(SHA, { status: 200 });
    if (u.endsWith(`/zipball/${SHA}`)) return new Response(zip, { status: 200 });
    return new Response('nope', { status: 404 });
  }) as unknown as typeof fetch;
}

describe('parseSkillSource', () => {
  it('parses github shorthand, prefix and URLs', () => {
    expect(parseSkillSource('github:acme/skills/pdf@v1')).toEqual({ kind: 'github', owner: 'acme', repo: 'skills', path: 'pdf', ref: 'v1' });
    expect(parseSkillSource('acme/skills')).toMatchObject({ kind: 'github', path: '', ref: 'HEAD' });
    expect(parseSkillSource('https://github.com/acme/skills/tree/main/doc/pdf')).toMatchObject({ ref: 'main', path: 'doc/pdf' });
    expect(parseSkillSource('https://example.com/x/pdf.skill')).toEqual({ kind: 'archive', url: 'https://example.com/x/pdf.skill' });
  });

  it('rejects http, credentials, traversal and odd refs', () => {
    expect(() => parseSkillSource('http://example.com/a.skill')).toThrow(/https/);
    expect(() => parseSkillSource('https://u:p@example.com/a.skill')).toThrow(/credentials/);
    expect(() => parseSkillSource('acme/skills/../../etc')).toThrow(/Invalid path/);
    expect(() => parseSkillSource('acme/skills@$(id)')).toThrow(/Invalid git ref/);
    expect(() => parseSkillSource('https://example.com/page.html')).toThrow(/\.skill\/\.zip/);
  });
});

describe('fetchSkill (github)', () => {
  it('pins the ref to a commit SHA and stages only the chosen skill', async () => {
    const fetchImpl = fakeGitHub(repoZip({
      'skills/pdf/SKILL.md': '---\nname: pdf\n---\nPDF',
      'skills/pdf/scripts/run.py': 'print(1)',
      'skills/other/SKILL.md': '---\nname: other\n---\n',
    }));
    const got = await fetchSkill(parseSkillSource('acme/repo/skills/pdf@main'), { fetchImpl, githubToken: '' });
    try {
      expect(got.commit).toBe(SHA);
      expect(got.pinnedSource).toBe(`github:acme/repo/skills/pdf@${SHA}`);
      expect(got.dirName).toBe('pdf');
      expect(await fs.readFile(`${got.dir}/scripts/run.py`, 'utf-8')).toBe('print(1)');
      await expect(fs.access(`${got.dir}/../other`)).rejects.toThrow();
    } finally {
      await got.cleanup();
    }
    // The archive is requested at the SHA, never at the moving ref.
    const urls = vi.mocked(fetchImpl).mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.endsWith(`/zipball/${SHA}`))).toBe(true);
    expect(urls.some((u) => u.includes('/zipball/main'))).toBe(false);
  });

  it('asks for a path when the repo has several skills', async () => {
    const fetchImpl = fakeGitHub(repoZip({ 'a/SKILL.md': 'x', 'b/SKILL.md': 'y' }));
    await expect(fetchSkill(parseSkillSource('acme/repo'), { fetchImpl })).rejects.toThrow(/has 2 skills; name one: a, b/);
  });

  it('enforces the download cap', async () => {
    const fetchImpl = fakeGitHub(repoZip({ 'a/SKILL.md': 'x'.repeat(10_000) }));
    await expect(fetchSkill(parseSkillSource('acme/repo/a'), { fetchImpl, maxDownloadBytes: 100 })).rejects.toThrow(/too large/);
  });
});

describe('fetchSkill (repo-root skill)', () => {
  it('names a root-level skill by its declared name', async () => {
    const fetchImpl = fakeGitHub(repoZip({ 'SKILL.md': '---\nname: root-skill\ndescription: x\n---\nbody' }));
    const got = await fetchSkill(parseSkillSource('acme/some-repo'), { fetchImpl });
    try {
      expect(got.dirName).toBe('root-skill');
      expect(got.pinnedSource).toBe(`github:acme/some-repo@${SHA}`);
    } finally {
      await got.cleanup();
    }
  });
});
