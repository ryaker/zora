/**
 * `zora-agent job undo <id>` (#310): replay the reversals a job recorded in its
 * `grant_applied` audit entries. Dry run unless --apply. See security/job-undo.ts
 * for the rules; there is deliberately no --force.
 */
import type { Command } from 'commander';
import path from 'node:path';
import os from 'node:os';
import { AuditLogger, securityAuditLogPath } from '../security/audit-logger.js';
import type { AuditLoggerOptions } from '../security/audit-logger.js';
import { undoJob, realUndoEnv } from '../security/job-undo.js';
import type { UndoItem, UndoEnv } from '../security/job-undo.js';
import type { PolicyEngine } from '../security/policy-engine.js';

const LABEL: Record<UndoItem['status'], string> = {
  'will-undo': 'will-undo',
  undone: 'undone',
  blocked: 'blocked',
  'not-reversible': 'not-reversible',
  denied: 'denied',
  skipped: 'skipped',
  failed: 'failed',
};

export function formatUndo(items: UndoItem[], apply: boolean): string[] {
  if (items.length === 0) return ['No reversible entries recorded for this job.'];
  const lines = items.map(i => `  ${LABEL[i.status].padEnd(14)} ${i.kind}  ${i.target}${i.reason ? `  (${i.reason})` : ''}`);
  const n = (s: UndoItem['status']) => items.filter(i => i.status === s).length;
  const summary = apply
    ? `${n('undone')} undone, ${n('blocked') + n('skipped') + n('denied') + n('failed')} left alone, ${n('not-reversible')} not reversible.`
    : `Dry run: ${n('will-undo')} would be undone. Re-run with --apply to do it.`;
  return [...lines, '', summary];
}

/** Policy gate for one inverse: path rules for every path it touches, then the command rules. */
export function policyAuthorize(engine: Pick<PolicyEngine, 'validatePath' | 'validateCommand'>): UndoEnv['authorize'] {
  return async (command, paths) => {
    for (const p of paths) {
      const v = engine.validatePath(p);
      if (!v.allowed) return { allowed: false, reason: v.reason ?? `path ${p} denied by policy` };
    }
    const c = engine.validateCommand(command);
    return c.allowed ? { allowed: true } : { allowed: false, reason: c.reason ?? 'command denied by policy' };
  };
}

export function registerJobCommands(
  program: Command,
  getAuditLogPath: () => string = () => path.join(os.homedir(), '.zora', 'audit', 'audit.jsonl'),
  auditLoggerOptions: AuditLoggerOptions | undefined,
  getEngine: () => Promise<Pick<PolicyEngine, 'validatePath' | 'validateCommand'>>,
): void {
  const job = program.command('job').description('Inspect and undo what a job did');
  job
    .command('undo')
    .description('Undo the reversible actions a job ran under a grant (dry run unless --apply)')
    .argument('<jobId>', 'Job id as shown by `zora-agent audit`')
    .option('--apply', 'Actually perform the undo (default is a dry run)')
    .option('--file <path>', 'Read this security audit log instead of the configured one')
    .action(async (jobId: string, opts: { apply?: boolean; file?: string }) => {
      const logPath = opts.file ?? securityAuditLogPath(getAuditLogPath());
      const entries = await new AuditLogger(logPath, auditLoggerOptions).readEntries({ jobId });
      const engine = await getEngine();
      const items = await undoJob(entries, jobId, realUndoEnv(policyAuthorize(engine)), opts.apply === true);
      console.log(`${opts.apply ? 'Undo' : 'Dry-run undo'} for job ${jobId}:\n`);
      for (const l of formatUndo(items, opts.apply === true)) console.log(l);
      if (items.some(i => i.status === 'failed')) process.exitCode = 1;
    });
}
