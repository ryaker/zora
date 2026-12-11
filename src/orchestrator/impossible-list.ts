/**
 * The IMPOSSIBLE list (#357).
 *
 * A local log of tasks Zora failed: the request, where it came from, which
 * model failed it and why. It is the concrete test set for the open-model
 * watch: when the main model changes, every open entry is rerun on the new
 * one and any that now pass are marked solved, with the model that solved it.
 *
 * What goes in: tasks whose answer still failed the check before "done"
 * after one revision (see done-check.ts). Provider outages, cancellations
 * and halts are not capability failures and are not logged.
 *
 * Reruns are safe to do unattended:
 *  - read-only: the job's capability token allows read and memory-read tools
 *    only (no notify, no GitHub, no writes, no shell), so a rerun of "email
 *    Bob the report" cannot email Bob;
 *  - never owner-instructed: memories from a rerun are not labelled as the
 *    owner's instruction, whoever asked originally;
 *  - capped per sweep, and the check before "done" is off inside a rerun (the
 *    sweep runs its own check), so a rerun never revises or re-logs itself.
 *
 * Stored at ~/.zora/state/impossible.json, mode 0600, secrets redacted on the
 * way in. At most MAX_ENTRIES; the oldest solved, then oldest open, drop off.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { NOTIFY_ROUTINE_TOOLS, ROUTINE_GMAIL_READ_TOOLS } from '../security/tool-names.js';
import { acquireFileLock } from '../skills/skill-acquirer.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('impossible-list');

export const MAX_ENTRIES = 200;
/** Reruns per sweep: each is a full task on the main model. */
export const MAX_RERUNS_PER_SWEEP = 20;
const MAX_TASK_CHARS = 8000;
const MAX_REASON_CHARS = 500;
const MAX_ATTEMPTS_KEPT = 10;

/**
 * A rerun reads, never acts or messages anyone. notify_user would ping the
 * owner once per entry; github_api and the owner's Gmail (#377) are for the
 * owner's own jobs, and a rerun is not the owner.
 */
export const IMPOSSIBLE_RERUN_TOOLS: string[] = NOTIFY_ROUTINE_TOOLS.filter(
  (t) => t !== 'notify_user' && !t.endsWith('github_api')
    && !(ROUTINE_GMAIL_READ_TOOLS as readonly string[]).includes(t),
);

export interface ImpossibleAttempt {
  /** provider/model that ran it. */
  model: string;
  at: string;
  verdict: 'pass' | 'fail' | 'unchecked' | 'error';
  reason?: string;
}

export interface ImpossibleEntry {
  /** Stable id: hash of the task text, so the same failure isn't logged twice. */
  id: string;
  task: string;
  /** Origin label, e.g. "cli" or "channel:trusted_admin". Informational only. */
  origin: string;
  firstFailedAt: string;
  /** How many times this task has failed live (not counting reruns). */
  failures: number;
  /** The model that failed it most recently, live or on rerun. */
  failedOn: string;
  reason: string;
  attempts: ImpossibleAttempt[];
  solved?: { model: string; at: string; checker: string };
}

export interface ImpossibleFile {
  version: 1;
  /** The main model the last sweep ran on; a different one triggers a sweep. */
  lastSweepModel?: string;
  lastSweepAt?: string;
  entries: ImpossibleEntry[];
}

export function taskId(task: string): string {
  return crypto.createHash('sha256').update(task.trim(), 'utf8').digest('hex').slice(0, 16);
}

export class ImpossibleList {
  readonly path: string;
  private _queue: Promise<unknown> = Promise.resolve();
  private readonly _redact: (t: string) => string;

  constructor(baseDir: string, redact?: (t: string) => string) {
    this.path = path.join(baseDir, 'state', 'impossible.json');
    this._redact = redact ?? ((t) => t);
  }

  async load(): Promise<ImpossibleFile> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.path, 'utf8')) as Partial<ImpossibleFile>;
      if (parsed && Array.isArray(parsed.entries)) {
        return { version: 1, entries: parsed.entries.filter(isEntry), ...(parsed.lastSweepModel ? { lastSweepModel: parsed.lastSweepModel } : {}), ...(parsed.lastSweepAt ? { lastSweepAt: parsed.lastSweepAt } : {}) };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn({ err }, 'IMPOSSIBLE list unreadable; starting a new one');
    }
    return { version: 1, entries: [] };
  }

  /**
   * Serialised read-modify-write: an in-process queue plus a cross-process
   * lock file, because `zora-agent impossible rerun` runs beside the daemon.
   */
  async update<T>(fn: (data: ImpossibleFile) => T | Promise<T>): Promise<T> {
    const run = this._queue.then(async () => {
      await fs.mkdir(path.dirname(this.path), { recursive: true });
      const release = await acquireFileLock(`${this.path}.lck`);
      try {
        const data = await this.load();
        const out = await fn(data);
        await this._write(data);
        return out;
      } finally {
        await release();
      }
    });
    this._queue = run.catch(() => {});
    return run;
  }

  private async _write(data: ImpossibleFile): Promise<void> {
    await fs.mkdir(path.dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, this.path);
  }

  /** Log a live failure. A task already on the list counts again and reopens if it was solved. */
  /** Redact text before it is stored (rerun reasons and errors too). */
  redact(text: string): string {
    return this._redact(text);
  }

  async record(e: { task: string; origin: string; model: string; reason: string; now?: Date }): Promise<ImpossibleEntry> {
    const task = this._redact(e.task.trim()).slice(0, MAX_TASK_CHARS);
    const reason = this._redact(e.reason).slice(0, MAX_REASON_CHARS);
    const at = (e.now ?? new Date()).toISOString();
    const id = taskId(task);
    return this.update((data) => {
      let entry = data.entries.find((x) => x.id === id);
      if (entry) {
        entry.failures += 1;
        entry.failedOn = e.model;
        entry.reason = reason;
        delete entry.solved;
      } else {
        entry = { id, task, origin: e.origin, firstFailedAt: at, failures: 1, failedOn: e.model, reason, attempts: [] };
        data.entries.push(entry);
      }
      entry.attempts = [...entry.attempts, { model: e.model, at, verdict: 'fail' as const, reason }].slice(-MAX_ATTEMPTS_KEPT);
      trim(data);
      return entry;
    });
  }
}

function isEntry(x: unknown): x is ImpossibleEntry {
  const e = x as Partial<ImpossibleEntry> | null;
  return !!e && typeof e.id === 'string' && typeof e.task === 'string' && Array.isArray(e.attempts);
}

function trim(data: ImpossibleFile): void {
  if (data.entries.length <= MAX_ENTRIES) return;
  // Drop solved entries first (oldest first), then the oldest open ones.
  const solved = data.entries.filter((e) => e.solved);
  const open = data.entries.filter((e) => !e.solved);
  const over = data.entries.length - MAX_ENTRIES;
  const dropSolved = Math.min(over, solved.length);
  const keptSolved = solved.slice(dropSolved);
  const keptOpen = open.slice(over - dropSolved);
  data.entries = data.entries.filter((e) => keptSolved.includes(e) || keptOpen.includes(e));
}

export interface SweepDeps {
  list: ImpossibleList;
  /** "provider/model" of the main model now. */
  model: string;
  /** Run one entry read-only; returns the final answer. */
  run: (entry: ImpossibleEntry) => Promise<string>;
  /** The check before "done" on that answer. */
  check: (task: string, reply: string) => Promise<{ verdict: 'pass' | 'fail' | 'unchecked'; reason?: string; checker: string }>;
  /** Rerun even if the model has not changed (CLI `impossible rerun`). */
  force?: boolean;
  limit?: number;
  now?: () => Date;
}

export interface SweepSummary {
  ran: number;
  solved: string[];
  stillFailing: number;
  skipped: 'same_model' | 'empty' | null;
}

/**
 * Rerun open entries on the current main model. Runs only when the model
 * differs from the last sweep's (or `force`). Entries are rerun oldest-first
 * by their last attempt, so a capped sweep rotates through a long list.
 */
export async function sweepImpossible(deps: SweepDeps): Promise<SweepSummary> {
  const now = deps.now ?? (() => new Date());
  const data = await deps.list.load();
  const open = data.entries.filter((e) => !e.solved);
  if (!deps.force && data.lastSweepModel === deps.model) return { ran: 0, solved: [], stillFailing: open.length, skipped: 'same_model' };
  // An entry already tried on this model since its last live failure is
  // done for this model; a capped pass leaves the rest for the next one.
  // An error (provider down) is not a try.
  const triedHere = (e: ImpossibleEntry) => {
    const last = e.attempts[e.attempts.length - 1];
    return !!last && last.model === deps.model && last.verdict !== 'error';
  };
  const pending = deps.force ? open : open.filter((e) => !triedHere(e));
  const redact = (t: string) => deps.list.redact(t).slice(0, MAX_REASON_CHARS);
  if (pending.length === 0) {
    await deps.list.update((d) => { d.lastSweepModel = deps.model; d.lastSweepAt = now().toISOString(); });
    return { ran: 0, solved: [], stillFailing: open.length, skipped: 'empty' };
  }

  const lastTried = (e: ImpossibleEntry) => e.attempts[e.attempts.length - 1]?.at ?? e.firstFailedAt;
  const batch = [...pending].sort((a, b) => lastTried(a).localeCompare(lastTried(b))).slice(0, deps.limit ?? MAX_RERUNS_PER_SWEEP);
  const solved: string[] = [];
  let ran = 0;

  for (const entry of batch) {
    // A live failure recorded while this rerun runs is newer evidence: the
    // rerun's pass must not mark it solved.
    const generation = entry.failures;
    let attempt: ImpossibleAttempt;
    let checker = '';
    try {
      const reply = await deps.run(entry);
      const res = await deps.check(entry.task, reply);
      checker = res.checker;
      attempt = { model: deps.model, at: now().toISOString(), verdict: res.verdict, ...(res.reason ? { reason: redact(res.reason) } : {}) };
    } catch (err) {
      attempt = { model: deps.model, at: now().toISOString(), verdict: 'error', reason: redact(err instanceof Error ? err.message : String(err)) };
    }
    ran += 1;
    const nowSolved = await deps.list.update((d) => {
      const e = d.entries.find((x) => x.id === entry.id);
      if (!e) return false;
      e.attempts = [...e.attempts, attempt].slice(-MAX_ATTEMPTS_KEPT);
      if (attempt.verdict === 'fail') { e.failedOn = deps.model; if (attempt.reason) e.reason = attempt.reason; }
      if (attempt.verdict === 'pass' && e.failures === generation) {
        e.solved = { model: deps.model, at: attempt.at, checker };
        return true;
      }
      return false;
    });
    if (nowSolved) solved.push(entry.id);
  }

  // The model is done only when every open entry has been tried on it
  // (a capped pass, or one where the provider errored, leaves work for the next).
  await deps.list.update((d) => {
    d.lastSweepAt = now().toISOString();
    if (!d.entries.some((e) => !e.solved && !triedHere(e))) d.lastSweepModel = deps.model;
  });
  log.info({ model: deps.model, ran, solved: solved.length }, 'IMPOSSIBLE list rerun finished');
  return { ran, solved, stillFailing: open.length - solved.length, skipped: null };
}

/** Prefix for a rerun: the task again, read-only, answer as you would deliver it. */
export function rerunPrompt(task: string): string {
  return [
    'This is a re-test of a task you could not do well before. Do not change anything: do not send, write, delete or schedule.',
    'Read what you need and give the final answer you would deliver. If the task needs an action, describe exactly what you would do instead.',
    '',
    task,
  ].join('\n');
}
