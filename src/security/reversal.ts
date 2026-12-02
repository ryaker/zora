/**
 * Reversal records for per-job grants (#310, slice of #233).
 *
 * When a grant covers an action we can safely undo, the `grant_applied` audit
 * entry carries a `reversal` field, written BEFORE the action runs. A later
 * `zora-agent job undo <id>` replays the inverses. v1 covers exactly three
 * action kinds; everything else is recorded as `not_reversible` so the dry run
 * can say so instead of silently omitting it:
 *   - file create  (undo = delete, only if the content is still what we wrote)
 *   - file move    (undo = move back, only if nothing changed on either side)
 *   - git commit   (undo = `git revert`, never reset/force/push)
 *
 * Nothing here loosens policy: recording is passive, and undo runs each inverse
 * through PolicyEngine validation (see job-undo.ts).
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';

export type Reversal =
  | { kind: 'file_create'; path: string; sha256: string }
  | { kind: 'file_move'; from: string; to: string; sha256: string }
  | { kind: 'git_commit'; repo: string; baseHead: string }
  | { kind: 'not_reversible'; reason: string };

/** Reversal as stored in an audit entry: the record plus the id that links the later outcome entry. */
export type ReversalRecord = Reversal & { reversalId: string };

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Shell metacharacters that let one string run more than the command we parsed. */
const COMPOUND_RE = /[;&|`$<>\n\r(){}*?[\]\\"'~]/;

/** `mv SRC DST` with no flags and no shell syntax; null when anything is ambiguous. */
export function parseSimpleMv(command: string): { from: string; to: string } | null {
  if (COMPOUND_RE.test(command)) return null;
  const args = command.trim().split(/\s+/);
  if (args[0] !== 'mv' || args.length !== 3) return null;
  const [, from, to] = args as [string, string, string];
  if (from.startsWith('-') || to.startsWith('-')) return null;
  return { from, to };
}

/** `git commit ...` with no shell syntax. `--amend` rewrites history, so it is not reversible by revert. */
export function parseSimpleGitCommit(command: string): { amend: boolean } | null {
  if (/[;&|`$<>\n\r(){}]/.test(command)) return null;
  const args = command.trim().split(/\s+/);
  if (args[0] !== 'git' || args[1] !== 'commit') return null;
  return { amend: args.includes('--amend') };
}

export interface ReversalEnv {
  cwd: string;
  exists(p: string): Promise<boolean>;
  gitHead(repo: string): Promise<string | null>;
}

export const realReversalEnv = (cwd: string = process.cwd()): ReversalEnv => ({
  cwd,
  exists: async (p) => fs.access(p).then(() => true, () => false),
  gitHead: (repo) => gitOut(repo, ['rev-parse', 'HEAD']).then(r => (r.code === 0 ? r.stdout.trim() : null)),
});

export function gitOut(repo: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: repo, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * Work out the inverse of an action BEFORE it runs. Never throws: any doubt
 * yields `not_reversible`, which the dry run reports and undo never touches.
 */
export async function buildReversal(
  action: string,
  tool: string,
  input: Record<string, unknown>,
  env: ReversalEnv,
): Promise<Reversal> {
  try {
    if (action === 'write_file') {
      const p = input['file_path'] ?? input['path'];
      const content = input['content'];
      if (typeof p !== 'string' || typeof content !== 'string') return { kind: 'not_reversible', reason: 'write target or content not a plain string' };
      const abs = path.resolve(env.cwd, p);
      if (await env.exists(abs)) return { kind: 'not_reversible', reason: 'overwrites an existing file (original content is not kept)' };
      return { kind: 'file_create', path: abs, sha256: sha256Hex(content) };
    }
    if (action === 'edit_file') return { kind: 'not_reversible', reason: 'in-place edit (original content is not kept)' };

    const command = typeof input['command'] === 'string' ? input['command'] : '';
    if (action === 'shell_exec') {
      const mv = parseSimpleMv(command);
      if (!mv) return { kind: 'not_reversible', reason: 'shell command is not a plain file move' };
      const from = path.resolve(env.cwd, mv.from);
      const to = path.resolve(env.cwd, mv.to);
      const st = await fs.stat(from).catch(() => null);
      if (!st?.isFile()) return { kind: 'not_reversible', reason: 'move source is not a regular file (v1 moves files only)' };
      if (await env.exists(to)) return { kind: 'not_reversible', reason: 'move destination already exists (would overwrite or move into a directory)' };
      return { kind: 'file_move', from, to, sha256: sha256Hex(await fs.readFile(from)) };
    }
    if (action === 'git_operation') {
      const c = parseSimpleGitCommit(command);
      if (!c) return { kind: 'not_reversible', reason: 'git operation is not a plain commit' };
      if (c.amend) return { kind: 'not_reversible', reason: 'git commit --amend rewrites history' };
      const head = await env.gitHead(env.cwd);
      if (!head) return { kind: 'not_reversible', reason: 'not a git repository with a HEAD commit' };
      return { kind: 'git_commit', repo: env.cwd, baseHead: head };
    }
    return { kind: 'not_reversible', reason: `${tool} is not a reversible action kind in v1` };
  } catch (err) {
    return { kind: 'not_reversible', reason: `could not record a reversal: ${(err as Error).message}` };
  }
}

/**
 * #310: a commit counts as this job's only when it is not baseHead and its sole
 * parent is baseHead. A `git commit` that did nothing (nothing staged, hook
 * rejected) leaves HEAD == baseHead, which must never be recorded or reverted.
 */
export async function ownCommit(
  git: (repo: string, args: string[]) => Promise<{ code: number; stdout: string }>,
  repo: string,
  baseHead: string,
  sha: string,
): Promise<boolean> {
  if (!sha || sha === baseHead) return false;
  const r = await git(repo, ['rev-list', '--parents', '-n', '1', sha]);
  if (r.code !== 0) return false;
  const parts = r.stdout.trim().split(/\s+/);
  return parts.length === 2 && parts[0] === sha && parts[1] === baseHead;
}
