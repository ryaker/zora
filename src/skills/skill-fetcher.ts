/**
 * SkillFetcher — get a third-party skill into a private staging directory (#297).
 *
 * Supported sources:
 *   github:owner/repo[/path/to/skill][@ref]
 *   owner/repo[/path][@ref]                      (same, shorthand)
 *   https://github.com/owner/repo[/tree/<ref>/<path>]
 *   https://…/<name>.skill | .zip                (a packaged skill)
 *
 * GitHub sources are resolved to a full commit SHA before download, and the
 * archive is fetched at that SHA. The vetting verdict and the lock entry name
 * the SHA, so what was reviewed is exactly what was installed, and a later
 * push to the branch cannot change an installed skill underneath us.
 *
 * Nothing fetched here is trusted. It lands in a fresh temp directory through
 * `extractSkillArchive` (no zip-slip, no symlinks, size caps) and the caller
 * vets it before anything is copied into a skills directory.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { extractSkillArchive, readEntryBounded, safeEntryPath, DEFAULT_EXTRACT_LIMITS } from './skill-archive.js';

export type SkillSource =
  | { kind: 'github'; owner: string; repo: string; path: string; ref: string }
  | { kind: 'archive'; url: string };

export interface FetchedSkill {
  /** Staged skill directory (contains SKILL.md). */
  dir: string;
  /** Directory name, which the spec requires to match the declared name. */
  dirName: string;
  /** Human-readable source, pinned (`github:o/r/path@<sha>` or the URL). */
  pinnedSource: string;
  /** Full commit SHA for GitHub sources. */
  commit?: string;
  /** Remove the staging directory. */
  cleanup: () => Promise<void>;
}

export interface FetchOptions {
  fetchImpl?: typeof fetch;
  /** GitHub token for higher rate limits / private repos. Default: $GITHUB_TOKEN. */
  githubToken?: string;
  /** Max download size in bytes. Default 50 MiB (whole-repo zipballs). */
  maxDownloadBytes?: number;
  timeoutMs?: number;
}

const NAME_RE = /^[A-Za-z0-9_.-]+$/;
const REF_RE = /^[A-Za-z0-9_./-]+$/;

/** Parse a source string. Throws with a message the model can act on. */
export function parseSkillSource(raw: string): SkillSource {
  const s = raw.trim();
  if (/^https?:\/\//i.test(s)) {
    const url = new URL(s);
    if (url.protocol !== 'https:') throw new Error('Only https:// skill sources are allowed');
    if (url.username || url.password) throw new Error('Skill URLs may not carry credentials');
    if (url.hostname === 'github.com') {
      const parts = url.pathname.split('/').filter(Boolean);
      const [owner, repo, kind, ref, ...rest] = parts;
      if (!owner || !repo) throw new Error(`Not a repository URL: ${s}`);
      if (kind && kind !== 'tree' && kind !== 'blob') throw new Error(`Unsupported GitHub URL: ${s}`);
      return github(owner, repo.replace(/\.git$/, ''), rest.join('/'), ref ?? 'HEAD');
    }
    if (!/\.(skill|zip)$/i.test(url.pathname)) {
      throw new Error('A URL source must be a GitHub repository or a .skill/.zip file');
    }
    return { kind: 'archive', url: url.toString() };
  }

  const body = s.replace(/^github:/i, '');
  const at = body.lastIndexOf('@');
  const spec = at > 0 ? body.slice(0, at) : body;
  const ref = at > 0 ? body.slice(at + 1) : 'HEAD';
  const [owner, repo, ...rest] = spec.split('/').filter(Boolean);
  if (!owner || !repo) {
    throw new Error(`Unrecognised skill source "${raw}". Use github:owner/repo/path[@ref] or an https URL.`);
  }
  return github(owner, repo, rest.join('/'), ref);
}

function github(owner: string, repo: string, p: string, ref: string): SkillSource {
  if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) throw new Error('Invalid GitHub owner or repository name');
  if (!REF_RE.test(ref) || ref.includes('..')) throw new Error(`Invalid git ref: ${ref}`);
  const cleanPath = p ? safeEntryPath(p) : '';
  if (cleanPath === null) throw new Error(`Invalid path inside repository: ${p}`);
  return { kind: 'github', owner, repo, path: cleanPath, ref };
}

/**
 * fetch with redirects followed by hand, so every hop is checked: https only,
 * no credentials in the URL. `redirect: 'follow'` would let an https source
 * hand us an http response (#297 review).
 */
async function fetchHttps(doFetch: typeof fetch, url: string, init: RequestInit, maxHops = 5): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= maxHops; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'https:') throw new Error(`Refusing non-https download: ${u.protocol}//${u.host}`);
    if (u.username || u.password) throw new Error('Refusing a download URL with credentials');
    const res = await doFetch(current, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location')!, current).toString();
      // Never forward the GitHub token to whatever host the redirect names.
      if (new URL(current).host !== u.host && init.headers) {
        const h = { ...(init.headers as Record<string, string>) };
        delete h['Authorization'];
        init = { ...init, headers: h };
      }
      continue;
    }
    return res;
  }
  throw new Error('Too many redirects');
}

/** The URL as recorded in the lock and logs: no query or fragment (signed URLs carry credentials there). */
export function displayUrl(url: string): string {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  return u.toString();
}

/** Read a response body with a hard byte cap (Content-Length can lie or be absent). */
async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > max) throw new Error(`Download too large (${declared} bytes, limit ${max})`);
  if (!res.body) return Buffer.from(await res.arrayBuffer());
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new Error(`Download too large (over ${max} bytes)`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** Find directories containing SKILL.md (relative to the archive root dir). */
function findSkillDirs(zip: AdmZip, rootPrefix: string): string[] {
  const out: string[] = [];
  for (const e of zip.getEntries()) {
    const rel = safeEntryPath(e.entryName);
    if (!rel || !rel.startsWith(rootPrefix) || !rel.endsWith('/SKILL.md')) continue;
    const dir = rel.slice(rootPrefix.length, -'/SKILL.md'.length);
    out.push(dir);
  }
  return out.sort();
}

/** The single top-level directory of a GitHub zipball (`owner-repo-<sha>/`). */
function zipRoot(zip: AdmZip): string {
  const roots = new Set<string>();
  for (const e of zip.getEntries()) {
    const rel = safeEntryPath(e.entryName);
    if (rel) roots.add(rel.split('/')[0]!);
  }
  if (roots.size !== 1) throw new Error('Unexpected repository archive layout');
  return [...roots][0]! + '/';
}

export async function fetchSkill(source: SkillSource, opts: FetchOptions = {}): Promise<FetchedSkill> {
  const doFetch = opts.fetchImpl ?? fetch;
  const max = opts.maxDownloadBytes ?? 50 * 1024 * 1024;
  const timeout = opts.timeoutMs ?? 60_000;
  const token = opts.githubToken ?? process.env['GITHUB_TOKEN'];

  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-skill-fetch-'));
  const cleanup = () => fs.rm(staging, { recursive: true, force: true });

  try {
    if (source.kind === 'archive') {
      const res = await fetchHttps(doFetch, source.url, { signal: AbortSignal.timeout(timeout) });
      if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
      const buf = await readCapped(res, max);
      const zip = new AdmZip(buf);
      const dirs = findSkillDirs(zip, '');
      // A packaged skill is exactly one directory with SKILL.md at its top.
      const top = dirs.filter((d) => d !== '' && !d.includes('/'));
      if (top.length !== 1) {
        throw new Error('A .skill/.zip must contain exactly one top-level skill directory with SKILL.md');
      }
      const dirName = top[0]!;
      const dir = path.join(staging, dirName);
      await extractSkillArchive(buf, dir, { prefix: dirName });
      return { dir, dirName, pinnedSource: displayUrl(source.url), cleanup };
    }

    const headers: Record<string, string> = { 'User-Agent': 'zora-agent', 'X-GitHub-Api-Version': '2022-11-28' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const api = `https://api.github.com/repos/${source.owner}/${source.repo}`;

    // 1. Pin: resolve the ref to a full commit SHA.
    const shaRes = await fetchHttps(doFetch, `${api}/commits/${encodeURIComponent(source.ref)}`, {
      headers: { ...headers, Accept: 'application/vnd.github.sha' },
      signal: AbortSignal.timeout(timeout),
    });
    if (!shaRes.ok) throw new Error(`Could not resolve ${source.owner}/${source.repo}@${source.ref}: HTTP ${shaRes.status}`);
    const commit = (await shaRes.text()).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('GitHub did not return a commit SHA');

    // 2. Download the archive at that exact commit.
    const zipRes = await fetchHttps(doFetch, `${api}/zipball/${commit}`, {
      headers: { ...headers, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(timeout),
    });
    if (!zipRes.ok) throw new Error(`Download failed: HTTP ${zipRes.status}`);
    const buf = await readCapped(zipRes, max);
    const zip = new AdmZip(buf);
    const root = zipRoot(zip);
    const skillDirs = findSkillDirs(zip, root);

    let selected: string;
    if (source.path) {
      if (!skillDirs.includes(source.path)) {
        throw new Error(
          `No SKILL.md at ${source.path} in ${source.owner}/${source.repo}. ` +
          (skillDirs.length ? `Skills in this repo: ${skillDirs.slice(0, 30).map((d) => d || '(root)').join(', ')}` : 'This repo has no skills.'),
        );
      }
      selected = source.path;
    } else if (skillDirs.length === 1) {
      selected = skillDirs[0]!;
    } else {
      throw new Error(
        skillDirs.length === 0
          ? `${source.owner}/${source.repo} has no SKILL.md`
          : `${source.owner}/${source.repo} has ${skillDirs.length} skills; name one: ${skillDirs.slice(0, 30).join(', ')}`,
      );
    }

    // A skill at the repo root has no directory of its own; name it as its
    // SKILL.md declares (the acquirer still checks that name's format).
    let dirName = selected ? selected.split('/').pop()! : source.repo;
    if (!selected) {
      const entry = zip.getEntry(root + 'SKILL.md');
      // Same bounded inflate as extraction: no unbounded read before the caps apply.
      const md = entry ? readEntryBounded(entry, DEFAULT_EXTRACT_LIMITS.maxFileBytes).toString('utf-8') : '';
      const declared = /^---\n[\s\S]*?^name:\s*([A-Za-z0-9_-]+)\s*$/m.exec(md)?.[1];
      if (declared) dirName = declared;
    }
    const dir = path.join(staging, dirName);
    await extractSkillArchive(buf, dir, { prefix: root + selected });
    const pinnedSource = `github:${source.owner}/${source.repo}${selected ? '/' + selected : ''}@${commit}`;
    return { dir, dirName, pinnedSource, commit, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
