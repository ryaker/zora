/**
 * HaltSwitch — the kill switch (#325).
 *
 * Before this, `Orchestrator.cancelTask()` existed with no caller, and the only
 * way to stop Zora was `zora-agent stop` on the machine she runs on. Lesse's
 * point about halting multiagent systems is that the switch must stop
 * everything at once, cut off the agent's ability to act, and be reachable by
 * whoever is watching. For a single-process personal agent that means:
 *
 *   - every tool call is denied while halted (checked first in the per-job
 *     canUseTool, which both the Claude SDK path and Ollama's tool loop pass
 *     through, so "cut the creds" is literal: no connector, shell or browser
 *     call can run);
 *   - running tasks are cancelled and new ones are refused, routines included;
 *   - the state survives a restart, so a crash loop cannot clear it;
 *   - only the owner can flip it: trusted_admin over Slack/Signal/Telegram,
 *     the dashboard, or the CLI on the machine.
 *
 * The state file lives under `~/.zora/state/`, outside every preset's
 * `allowed_paths`, and while halted Zora has no tools at all, so she cannot
 * resume herself.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../utils/logger.js';

const log = createLogger('halt-switch');

export interface HaltState {
  halted: boolean;
  /** Who flipped it, e.g. "slack:U123", "dashboard", "cli". */
  by?: string;
  reason?: string;
  /** ISO time of the last change. */
  at?: string;
}

/** What halt() and resume() return: the new state, and whether it reached disk. */
export interface HaltResult extends HaltState {
  /**
   * False when the state file could not be written. The switch still holds
   * in this process, but a restart would read the old state, and the CLI's
   * change never reaches a running daemon. Callers must tell the person.
   */
  persisted: boolean;
}

/** Message returned to the model and to anyone whose task is refused. */
export const HALTED_MESSAGE =
  'Zora is halted by her owner. No tools can run and no tasks start until the owner sends "resume".';

export class HaltedError extends Error {
  constructor() {
    super(HALTED_MESSAGE);
    this.name = 'HaltedError';
  }
}

export class HaltSwitch {
  private readonly _file: string;
  private _state: HaltState = { halted: false };
  private _watching = false;
  private readonly _listeners = new Set<(state: HaltState) => void>();

  constructor(stateDir: string) {
    this._file = path.join(stateDir, 'halt.json');
    this._state = this._read();
    if (this._state.halted) {
      log.warn({ by: this._state.by, at: this._state.at }, 'Zora starts HALTED (state persisted from before restart)');
    }
  }

  get filePath(): string {
    return this._file;
  }

  isHalted(): boolean {
    return this._state.halted;
  }

  status(): HaltState {
    return { ...this._state };
  }

  /** Called with the new state whenever it changes, from any source. */
  onChange(listener: (state: HaltState) => void): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  halt(by: string, reason?: string): HaltResult {
    return this._set({ halted: true, by, ...(reason ? { reason } : {}), at: new Date().toISOString() });
  }

  resume(by: string): HaltResult {
    return this._set({ halted: false, by, at: new Date().toISOString() });
  }

  /**
   * Pick up changes written by another process (the `zora-agent halt` CLI
   * talks to a running daemon only through this file). Polls rather than
   * using fs.watch, which misses atomic renames on some platforms. Unref'd so
   * it never holds the process open.
   */
  watch(intervalMs = 1000): void {
    if (this._watching) return;
    this._watching = true;
    fs.watchFile(this._file, { interval: intervalMs, persistent: false }, () => {
      const next = this._read();
      if (next.halted !== this._state.halted) {
        this._state = next;
        log.warn({ halted: next.halted, by: next.by }, 'Halt state changed on disk');
        this._emit();
      }
    });
  }

  unwatch(): void {
    if (!this._watching) return;
    fs.unwatchFile(this._file);
    this._watching = false;
  }

  private _set(next: HaltState): HaltResult {
    const changed = next.halted !== this._state.halted;
    this._state = next;
    let persisted = true;
    try {
      fs.mkdirSync(path.dirname(this._file), { recursive: true, mode: 0o700 });
      const tmp = `${this._file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this._file);
    } catch (err) {
      // The in-memory switch still holds; only persistence across restart is
      // lost. Reported to the caller so the person is told, not just the log.
      persisted = false;
      log.error({ err, file: this._file }, 'Could not persist halt state');
    }
    log.warn({ halted: next.halted, by: next.by, reason: next.reason }, next.halted ? 'Zora HALTED' : 'Zora resumed');
    if (changed) this._emit();
    return { ...this.status(), persisted };
  }

  private _emit(): void {
    for (const l of this._listeners) {
      try {
        l(this.status());
      } catch (err) {
        log.error({ err }, 'halt listener threw');
      }
    }
  }

  /**
   * Fail closed: a halt file that exists but cannot be read or parsed counts
   * as halted. Someone wrote it to stop Zora; a typo or a permission change
   * must not undo that. Only a missing file means "never halted" (deleting it
   * by hand is the manual reset).
   */
  private _read(): HaltState {
    let raw: string;
    try {
      raw = fs.readFileSync(this._file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { halted: false };
      log.error({ err, file: this._file }, 'Cannot read halt file — treating as HALTED');
      return { halted: true, by: 'unreadable-halt-file' };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<HaltState>;
      return {
        halted: parsed.halted !== false,
        ...(typeof parsed.by === 'string' ? { by: parsed.by } : {}),
        ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
        ...(typeof parsed.at === 'string' ? { at: parsed.at } : {}),
      };
    } catch {
      log.error({ file: this._file }, 'Unreadable halt file — treating as HALTED');
      return { halted: true, by: 'unreadable-halt-file' };
    }
  }
}

/**
 * #325: the reply a channel sends after a halt or resume. One wording for
 * every channel path, including the warning when the change was not saved.
 */
export function haltReply(command: 'halt' | 'resume', persisted: boolean | undefined, cancelled = 0): string {
  if (command === 'halt') {
    let reply = `🛑 Halted. ${cancelled} running task(s) cancelled. No tools will run and no tasks will start until you send "resume".`;
    if (persisted === false) reply += '\n⚠️ Could not save the halt to disk: it holds until Zora restarts, not after.';
    return reply;
  }
  let reply = '▶️ Resumed. Zora is running again.';
  if (persisted === false) reply += '\n⚠️ Could not save this to disk: after a restart Zora will come back halted.';
  return reply;
}

/**
 * Parse a channel message as a halt or resume command. Exact match only (an
 * optional leading slash, "zora" prefix and trailing punctuation are allowed),
 * so ordinary sentences such as "halt the deploy?" or "resume my draft" are
 * never mistaken for the switch.
 */
export function parseHaltCommand(text: string): 'halt' | 'resume' | null {
  const t = text.trim().toLowerCase().replace(/[.!]+$/, '');
  const m = /^\/?(?:zora[,:]?\s+)?(halt|stop everything|kill switch|resume)$/.exec(t);
  if (!m) return null;
  return m[1] === 'resume' ? 'resume' : 'halt';
}
