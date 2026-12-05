/**
 * IMPOSSIBLE list CLI (#357): `zora-agent impossible list|rerun`.
 *
 * `list` reads ~/.zora/state/impossible.json: the tasks Zora failed, which
 * model failed them and whether a later model solved them.
 *
 * `rerun` reruns the open entries now on the configured main model, the same
 * way the daemon does after a model change: read-only, never as the owner.
 * Use it to try a candidate model: point the main provider at it in
 * config.toml, run this, and compare.
 */

import path from 'node:path';
import os from 'node:os';
import type { Command } from 'commander';
import { ImpossibleList, type ImpossibleEntry } from '../orchestrator/impossible-list.js';
import type { SweepSummary } from '../orchestrator/impossible-list.js';

export interface ImpossibleRerunner {
  rerunImpossible(opts: { force?: boolean; limit?: number }): Promise<SweepSummary>;
  shutdown(): Promise<void>;
}

export function formatEntry(e: ImpossibleEntry): string {
  const status = e.solved ? `solved by ${e.solved.model} on ${e.solved.at.slice(0, 10)}` : `open, last failed on ${e.failedOn}`;
  const task = e.task.replace(/\s+/g, ' ');
  return [
    `${e.id}  ${status}  (failed ${e.failures}x live, ${e.attempts.length} attempt(s) logged, from ${e.origin})`,
    `  task:   ${task.length > 160 ? task.slice(0, 157) + '...' : task}`,
    `  reason: ${e.reason}`,
  ].join('\n');
}

export function registerImpossibleCommands(
  program: Command,
  boot: () => Promise<ImpossibleRerunner>,
  getBaseDir: () => string | Promise<string> = () => path.join(os.homedir(), '.zora'),
): void {
  const cmd = program.command('impossible').description('Tasks Zora failed, rerun when the main model changes');

  cmd.command('list')
    .description('Show the IMPOSSIBLE list')
    .option('--open', 'only entries no model has solved yet')
    .action(async (opts: { open?: boolean }) => {
      const data = await new ImpossibleList(await getBaseDir()).load();
      const entries = opts.open ? data.entries.filter((e) => !e.solved) : data.entries;
      if (entries.length === 0) {
        console.log(opts.open ? 'No open entries.' : 'The IMPOSSIBLE list is empty.');
        return;
      }
      console.log(entries.map(formatEntry).join('\n\n'));
      if (data.lastSweepModel) console.log(`\nLast rerun on ${data.lastSweepModel}${data.lastSweepAt ? ` at ${data.lastSweepAt}` : ''}.`);
    });

  cmd.command('rerun')
    .description('Rerun open entries now on the main model (read-only)')
    .option('--limit <n>', 'at most this many entries', (v) => parseInt(v, 10))
    .action(async (opts: { limit?: number }) => {
      const orch = await boot();
      let code = 0;
      try {
        const s = await orch.rerunImpossible({ force: true, limit: opts.limit });
        console.log(s.ran === 0 ? 'Nothing to rerun.' : `Reran ${s.ran}: ${s.solved.length} now pass, ${s.stillFailing} still open.`);
      } catch (err) {
        console.error(`Rerun failed: ${err instanceof Error ? err.message : String(err)}`);
        code = 1;
      } finally {
        await orch.shutdown();
        process.exit(code);
      }
    });
}
