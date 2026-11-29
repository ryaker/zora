/**
 * SkillAcquirer — fetch → vet → install, with no human in the loop (#297).
 *
 * The flow Zora runs when she decides she wants a skill:
 *   1. fetchSkill(): stage it privately, pinned to a commit SHA.
 *   2. validate: SKILL.md present, declared name matches the directory.
 *   3. name guard: never overwrite a skill that came from somewhere else.
 *      An attacker's skill called `commit` must not replace Rich's own.
 *   4. vetSkillDir(): layered checks (see skill-vetter.ts).
 *   5. install → copy into the skills dir and record a VettedLock entry
 *      (source, commit, tree hash, verdict); invoke_skill later refuses the
 *      skill if its files no longer match that hash.
 *      hold    → copy into ~/.zora/quarantine/skills/ (outside every skill
 *                layer), never loaded.
 *      block   → discarded.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fetchSkill, parseSkillSource, type FetchOptions } from './skill-fetcher.js';
import { vetSkillDir, hashSkillTree, type VetOptions, type VetResult } from './skill-vetter.js';
import { placeSkillDir, readSkillName } from './skill-installer.js';

// ─── Vetted lock ─────────────────────────────────────────────────────────────

export interface VettedSkillEntry {
  /** Pinned source (`github:o/r/path@sha` or URL). */
  source: string;
  /** Source without the pin, used to recognise updates of the same skill. */
  origin: string;
  commit?: string;
  treeHash: string;
  clearedBy: 'checks' | 'escalation';
  vettedAt: string;
  installPath: string;
}

export type VettedLockData = Record<string, VettedSkillEntry>;

/**
 * ~/.zora/skills/vetted.lock.json. Separate from skills.lock.json (which maps
 * synthesized skill slugs to a SKILL.md hash) so neither format changes.
 */
// ─── Cross-process lock ──────────────────────────────────────────────────────

interface LockOwner { pid: number; host: string; token: string }

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else, so it is alive.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readOwner(file: string): Promise<LockOwner | null> {
  try {
    const o = JSON.parse(await fs.readFile(file, 'utf-8')) as Partial<LockOwner>;
    return typeof o.pid === 'number' && typeof o.host === 'string' && typeof o.token === 'string' ? (o as LockOwner) : null;
  } catch {
    return null;
  }
}

/**
 * #297 review: a lock that is never taken from a live holder.
 *
 * The lock is a file created with link(), which is atomic and create-only, so
 * it never exists without its owner record. A waiter reclaims it only when the
 * owner is a dead process on this host (never by age, so a slow holder keeps
 * it). Ordinary waiters only ever create; removal happens only under a
 * second create-only reclaim lock, after re-reading that the lock still
 * belongs to the same dead owner. The reclaim lock is never itself reclaimed
 * (see below). A lock
 * from another host, or one this process cannot read, is never reclaimed: the
 * wait times out and names the file to remove.
 */
export async function acquireFileLock(lockFile: string, timeoutMs = 15_000): Promise<() => Promise<void>> {
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  const me: LockOwner = { pid: process.pid, host: os.hostname(), token: crypto.randomUUID() };
  const tmp = `${lockFile}.${me.token}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(me), 'utf-8');
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      try {
        await fs.link(tmp, lockFile);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      const owner = await readOwner(lockFile);
      if (owner && owner.host === me.host && !processAlive(owner.pid)) {
        // Reclaim only while holding the reclaim lock, and only if the lock
        // still belongs to that same dead owner, so a reclaimer can never
        // remove a lock that a live process took a moment ago.
        const guard = `${lockFile}.reclaim`;
        if (await fs.link(tmp, guard).then(() => true, () => false)) {
          try {
            if ((await readOwner(lockFile))?.token === owner.token) await fs.rm(lockFile, { force: true });
          } finally {
            await fs.rm(guard, { force: true });
          }
          continue;
        }
        // The guard itself is never reclaimed automatically: recovering it
        // would need the same race-free recovery it exists to provide. Its
        // holder dying inside a few syscalls is rare enough to leave to a
        // person, and the timeout below names the file.
      }
      if (Date.now() > deadline) {
        const guard = `${lockFile}.reclaim`;
        const stuck = await fs.access(guard).then(() => ` and ${guard} (left by a crashed reclaim)`, () => '');
        throw new Error(`Timed out waiting for ${lockFile}` + (owner ? ` (held by pid ${owner.pid} on ${owner.host})` : '') + `${stuck}; remove them if no Zora process is running`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    await fs.rm(tmp, { force: true });
  }
  return async () => {
    // Remove only our own lock, never one that replaced it.
    if ((await readOwner(lockFile))?.token === me.token) await fs.rm(lockFile, { force: true });
  };
}

/** The only tree-hash format hashSkillTree() emits; anything else in the lock is corruption (#297). */
const TREE_HASH_RE = /^v1:[0-9a-f]{64}$/;

export class VettedSkillsLock {
  readonly path: string;
  private static _queues = new Map<string, Promise<unknown>>();

  constructor(baseDir = path.join(os.homedir(), '.zora')) {
    this.path = path.join(baseDir, 'skills', 'vetted.lock.json');
  }

  /**
   * Fail closed (#297 review): only a lock file that does not exist yet reads
   * as empty. Unreadable, malformed or structurally wrong data throws, because
   * "{}" would make every vetted skill look unvetted and skip its hash check.
   */
  async load(): Promise<VettedLockData> {
    let raw: string;
    try {
      raw = await fs.readFile(this.path, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new Error(`Vetted skills lock is unreadable: ${(err as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Vetted skills lock is corrupt (not JSON)');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Vetted skills lock is corrupt (not an object)');
    for (const [k, v] of Object.entries(parsed)) {
      const e = v as Partial<VettedSkillEntry> | null;
      if (!e || typeof e !== 'object' || typeof e.treeHash !== 'string' || !TREE_HASH_RE.test(e.treeHash) || typeof e.origin !== 'string' || typeof e.source !== 'string') {
        throw new Error(`Vetted skills lock is corrupt (entry "${k}")`);
      }
    }
    return parsed as VettedLockData;
  }

  async get(name: string): Promise<VettedSkillEntry | undefined> {
    return (await this.load())[name];
  }

  /**
   * Run `fn` holding both an in-process queue and a cross-process lock
   * file (acquireFileLock), so a daemon and a CLI run cannot interleave
   * read-modify-write cycles or install the same name at once.
   */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = VettedSkillsLock._queues.get(this.path) ?? Promise.resolve();
    const run = prev.then(async () => {
      const release = await acquireFileLock(`${this.path}.lck`);
      try {
        return await fn();
      } finally {
        await release();
      }
    });
    VettedSkillsLock._queues.set(this.path, run.catch(() => {}));
    return run;
  }

  /** Write a whole lock; call only inside exclusive(). */
  async write(data: VettedLockData): Promise<void> {
    const tmp = `${this.path}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf-8');
    await fs.rename(tmp, this.path);
  }

  async set(name: string, entry: VettedSkillEntry | undefined): Promise<void> {
    await this.exclusive(async () => {
      const data = await this.load();
      if (entry) data[name] = entry;
      else delete data[name];
      await this.write(data);
    });
  }
}

/** Strip the `@<sha>` pin so updates from the same repo/path are recognised. */
export function originOf(pinned: string): string {
  return pinned.startsWith('github:') ? pinned.replace(/@[0-9a-f]{40}$/, '') : pinned;
}

/**
 * Called by invoke_skill before loading. A skill with no lock entry was not
 * installed by this path (the user's own, or synthesized) and is not judged
 * here; one with an entry must still match the hash it was vetted at.
 */
export async function verifyVettedSkill(
  name: string,
  skillDir: string,
  lock = new VettedSkillsLock(),
): Promise<{ ok: true; vetted: boolean } | { ok: false; reason: string }> {
  let entry: VettedSkillEntry | undefined;
  try {
    entry = await lock.get(name);
  } catch (err) {
    // A damaged lock could be hiding any entry, so nothing loads until it is fixed.
    return { ok: false, reason: `${(err as Error).message}; refusing to load skills until it is repaired` };
  }
  if (!entry) return { ok: true, vetted: false };
  // #297 review: a hashing failure is its own refusal, never a sentinel string
  // that a crafted lock entry could equal.
  let now: string;
  try {
    now = await hashSkillTree(skillDir);
  } catch (err) {
    return { ok: false, reason: `Skill "${name}" could not be hashed for its integrity check: ${(err as Error).message}` };
  }
  if (now !== entry.treeHash) {
    return { ok: false, reason: `Skill "${name}" changed after it was vetted (installed from ${entry.source}). Reinstall it with install_skill to re-vet.` };
  }
  return { ok: true, vetted: true };
}

// ─── Acquire ─────────────────────────────────────────────────────────────────

export interface AcquireOptions {
  vet: VetOptions;
  fetch?: FetchOptions;
  /** Where installed skills go. Default ~/.claude/skills (what list/invoke_skill read). */
  skillsDir?: string;
  /** Zora home for the lock and quarantine. Default ~/.zora. */
  zoraHome?: string;
  /** Vet only. */
  dryRun?: boolean;
}

export interface AcquireResult {
  skillName: string;
  source: string;
  decision: VetResult['decision'];
  installed: boolean;
  installPath?: string;
  quarantinePath?: string;
  reasons: string[];
  report: string;
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export async function acquireSkill(rawSource: string, opts: AcquireOptions): Promise<AcquireResult> {
  const source = parseSkillSource(rawSource);
  const fetched = await fetchSkill(source, opts.fetch);
  const zoraHome = opts.zoraHome ?? path.join(os.homedir(), '.zora');
  const skillsDir = opts.skillsDir ?? path.join(os.homedir(), '.claude', 'skills');
  const lock = new VettedSkillsLock(zoraHome);

  try {
    const skillMd = path.join(fetched.dir, 'SKILL.md');
    await fs.access(skillMd).catch(() => { throw new Error(`No SKILL.md in ${fetched.pinnedSource}`); });
    const declared = await readSkillName(skillMd);
    if (declared && declared !== fetched.dirName) {
      throw new Error(`SKILL.md declares name "${declared}" but the directory is "${fetched.dirName}"; per spec they must match`);
    }
    const name = declared ?? fetched.dirName;
    if (!SKILL_NAME_RE.test(name)) throw new Error(`Invalid skill name: ${name}`);

    const base = { skillName: name, source: fetched.pinnedSource };

    const origin = originOf(fetched.pinnedSource);
    const installPathFor = path.join(skillsDir, name);
    /** Name guard: an existing skill may only be replaced by the same origin. */
    const guard = async (): Promise<string | null> => {
      const existing = await fs.stat(installPathFor).then(() => true, () => false);
      const prior = await lock.get(name);
      return existing && (!prior || prior.origin !== origin)
        ? `A skill named "${name}" is already installed${prior ? ` from ${prior.origin}` : ' (not by install_skill)'}; refusing to replace it with one from another source`
        : null;
    };

    // Checked early to avoid spending a review on a skill that cannot land.
    const early = await guard();
    if (early) return { ...base, decision: 'hold', installed: false, reasons: [early], report: '' };

    const vet = await vetSkillDir(fetched.dir, opts.vet);
    const result: AcquireResult = { ...base, decision: vet.decision, installed: false, reasons: vet.reasons, report: vet.report };
    if (opts.dryRun) return result;

    if (vet.decision === 'install') {
      // Re-check, record and place as one critical section (#297 review): the
      // guard is repeated because vetting took time, and the lock entry is
      // written *before* the files appear so an installed skill is never
      // visible without its integrity record. If placement fails, the prior
      // entry is restored (placeSkillDir keeps the old directory on failure).
      return await lock.exclusive(async () => {
        const late = await guard();
        if (late) return { ...result, decision: 'hold' as const, reasons: [...result.reasons, late] };
        const data = await lock.load();
        const prior = data[name];
        data[name] = {
          source: fetched.pinnedSource,
          origin,
          commit: fetched.commit,
          treeHash: await hashSkillTree(fetched.dir),
          clearedBy: vet.clearedBy ?? 'checks',
          vettedAt: new Date().toISOString(),
          installPath: installPathFor,
        };
        await lock.write(data);
        let installPath: string;
        try {
          installPath = await placeSkillDir(fetched.dir, skillsDir, name);
        } catch (err) {
          if (prior) data[name] = prior;
          else delete data[name];
          await lock.write(data);
          throw err;
        }
        return { ...result, installed: true, installPath };
      });
    }

    if (vet.decision === 'hold') {
      const qName = `${name}@${(fetched.commit ?? crypto.createHash('sha256').update(fetched.pinnedSource).digest('hex')).slice(0, 12)}`;
      const qDir = path.join(zoraHome, 'quarantine', 'skills');
      const quarantinePath = await placeSkillDir(fetched.dir, qDir, qName);
      await fs.writeFile(
        path.join(qDir, `${qName}.verdict.txt`),
        `${fetched.pinnedSource}\n${new Date().toISOString()}\n\n${vet.report}\n`,
        'utf-8',
      );
      return { ...result, quarantinePath };
    }

    return result;
  } finally {
    await fetched.cleanup();
  }
}
