/**
 * `zora-agent session replay <jobId>` — read-only re-render of a job's event log (#288).
 *
 * Reads the append-only per-job history `SessionManager` already writes and
 * prints it in order. It never re-executes anything and writes nothing.
 * Session events can carry tool arguments and results, so every rendered value
 * is redacted before printing: sensitive key names are masked, and string values
 * go through `LeakDetector.redact` (the same patterns used for output leak scans).
 * No network or dashboard surface; it runs as the local user on a file under ~/.zora.
 */

import type { Command } from 'commander';
import path from 'node:path';
import os from 'node:os';
import type { AgentEvent } from '../types.js';
import { SessionManager } from '../orchestrator/session-manager.js';
import { LeakDetector } from '../security/leak-detector.js';

const SENSITIVE_KEY = /key|token|secret|password|auth|bearer|credential/i;
const MAX_DEPTH = 8;

/** Redact a parsed event payload: mask sensitive keys, scrub secret-shaped strings. */
export function redactValue(value: unknown, detector: LeakDetector, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > MAX_DEPTH) return '[TRUNCATED]';
  if (typeof value === 'string') return detector.redact(value);
  if (Array.isArray(value)) return value.map(v => redactValue(v, detector, depth + 1));
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) =>
        [k, SENSITIVE_KEY.test(k) ? '[REDACTED]' : redactValue(v, detector, depth + 1)]),
    );
  }
  return value;
}

function stamp(ts: unknown): string {
  const d = new Date(ts as string);
  return Number.isNaN(d.getTime()) ? '?' : d.toISOString();
}

/** One line per event: `<time> <type> [source] <redacted content, capped>`. */
export function renderReplay(events: AgentEvent[], opts: { maxChars?: number; detector?: LeakDetector } = {}): string[] {
  const max = opts.maxChars ?? 400;
  const detector = opts.detector ?? new LeakDetector();
  return events.map((e, i) => {
    let body = JSON.stringify(redactValue(e.content, detector)) ?? '';
    if (body.length > max) body = `${body.slice(0, max)}… (+${body.length - max} chars)`;
    return `${String(i + 1).padStart(4)} ${stamp(e.timestamp)} ${e.type}${e.source ? ` [${e.source}]` : ''} ${body}`;
  });
}

export function registerSessionCommands(program: Command, baseDir: string = path.join(os.homedir(), '.zora')): void {
  const session = program.command('session').description('Inspect recorded job sessions (read-only)');
  session
    .command('replay <jobId>')
    .description('Print a job\'s recorded events in order (redacted; nothing is re-executed)')
    .option('--max-chars <n>', 'Cap each event\'s content', '400')
    .action(async (jobId: string, opts: { maxChars: string }) => {
      const n = Number.parseInt(opts.maxChars, 10);
      const events = await new SessionManager(baseDir).getHistory(jobId);
      if (events.length === 0) {
        console.error(`No recorded events for job '${jobId}'.`);
        process.exitCode = 1;
        return;
      }
      for (const line of renderReplay(events, { maxChars: Number.isFinite(n) && n > 0 ? n : 400 })) console.log(line);
    });
}
