/**
 * AuditAnchor — a daily fingerprint of the audit log, sent to the owner (#PRNUM).
 *
 * The security audit log is hash-chained: each entry carries the hash of the
 * one before. That catches an edit in the middle, but not a rewrite of the
 * whole file: anything able to write the file can recompute every hash from
 * the genesis entry and the result verifies cleanly. A chain is only
 * tamper-evident relative to some copy of its head that the writer cannot
 * change.
 *
 * So once a day Zora sends Richard the entry count and the hash of the newest
 * entry. Those messages sit in his Slack/Signal history, out of Zora's reach.
 * She also checks that the entry she reported last time is still there with
 * the same hash; if not, the log was rewritten and the notice says so first.
 * The local record of the last anchor lives in `state/`, which the shell
 * sandbox makes read-only to commands; the copy that matters is the one in
 * Richard's messages.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AuditLogger } from './audit-logger.js';
import type { NotifyOwner } from '../channels/owner-notifier.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('audit-anchor');

const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 60 * 60 * 1000;
const FIRST_CHECK_MS = 2 * 60 * 1000;

export interface AuditAnchorRecord {
  at: string;
  entries: number;
  headHash: string;
}

export interface AuditAnchorResult {
  record: AuditAnchorRecord | null;
  /** The previously anchored entry is gone or changed. */
  rewritten: boolean;
  /** verifyChain() said broken. */
  broken: boolean;
  message: string;
  delivered: number;
}

export interface AuditAnchorOptions {
  logger: AuditLogger;
  /** Directory for `audit-anchor.json` (the orchestrator's `state/`). */
  stateDir: string;
  notify: NotifyOwner;
  intervalMs?: number;
  now?: () => Date;
}

/** Short form for a phone screen: first and last 8 hex digits. */
export function shortHash(h: string): string {
  return h.length > 20 ? `${h.slice(0, 8)}…${h.slice(-8)}` : h;
}

export class AuditAnchor {
  private readonly _file: string;
  private readonly _interval: number;
  private readonly _now: () => Date;
  private _timer: ReturnType<typeof setInterval> | null = null;
  private _first: ReturnType<typeof setTimeout> | null = null;
  private _running = false;

  constructor(private readonly _opts: AuditAnchorOptions) {
    this._file = path.join(_opts.stateDir, 'audit-anchor.json');
    this._interval = _opts.intervalMs ?? DAY_MS;
    this._now = _opts.now ?? (() => new Date());
  }

  /**
   * Check hourly whether a day has passed since the last anchor, so a restart
   * neither skips a day nor sends a duplicate. Timers are unref'd.
   */
  start(): void {
    if (this._timer) return;
    const tick = () => { void this.runIfDue(); };
    this._first = setTimeout(tick, FIRST_CHECK_MS);
    this._first.unref?.();
    this._timer = setInterval(tick, CHECK_EVERY_MS);
    this._timer.unref?.();
  }

  stop(): void {
    if (this._first) clearTimeout(this._first);
    if (this._timer) clearInterval(this._timer);
    this._first = null;
    this._timer = null;
  }

  lastRecord(): AuditAnchorRecord | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(this._file, 'utf8')) as Partial<AuditAnchorRecord>;
      if (typeof parsed.at === 'string' && typeof parsed.entries === 'number' && typeof parsed.headHash === 'string') {
        return { at: parsed.at, entries: parsed.entries, headHash: parsed.headHash };
      }
    } catch { /* none yet */ }
    return null;
  }

  async runIfDue(): Promise<AuditAnchorResult | null> {
    const last = this.lastRecord();
    if (last && this._now().getTime() - Date.parse(last.at) < this._interval) return null;
    return this.run();
  }

  async run(): Promise<AuditAnchorResult | null> {
    if (this._running) return null;
    this._running = true;
    try {
      const entries = await this._opts.logger.readEntries();
      const verify = await this._opts.logger.verifyChain();
      const prev = this.lastRecord();

      // The entry reported last time must still be at the same position with
      // the same hash. A full rewrite re-hashes it; a truncation removes it.
      const rewritten = prev !== null && entries[prev.entries - 1]?.hash !== prev.headHash;
      const broken = verify.status === 'broken';
      const head = entries[entries.length - 1];
      const record: AuditAnchorRecord | null = head?.hash
        ? { at: this._now().toISOString(), entries: entries.length, headHash: head.hash }
        : null;

      const lines: string[] = [];
      if (rewritten) {
        lines.push(
          `⚠️ Zora's audit log was rewritten. Entry ${prev!.entries}, fingerprint ${shortHash(prev!.headHash)} from my last report, is no longer there.`,
          'Consider sending "halt" and checking the machine.',
        );
      }
      if (broken) {
        lines.push(`⚠️ Zora's audit log chain is broken at entry ${verify.brokenAt ?? '?'}: ${verify.reason ?? 'hash mismatch'}.`);
      }
      if (record) {
        lines.push(
          `🔏 Daily audit fingerprint: ${record.entries} entries, chain ${verify.status}, latest ${shortHash(record.headHash)}.`,
          'Kept here so a rewritten log can be spotted later; nothing to do.',
        );
      } else {
        lines.push(`🔏 Daily audit fingerprint: no chained entries to anchor (${verify.reason ?? verify.status}).`);
      }
      const message = lines.join('\n');

      const delivered = await this._opts.notify(message);
      // Advance the local record only when the owner actually received it, so
      // an unreachable day is retried within the hour instead of skipped.
      if (record && delivered > 0) this._save(record);
      if (rewritten || broken) log.error({ rewritten, broken }, 'Audit log integrity problem reported to owner');
      return { record, rewritten, broken, message, delivered };
    } catch (err) {
      log.error({ err }, 'Audit anchor failed');
      return null;
    } finally {
      this._running = false;
    }
  }

  private _save(record: AuditAnchorRecord): void {
    try {
      fs.mkdirSync(path.dirname(this._file), { recursive: true, mode: 0o700 });
      const tmp = `${this._file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this._file);
    } catch (err) {
      log.error({ err, file: this._file }, 'Could not save audit anchor');
    }
  }
}
