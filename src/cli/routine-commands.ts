/**
 * Routine CLI (#332): `zora-agent routine list|pause|resume`.
 *
 * Read and pause only. Pausing writes `enabled = false` into the routine's own
 * TOML under <base>/routines; RoutineManager already skips routines with
 * enabled = false, so no authorization or policy.toml semantics change. The
 * daemon reads routine files at start-up, so a change applies on its next
 * start (said so in the output rather than implied to be live).
 *
 * Not shown: next run and last result. Neither is persisted anywhere today.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { Command } from 'commander';
import * as smol from 'smol-toml';

export interface RoutineRow {
  name: string;
  file: string;
  trigger: string;
  when: string;
  enabled: boolean;
}

/** Routine names become file lookups; refuse anything that is not a plain name. */
const NAME_RE = /^[A-Za-z0-9._-]+$/;

export async function listRoutines(routinesDir: string): Promise<RoutineRow[]> {
  let files: string[];
  try {
    files = (await fs.readdir(routinesDir)).filter((f) => f.endsWith('.toml')).sort();
  } catch {
    return [];
  }
  const rows: RoutineRow[] = [];
  for (const f of files) {
    try {
      const raw = smol.parse(await fs.readFile(path.join(routinesDir, f), 'utf8')) as Record<string, unknown>;
      const r = raw['routine'] as Record<string, unknown> | undefined;
      if (!r || typeof r['name'] !== 'string') continue;
      const trigger = r['trigger'] === 'file_change' ? 'file_change' : 'cron';
      rows.push({
        name: r['name'],
        file: f,
        trigger,
        when: String(trigger === 'file_change' ? r['watch_path'] ?? '' : r['schedule'] ?? ''),
        enabled: r['enabled'] !== false,
      });
    } catch {
      // A malformed file must not hide the others.
    }
  }
  return rows;
}

/**
 * Set `enabled` in the [routine] table by editing that one line, so comments
 * and layout in the user's file survive. Returns the new text.
 */
export function setEnabledText(text: string, enabled: boolean): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^\s*\[routine\]\s*(#.*)?$/.test(l));
  if (start < 0) throw new Error('no [routine] table');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i]!)) { end = i; break; }
  }
  const value = `enabled = ${enabled}`;
  for (let i = start + 1; i < end; i++) {
    if (/^\s*enabled\s*=/.test(lines[i]!)) {
      lines[i] = value;
      return lines.join('\n');
    }
  }
  lines.splice(start + 1, 0, value);
  return lines.join('\n');
}

export async function setRoutineEnabled(routinesDir: string, name: string, enabled: boolean): Promise<boolean> {
  if (!NAME_RE.test(name)) return false;
  const row = (await listRoutines(routinesDir)).find((r) => r.name === name);
  if (!row) return false;
  const file = path.join(routinesDir, row.file);
  const next = setEnabledText(await fs.readFile(file, 'utf8'), enabled);
  smol.parse(next); // never write a file that no longer parses
  await fs.writeFile(file, next, 'utf8');
  return true;
}

export function registerRoutineCommands(
  program: Command,
  getBaseDir: () => string = () => path.join(os.homedir(), '.zora'),
): void {
  const routine = program.command('routine').description('List, pause or resume routines');
  const dir = () => path.join(getBaseDir(), 'routines');

  routine.command('list').description('List routines and whether they are enabled').action(async () => {
    const rows = await listRoutines(dir());
    if (!rows.length) {
      console.log('No routines found.');
      return;
    }
    for (const r of rows) {
      console.log(`${r.enabled ? 'enabled ' : 'PAUSED  '} ${r.name}  [${r.trigger}] ${r.when}`);
    }
  });

  for (const [verb, enabled] of [['pause', false], ['resume', true]] as const) {
    routine.command(`${verb} <name>`).description(`${verb === 'pause' ? 'Pause' : 'Resume'} a routine (applies on the daemon's next start)`).action(async (name: string) => {
      if (!(await setRoutineEnabled(dir(), name, enabled))) {
        console.error(`No routine named "${name}".`);
        process.exitCode = 1;
        return;
      }
      console.log(`Routine "${name}" ${enabled ? 'resumed' : 'paused'}. Restart the daemon for it to take effect.`);
    });
  }
}
