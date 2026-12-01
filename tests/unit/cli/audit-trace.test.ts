/** #333 — `audit --job X --trace`: read-only "why was this allowed" timeline. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerAuditCommands, formatTrace, traceForTool } from '../../../src/cli/audit-commands.js';
import { AuditLogger, securityAuditLogPath } from '../../../src/security/audit-logger.js';

let dir: string;
let logPath: string;
let out: string[];
let err: string[];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-trace-'));
  logPath = path.join(dir, 'audit.jsonl');
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
  process.exitCode = undefined;
});
afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await fs.rm(dir, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<void> {
  const program = new Command();
  registerAuditCommands(program, () => logPath);
  await program.parseAsync(['node', 'zora', 'audit', ...args]);
}

async function seed(): Promise<void> {
  const now = Date.now();
  const t = (n: number) => new Date(now - 60_000 + n * 1000).toISOString();
  await fs.writeFile(
    logPath,
    [
      { ts: t(1), jobId: 'j1', tool: 'Bash', arguments: { command: 'git push origin agent/x', api_key: 'sk-live-123' }, result: {}, durationMs: 5 },
      { ts: t(4), jobId: 'j2', tool: 'Read', arguments: { path: '/other' }, result: {}, durationMs: 1 },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const sec = new AuditLogger(securityAuditLogPath(logPath));
  await sec.log({
    jobId: 'j1', eventType: 'grant_applied', timestamp: t(0), provider: 'policy-engine', toolName: 'Bash',
    parameters: { action: 'git_push', grantId: 'g-push-agent' }, result: { approvalSkipped: true },
  });
  await sec.log({
    jobId: 'j1', eventType: 'policy_violation', timestamp: t(2), provider: 'policy-engine', toolName: 'mcp__x__send_message',
    parameters: { rule: 'auto_deny' }, result: { allowed: false },
  });
}

describe('audit --trace (#333)', () => {
  it('shows grant, run and denial for one job in time order, nothing from other jobs', async () => {
    await seed();
    await run('--job', 'j1', '--trace');
    const text = out.join('\n');
    expect(text).toContain('GRANT');
    expect(text).toContain('g-push-agent');
    expect(text).toContain('RAN');
    expect(text).toContain('DENIED');
    expect(text).not.toContain('/other');
    expect(text.indexOf('GRANT')).toBeLessThan(text.indexOf('RAN'));
    expect(text.indexOf('RAN')).toBeLessThan(text.indexOf('DENIED'));
  });

  it('redacts secrets, even ones present in the raw log line', async () => {
    await seed();
    await run('--job', 'j1', '--trace');
    expect(out.join('\n')).not.toContain('sk-live-123');
    expect(out.join('\n')).toContain('[REDACTED]');
  });

  it('requires --job', async () => {
    await seed();
    await run('--trace');
    expect(err.join('\n')).toContain('--trace needs --job');
    expect(process.exitCode).toBe(1);
  });

  it('--tool narrows to one tool', async () => {
    await seed();
    await run('--job', 'j1', '--trace', '--tool', 'Bash');
    const text = out.join('\n');
    expect(text).toContain('RAN');
    expect(text).not.toContain('DENIED');
  });

  it('is read-only: both log files are byte-identical afterwards', async () => {
    await seed();
    const files = [logPath, securityAuditLogPath(logPath)];
    const before = await Promise.all(files.map((f) => fs.readFile(f, 'utf-8')));
    await run('--job', 'j1', '--trace');
    const after = await Promise.all(files.map((f) => fs.readFile(f, 'utf-8')));
    expect(after).toEqual(before);
  });

  it('formatTrace / traceForTool handle empty input', () => {
    expect(formatTrace([])).toEqual([]);
    expect(traceForTool([], 'Bash')).toEqual([]);
  });
});
