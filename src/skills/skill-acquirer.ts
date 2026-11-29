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
export class VettedSkillsLock {
  readonly path: string;
  private static _queues = new Map<string, Promise<void>>();

  constructor(baseDir = path.join(os.homedir(), '.zora')) {
    this.path = path.join(baseDir, 'skills', 'vetted.lock.json');
  }

  async load(): Promise<VettedLockData> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.path, 'utf-8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as VettedLockData) : {};
    } catch {
      return {};
    }
  }

  async get(name: string): Promise<VettedSkillEntry | undefined> {
    return (await this.load())[name];
  }

  async set(name: string, entry: VettedSkillEntry): Promise<void> {
    const prev = VettedSkillsLock._queues.get(this.path) ?? Promise.resolve();
    const next = prev.then(async () => {
      const data = await this.load();
      data[name] = entry;
      await fs.mkdir(path.dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf-8');
      await fs.rename(tmp, this.path);
    });
    VettedSkillsLock._queues.set(this.path, next.catch(() => {}));
    await next;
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
  const entry = await lock.get(name);
  if (!entry) return { ok: true, vetted: false };
  const now = await hashSkillTree(skillDir).catch(() => 'unreadable');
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

    // Name guard: an existing skill may only be replaced by the same origin.
    const existing = await fs.stat(path.join(skillsDir, name)).then(() => true, () => false);
    const prior = await lock.get(name);
    if (existing && (!prior || prior.origin !== originOf(fetched.pinnedSource))) {
      return {
        ...base,
        decision: 'hold',
        installed: false,
        reasons: [`A skill named "${name}" is already installed${prior ? ` from ${prior.origin}` : ' (not by install_skill)'}; refusing to replace it with one from another source`],
        report: '',
      };
    }

    const vet = await vetSkillDir(fetched.dir, opts.vet);
    const result: AcquireResult = { ...base, decision: vet.decision, installed: false, reasons: vet.reasons, report: vet.report };
    if (opts.dryRun) return result;

    if (vet.decision === 'install') {
      const installPath = await placeSkillDir(fetched.dir, skillsDir, name);
      await lock.set(name, {
        source: fetched.pinnedSource,
        origin: originOf(fetched.pinnedSource),
        commit: fetched.commit,
        treeHash: await hashSkillTree(installPath),
        clearedBy: vet.clearedBy ?? 'checks',
        vettedAt: new Date().toISOString(),
        installPath,
      });
      return { ...result, installed: true, installPath };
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
