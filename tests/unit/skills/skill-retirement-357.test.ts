/**
 * #357: skills Zora made retire after going unused; the owner's never do.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { retireUnusedSkills, recordSkillUse } from '../../../src/skills/skill-retirement.js';
import { VettedSkillsLock } from '../../../src/skills/skill-acquirer.js';
import { SkillsLock } from '../../../src/skills/SkillsLock.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: vi.fn().mockReturnThis() };
  return { createLogger: vi.fn(() => l), getLogger: vi.fn(() => l), initLogger: vi.fn(() => l), resetLogger: vi.fn(), logger: l };
});

const DAY = 24 * 60 * 60 * 1000;

describe('skill retirement (#357)', () => {
  let root: string;
  let zoraHome: string;
  let installed: string;
  const t0 = new Date('2027-01-01T00:00:00Z');
  const later = (days: number) => new Date(t0.getTime() + days * DAY);

  const makeSkill = async (dir: string, name: string, mtime: Date) => {
    await fs.mkdir(path.join(dir, name), { recursive: true });
    const md = path.join(dir, name, 'SKILL.md');
    await fs.writeFile(md, `---\ndescription: ${name}\n---\nbody`);
    await fs.utimes(md, mtime, mtime);
  };

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-skill-retire-'));
    zoraHome = path.join(root, '.zora');
    installed = path.join(root, '.claude', 'skills');
    await fs.mkdir(path.join(zoraHome, 'skills'), { recursive: true });
    await fs.mkdir(installed, { recursive: true });

    // installed by install_skill
    await makeSkill(installed, 'fetched', t0);
    await new VettedSkillsLock(zoraHome).set('fetched', {
      source: 'github:o/r/fetched@' + 'a'.repeat(40), origin: 'github:o/r/fetched', treeHash: 'v1:' + 'b'.repeat(64),
      clearedBy: 'checks', vettedAt: t0.toISOString(), installPath: path.join(installed, 'fetched'),
    });
    // written by SkillSynthesizer
    await makeSkill(path.join(zoraHome, 'skills'), 'written', t0);
    await new SkillsLock(zoraHome).update('written', 'x');
    // the owner's own, in neither lock
    await makeSkill(installed, 'owners', t0);
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  const sweep = (now: Date, idleDays = 60) => retireUnusedSkills({ zoraHome, installedSkillsDir: installed, idleDays, now });

  it('the first sweep starts the clock: nothing old is retired for lack of a use record', async () => {
    expect(await sweep(later(400))).toEqual([]);
    expect(await sweep(later(430))).toEqual([]);
  });

  it('retires Zora-made skills idle past the limit, and never the owner\'s', async () => {
    await sweep(later(1));
    const out = await sweep(later(62));
    expect(out.map((r) => r.name).sort()).toEqual(['fetched', 'written']);
    await expect(fs.stat(path.join(installed, 'owners', 'SKILL.md'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(installed, 'fetched'))).rejects.toThrow();
    const retired = await fs.readdir(path.join(zoraHome, 'skills', 'retired'));
    expect(retired.sort()).toEqual([`fetched.${later(62).toISOString().slice(0, 10)}`, `written.${later(62).toISOString().slice(0, 10)}`]);
    expect(await new VettedSkillsLock(zoraHome).get('fetched')).toBeUndefined();
    expect((await new SkillsLock(zoraHome).load())['written']).toBeUndefined();
  });

  it('a recent use keeps a skill', async () => {
    await sweep(later(1));
    await recordSkillUse('fetched', zoraHome, later(40));
    const out = await sweep(later(62));
    expect(out.map((r) => r.name)).toEqual(['written']);
    await expect(fs.stat(path.join(installed, 'fetched', 'SKILL.md'))).resolves.toBeDefined();
  });

  it('0 days turns retirement off', async () => {
    await sweep(later(1));
    expect(await sweep(later(500), 0)).toEqual([]);
  });

  it('a lock entry pointing outside the skills dir is never moved', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    await makeSkill(root, 'elsewhere', t0);
    await new VettedSkillsLock(zoraHome).set('elsewhere', {
      source: 's', origin: 'o', treeHash: 'v1:' + 'c'.repeat(64), clearedBy: 'checks', vettedAt: t0.toISOString(), installPath: elsewhere,
    });
    await sweep(later(1));
    const out = await sweep(later(62));
    expect(out.map((r) => r.name)).not.toContain('elsewhere');
    await expect(fs.stat(path.join(elsewhere, 'SKILL.md'))).resolves.toBeDefined();
  });

  it('ignores names that are not plain skill names', async () => {
    await recordSkillUse('../../etc', zoraHome);
    const usage = JSON.parse(await fs.readFile(path.join(zoraHome, 'skills', 'usage.json'), 'utf8').catch(() => '{}')) as Record<string, string>;
    expect(Object.keys(usage)).not.toContain('../../etc');
  });
});
