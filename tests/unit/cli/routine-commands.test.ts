/** #332 — routine list|pause|resume edits only `enabled`. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as smol from 'smol-toml';
import { registerRoutineCommands, setEnabledText } from '../../../src/cli/routine-commands.js';

let base: string;
let out: string[];
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'routine-cli-'));
  await fs.mkdir(path.join(base, 'routines'));
  out = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { out.push(a.join(' ')); });
  process.exitCode = undefined;
});
afterEach(async () => { vi.restoreAllMocks(); process.exitCode = undefined; await fs.rm(base, { recursive: true, force: true }); });

const FILE = '# my note\n[routine]\nname = "daily"\nschedule = "0 9 * * *"\n\n[task]\nprompt = "hi"\n';
const run = async (...a: string[]) => {
  const p = new Command();
  registerRoutineCommands(p, () => base);
  await p.parseAsync(['node', 'zora', 'routine', ...a]);
};

describe('routine CLI (#332)', () => {
  it('lists, pauses and resumes, keeping comments and the [task] table', async () => {
    const f = path.join(base, 'routines', 'daily.toml');
    await fs.writeFile(f, FILE);
    await run('list');
    expect(out.join('\n')).toMatch(/enabled\s+daily.*0 9/);
    await run('pause', 'daily');
    const paused = await fs.readFile(f, 'utf8');
    expect(paused).toContain('# my note');
    expect(paused).toContain('prompt = "hi"');
    expect((smol.parse(paused) as any).routine.enabled).toBe(false);
    out.length = 0;
    await run('list');
    expect(out.join('\n')).toMatch(/PAUSED\s+daily/);
    await run('resume', 'daily');
    expect((smol.parse(await fs.readFile(f, 'utf8')) as any).routine.enabled).toBe(true);
  });

  it('replaces an existing enabled line instead of duplicating it', () => {
    const t = setEnabledText('[routine]\nname = "a"\nenabled = true\n[task]\nenabled = "x"\n', false);
    expect(t).toBe('[routine]\nname = "a"\nenabled = false\n[task]\nenabled = "x"\n');
  });

  it('unknown or path-like names fail without touching files', async () => {
    await fs.writeFile(path.join(base, 'routines', 'daily.toml'), FILE);
    await run('pause', '../daily');
    expect(process.exitCode).toBe(1);
    expect(await fs.readFile(path.join(base, 'routines', 'daily.toml'), 'utf8')).toBe(FILE);
  });

  it('says so when there are none', async () => {
    await run('list');
    expect(out.join('\n')).toContain('No routines found');
  });
});
