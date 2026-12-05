/**
 * Kill dates for skills Zora made herself (#357).
 *
 * Zora writes skills (SkillSynthesizer → ~/.zora/skills/, listed in
 * skills.lock.json) and installs them (install_skill → ~/.claude/skills/,
 * listed in vetted.lock.json). Nothing ever removed one, so they pile up and
 * every one of them is offered to the model on every task.
 *
 * Use is recorded when a skill is loaded (invoke_skill, or the SDK's own
 * Skill tool). A skill Zora made that has not been used for `idleDays` since
 * it was last used or made is retired: moved to ~/.zora/skills/retired/ (not
 * deleted, so nothing is lost) and dropped from its lock. Skills the owner
 * put in place by hand are in neither lock and are never touched.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { VettedSkillsLock } from './skill-acquirer.js';
import { SkillsLock } from './SkillsLock.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('skill-retirement');

export const DEFAULT_SKILL_IDLE_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Skill names are directory names; refuse anything that could walk out of one. */
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

type UsageData = Record<string, string>;
/** When use tracking began; not a skill name (names start with a letter or digit). */
const SINCE_KEY = '_tracking_since';

function usagePath(zoraHome: string): string {
  return path.join(zoraHome, 'skills', 'usage.json');
}

async function loadUsage(zoraHome: string): Promise<UsageData> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(usagePath(zoraHome), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === 'string')) as UsageData;
    }
  } catch {
    // Missing or damaged: worst case a used skill looks idle since it was made.
  }
  return {};
}

async function saveUsage(zoraHome: string, data: UsageData): Promise<void> {
  const file = usagePath(zoraHome);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, file);
}

let usageQueue: Promise<unknown> = Promise.resolve();

/** Serialise read-modify-write of usage.json within this process. */
function withUsage<T>(zoraHome: string, fn: (d: UsageData) => T): Promise<T> {
  const run = usageQueue.then(async () => {
    const data = await loadUsage(zoraHome);
    const out = fn(data);
    await saveUsage(zoraHome, data);
    return out;
  });
  usageQueue = run.catch(() => {});
  return run;
}

/** Note that a skill was just used. Best effort: never throws. */
export async function recordSkillUse(name: string, zoraHome = path.join(os.homedir(), '.zora'), now = new Date()): Promise<void> {
  if (typeof name !== 'string' || !SKILL_NAME_RE.test(name)) return;
  try {
    await withUsage(zoraHome, (d) => { d[name] = now.toISOString(); });
  } catch (err) {
    log.debug({ err, skill: name }, 'Could not record skill use');
  }
}

export interface RetiredSkill {
  name: string;
  from: string;
  to: string;
  kind: 'installed' | 'synthesized';
}

export interface RetireOptions {
  zoraHome?: string;
  /** Where install_skill puts skills. Default ~/.claude/skills. */
  installedSkillsDir?: string;
  idleDays?: number;
  now?: Date;
}

async function mtimeOf(p: string): Promise<number | undefined> {
  try {
    return (await fs.stat(p)).mtimeMs;
  } catch {
    return undefined;
  }
}

/** True when `dir` is exactly `<parent>/<name>`: no symlink games, no nesting. */
function isDirectChild(parent: string, dir: string, name: string): boolean {
  return path.resolve(dir) === path.join(path.resolve(parent), name);
}

async function moveDir(from: string, to: string): Promise<void> {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.rename(from, to);
  } catch (err) {
    // ~/.claude and ~/.zora can sit on different volumes.
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await fs.cp(from, to, { recursive: true, verbatimSymlinks: true });
    await fs.rm(from, { recursive: true, force: true });
  }
}

/**
 * Retire skills Zora made that have gone unused for `idleDays`. Returns what
 * was moved. A skill that cannot be moved is left in place and logged.
 */
export async function retireUnusedSkills(opts: RetireOptions = {}): Promise<RetiredSkill[]> {
  const zoraHome = opts.zoraHome ?? path.join(os.homedir(), '.zora');
  const installedDir = opts.installedSkillsDir ?? path.join(os.homedir(), '.claude', 'skills');
  const idleDays = opts.idleDays ?? DEFAULT_SKILL_IDLE_DAYS;
  if (!(idleDays > 0)) return [];
  const now = (opts.now ?? new Date()).getTime();
  const cutoff = now - idleDays * DAY_MS;
  // Use was not recorded before #357. The first sweep starts the clock now,
  // so a skill used yesterday is not retired for lack of a record.
  let usage = await loadUsage(zoraHome);
  if (!usage[SINCE_KEY] || Number.isNaN(Date.parse(usage[SINCE_KEY]!))) {
    usage = await withUsage(zoraHome, (d) => { d[SINCE_KEY] = new Date(now).toISOString(); return { ...d }; });
  }
  const since = Date.parse(usage[SINCE_KEY]!);
  const lastUse = (name: string) => Math.max(since, usage[name] ? Date.parse(usage[name]!) || 0 : 0);
  const stamp = new Date(now).toISOString().slice(0, 10);
  const retiredRoot = path.join(zoraHome, 'skills', 'retired');
  const retired: RetiredSkill[] = [];

  // Installed by install_skill. A damaged lock throws here, and nothing is retired.
  // The decision, the move and the lock write happen under the vetted lock,
  // so an install_skill reinstall in between can't be moved or lose its entry.
  const vetted = new VettedSkillsLock(zoraHome);
  const idle = (entry: { vettedAt: string }, name: string) => {
    const made = Date.parse(entry.vettedAt);
    return Math.max(Number.isNaN(made) ? 0 : made, lastUse(name)) <= cutoff;
  };
  for (const name of Object.keys(await vetted.load())) {
    if (!SKILL_NAME_RE.test(name)) continue;
    try {
      const done = await vetted.exclusive(async () => {
        const data = await vetted.load();
        const entry = data[name];
        if (!entry || !isDirectChild(installedDir, entry.installPath, name) || !idle(entry, name)) return null;
        if ((await mtimeOf(entry.installPath)) === undefined) return null;
        const to = path.join(retiredRoot, `${name}.${stamp}`);
        await moveDir(entry.installPath, to);
        delete data[name];
        await vetted.write(data);
        return { name, from: entry.installPath, to, kind: 'installed' as const };
      });
      if (done) retired.push(done);
    } catch (err) {
      log.warn({ err, skill: name }, 'Could not retire an unused installed skill');
    }
  }

  // Written by SkillSynthesizer.
  const synthLock = new SkillsLock(zoraHome);
  const synth = await synthLock.load();
  const synthDir = path.join(zoraHome, 'skills');
  const synthRetired: string[] = [];
  for (const name of Object.keys(synth)) {
    if (!SKILL_NAME_RE.test(name) || name === 'retired') continue;
    const dir = path.join(synthDir, name);
    const made = await mtimeOf(path.join(dir, 'SKILL.md'));
    if (made === undefined) continue;
    const last = Math.max(made, lastUse(name));
    if (last > cutoff) continue;
    const to = path.join(retiredRoot, `${name}.${stamp}`);
    try {
      await moveDir(dir, to);
      synthRetired.push(name);
      retired.push({ name, from: dir, to, kind: 'synthesized' });
    } catch (err) {
      log.warn({ err, skill: name }, 'Could not retire an unused synthesized skill');
    }
  }
  if (synthRetired.length) await synthLock.remove(synthRetired);

  if (retired.length) {
    await withUsage(zoraHome, (d) => { for (const r of retired) delete d[r.name]; }).catch(() => {});
  }
  return retired;
}
