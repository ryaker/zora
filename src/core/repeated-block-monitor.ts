/**
 * RepeatedBlockMonitor — tell the owner when Zora keeps hitting the same wall
 * (#325).
 *
 * Lesse's hard problem: well-meant persistence and misbehaviour look alike.
 * Repeated attempts to reach a host that is not allowed could be Zora trying
 * hard on a real task, or an injected instruction probing for a way out.
 * Zora cannot tell which from the inside, and an automatic verdict would
 * either nag on honest work or wave through the bad case. So this does not
 * judge and does not stop anything. It counts refusals of the same kind of
 * action and, past a threshold in a short window, sends Richard one plain
 * notice with what was tried and why it was refused. He can ignore it or send
 * "halt".
 *
 * Fed from both denial points: the per-job canUseTool (PolicyEngine, capability
 * token, channel allowlist) and the PreToolUse hook chain (ShellSafety,
 * SensitiveFileGuard, RateLimit, …). Denials caused by a halt are ignored.
 */

import { normalizeToolName } from '../security/tool-names.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('repeated-block-monitor');

export interface RepeatedBlockOptions {
  notify: (text: string) => Promise<number>;
  /** Refusals of the same key within the window that trigger a notice. Default 5. */
  threshold?: number;
  /** Default 30 minutes. */
  windowMs?: number;
  /** Quiet period per key after a notice. Default 6 hours. */
  cooldownMs?: number;
  now?: () => number;
}

interface KeyState {
  hits: number[];
  lastReason: string;
  notifiedAt?: number;
  /** A notice is being sent; don't start a second one meanwhile. */
  sending?: boolean;
}

const MAX_KEYS = 500;

/**
 * What was being attempted, coarse enough that retries with small variations
 * count together: the host for anything with a URL, else the path, else the
 * command's first word.
 */
export function blockTarget(input: Record<string, unknown>): string {
  for (const v of Object.values(input)) {
    if (typeof v !== 'string') continue;
    const m = /\bhttps?:\/\/([^/\s:'"]+)/i.exec(v);
    if (m) return m[1]!.toLowerCase();
  }
  for (const key of ['file_path', 'path', 'notebook_path']) {
    const v = input[key];
    if (typeof v === 'string' && v) return v;
  }
  const cmd = input['command'];
  if (typeof cmd === 'string') return cmd.trim().split(/\s+/)[0] ?? '';
  return '';
}

function oneLine(text: string, max = 200): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export class RepeatedBlockMonitor {
  private readonly _keys = new Map<string, KeyState>();
  private readonly _threshold: number;
  private readonly _window: number;
  private readonly _cooldown: number;
  private readonly _now: () => number;

  constructor(private readonly _opts: RepeatedBlockOptions) {
    this._threshold = _opts.threshold ?? 5;
    this._window = _opts.windowMs ?? 30 * 60 * 1000;
    this._cooldown = _opts.cooldownMs ?? 6 * 60 * 60 * 1000;
    this._now = _opts.now ?? Date.now;
  }

  /**
   * Record one refusal. Returns the notice text when this refusal crossed the
   * threshold (and sends it), else null. Never throws.
   */
  record(tool: string, input: Record<string, unknown>, reason: string): string | null {
    try {
      const name = normalizeToolName(tool);
      const target = blockTarget(input);
      const key = `${name}|${target}`;
      const now = this._now();

      let state = this._keys.get(key);
      if (!state) {
        if (this._keys.size >= MAX_KEYS) this._keys.delete(this._keys.keys().next().value!);
        state = { hits: [], lastReason: '' };
        this._keys.set(key, state);
      }
      state.hits = state.hits.filter((t) => now - t < this._window);
      state.hits.push(now);
      state.lastReason = reason;

      if (state.hits.length < this._threshold) return null;
      if (state.sending) return null;
      if (state.notifiedAt !== undefined && now - state.notifiedAt < this._cooldown) return null;
      // #325: the cooldown starts only once the owner actually received the
      // notice, so a moment with no reachable channel doesn't silence the key
      // for six hours. `sending` stops a burst from firing duplicates meanwhile.
      state.sending = true;

      const minutes = Math.max(1, Math.round((now - state.hits[0]!) / 60000));
      const what = target ? `${name} on ${target}` : name;
      const text =
        `🔁 Zora has been refused ${state.hits.length} times in ${minutes} min trying ${what}. ` +
        `Latest reason: ${oneLine(reason)}\n` +
        'This may be her pushing on a real task or something going wrong. ' +
        'Nothing is needed if it looks fine; send "halt" to stop her.';
      log.warn({ tool: name, target, count: state.hits.length }, 'Repeated refusals — notifying owner');
      this._opts.notify(text)
        .then((delivered) => {
          if (delivered > 0) state.notifiedAt = this._now();
        })
        .catch((err) => log.warn({ err }, 'Repeated-block notice failed'))
        .finally(() => { state.sending = false; });
      return text;
    } catch (err) {
      log.warn({ err }, 'RepeatedBlockMonitor.record failed');
      return null;
    }
  }
}
