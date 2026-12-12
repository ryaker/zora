/**
 * RoutineManager — Manages scheduled and recurring tasks (routines).
 *
 * Spec §5.6 "Cron Routines (Scheduled)" and "Event-Triggered Routines":
 *   - Loads routine definitions from TOML files.
 *   - Schedules tasks using node-cron (trigger = 'cron' or absent).
 *   - Wires file-change triggers via EventTriggerManager (trigger = 'file_change').
 *   - Supports model preference, cost ceiling, and timeouts per routine.
 *
 * Routines are executed through a RoutineTaskSubmitter function, which
 * routes them through the Orchestrator's full pipeline (Router, failover,
 * memory context, session persistence) rather than calling ExecutionLoop
 * directly. This ensures model_preference and max_cost_tier flow through
 * to the routing layer.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import cron, { type ScheduledTask } from 'node-cron';
import * as smol from 'smol-toml';
import type { RoutineDefinition, RoutinePostTo, CostTier } from '../types.js';
import type { ActionGrant } from '../security/action-grants.js';
import { NOTIFY_ROUTINE_TOOLS, GMAIL_ROUTINE_TOOLS, GMAIL_LABEL_ROUTINE_TOOLS } from '../security/tool-names.js';
import { qualifyZoraToolName } from '../tools/zora-mcp-server.js';
import { SHOW_CARD_TOOL_NAME } from '../tools/show-card-tool.js';
import type { ReplyCard } from '../channels/cards/card-schema.js';
import { EventTriggerManager } from './event-triggers.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('routine-manager');

/**
 * Function signature for submitting routine tasks through the orchestration pipeline.
 * Injected by the Orchestrator at construction time.
 */
export type RoutineTaskSubmitter = (options: {
  prompt: string;
  model?: string;
  maxCostTier?: CostTier;
  /** #202: restrict the job to this tool allowlist (notify routines). */
  toolAllowlist?: string[];
  /** #233: grants from the routine definition (trusted config, not model input). */
  grants?: ActionGrant[];
  /**
   * #374: a routine that posts somewhere is offered show_card; the card it
   * lays out is posted with the result.
   */
  onReplyCard?: (card: ReplyCard) => void;
  /** #374: see routineDeliveryNote; kept apart from the prompt. */
  deliveryNote?: string;
}) => Promise<string>;

/**
 * #353: posts a routine's result (or failure note) to its `post_to` target, as
 * Zora herself. Injected by the Orchestrator once channel adapters exist;
 * routines can fire before that, so it is looked up at run time.
 */
export type RoutineDeliverer = ((target: RoutinePostTo, text: string, card?: ReplyCard) => Promise<void>) & {
  /** #374: whether a target adapter can show a card; without it, no card is offered. */
  showsCards?: (adapter: string) => boolean;
};



/**
 * #374: what a run that posts somewhere is told about delivery. The weekday
 * repo update (2026-12-07 to 12-10) did its research, then believed it had to
 * post the result itself: it wrapped every update in "here's the message,
 * ready to paste", and on 12-10 spent its turns trying check_permissions,
 * request_permissions, curl, the browser, subagents and skills to reach
 * Slack, and posted a table of those refusals as "I could not post it".
 * RoutineManager posts the final reply itself (below), so the run only has to
 * write the update. Sent as the task's deliveryNote by RoutineManager, never
 * taken from model input or prompt text.
 */
export function routineDeliveryNote(
  name: string,
  target: RoutinePostTo,
  opts: { reportOnly: boolean; cards: boolean },
): string {
  const where = target.channel === 'direct'
    ? `a ${target.adapter} direct message`
    : `${target.adapter} channel ${target.channel}`;
  return [
    `[Scheduled run of your routine "${name}". How delivery works:`,
    `- Your final reply is posted automatically, as you, to ${where}, the moment you finish. That is the delivery: you do not post it yourself.`,
    opts.reportOnly
      ? '- This run is report-only and has no send tool, by design. Do not try the shell, curl, the browser, subagents, skills or permission requests to reach the channel: they are refused, and the update is already going out.'
      : '- Do not post the final update to that conversation yourself by any other route: it would arrive twice.',
    '- So write the finished update itself as your final reply. Not a note about it, not a draft "ready to paste", and no remarks about posting or delivery.',
    ...(opts.cards
      ? [`- For a structured report (sections, lists of PRs, status), lay it out with ${SHOW_CARD_TOOL_NAME} and keep the reply text to a line or two that introduces it.`]
      : []),
    ...(opts.cards ? ['- Do not put buttons on that card: nobody can answer them from a scheduled post.'] : []),
    '- If one of your own steps fails, say what in one line inside the update and carry on with the rest.',
    'End of delivery note.]',
    '',
    '',
  ].join('\n');
}

function withoutButtons(card: ReplyCard): ReplyCard | undefined {
  const blocks = card.blocks.filter((b) => b.type !== 'buttons');
  return blocks.length ? { ...card, blocks } : undefined;
}


/** #353: a Slack message holds ~40k chars; keep a failure note short. */
const MAX_FAILURE_NOTE = 300;

/** #357: a routine Zora made with no `expires` (written before #357) lives this long from its file's last write. */
export const ZORA_ROUTINE_DEFAULT_TTL_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * #357: parse a routine's `expires`. "YYYY-MM-DD" means the end of that day
 * (UTC); anything else must be a full ISO date-time. Null when unparseable.
 */
export function parseExpires(v: unknown): number | null {
  // smol-toml reads a bare `expires = 2027-03-05` as a Date whose
  // toISOString() keeps the TOML form ("2027-03-05"), so it parses like a string.
  if (v instanceof Date) v = Number.isNaN(v.getTime()) ? '' : v.toISOString();
  if (typeof v !== 'string' || v.length > 40) return null;
  const s = v.trim();
  // Reject impossible days ("2027-02-30") rather than let them roll over.
  const day = s.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const check = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== day) return null;
  if (s.length === 10) return Date.parse(`${s}T23:59:59.999Z`);
  if (s[10] !== 'T') return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

/** #357: which file was loaded, so retirement never archives a replacement. */
interface FileIdent { ino: number; mtimeMs: number }

/** Default poll interval for EventTriggerManager (1 second). */
const DEFAULT_POLL_INTERVAL_MS = 1000;

interface Registration {
  definition: RoutineDefinition;
  /** Set when unloaded or replaced; completions from it are ignored. */
  obsolete: boolean;
  /** Successful runs (until.max_runs). */
  successes: number;
  /** Runs submitted and not yet settled; reserves capacity under max_runs. */
  inFlight: number;
}

export class RoutineManager {
  private readonly _routinesDir: string;
  private readonly _submitTask: RoutineTaskSubmitter;
  private readonly _scheduledTasks: Map<string, ScheduledTask> = new Map();
  /** EventTriggerManager handles all file_change trigger routines. */
  private readonly _eventTriggers: EventTriggerManager;
  /**
   * #202: `until` state is scoped to one registration (one load of a routine),
   * not to its name. A run captures its registration at trigger time, so a run
   * that settles after a same-name reload cannot count against, or unload, the
   * replacement.
   */
  private readonly _registrations: Map<string, Registration> = new Map();
  /** Tracks which watch_paths are associated with each routine name for logging. */
  private readonly _watchedRoutines: Map<string, string> = new Map();
  /** #353: see RoutineDeliverer. */
  private readonly _deliver?: () => RoutineDeliverer | undefined;
  /** #357: kill dates of loaded routines (name → when, file, whether Zora made it). */
  private readonly _expiry: Map<string, { at: number; file: string; zora: boolean; ident: FileIdent }> = new Map();
  private readonly _now: () => Date;

  constructor(
    submitTask: RoutineTaskSubmitter,
    baseDir: string = path.join(os.homedir(), '.zora'),
    pollIntervalMs: number = DEFAULT_POLL_INTERVAL_MS,
    deliver?: () => RoutineDeliverer | undefined,
    now: () => Date = () => new Date(),
  ) {
    this._submitTask = submitTask;
    this._deliver = deliver;
    this._now = now;
    this._routinesDir = path.join(baseDir, 'routines');
    this._eventTriggers = new EventTriggerManager({ pollIntervalMs });
  }

  /**
   * Initializes the routines directory and loads existing routines.
   */
  async init(): Promise<void> {
    try {
      await fs.mkdir(this._routinesDir, { recursive: true });
    } catch (err) {
      log.error({ dir: this._routinesDir, err }, 'Failed to create routines directory');
    }

    await this.loadAll();
  }

  /**
   * Loads all routine definitions from the routines directory.
   */
  async loadAll(): Promise<void> {
    try {
      const files = await fs.readdir(this._routinesDir);
      for (const file of files) {
        if (file.endsWith('.toml')) {
          await this.loadRoutine(path.join(this._routinesDir, file));
        }
      }
    } catch (err) {
      log.error({ err }, 'Failed to read routines directory');
    }
  }

  /**
   * Unloads a routine by name, stopping its cron task or file watcher if active.
   * Called at the top of loadRoutine() when reloading an existing routine so that
   * switching trigger types (cron ↔ file_change) does not leave both active.
   */
  private _unloadRoutine(name: string): void {
    this._expiry.delete(name);
    const reg = this._registrations.get(name);
    if (reg) reg.obsolete = true;
    this._registrations.delete(name);
    if (this._scheduledTasks.has(name)) {
      this._scheduledTasks.get(name)!.destroy();
      this._scheduledTasks.delete(name);
    }
    const prevPath = this._watchedRoutines.get(name);
    if (prevPath) {
      this._eventTriggers.unwatch(prevPath);
      this._watchedRoutines.delete(name);
    }
  }

  /** #353: where routine files live (Zora's routine tools write here). */
  get routinesDir(): string {
    return this._routinesDir;
  }

  /** #353: stop a routine now (cancel_routine). True if it was loaded. */
  unloadRoutine(name: string): boolean {
    const loaded = this._registrations.has(name) || this._scheduledTasks.has(name) || this._watchedRoutines.has(name);
    this._unloadRoutine(name);
    return loaded;
  }

  /** #353: is a routine with this name currently scheduled or watched? */
  isLoaded(name: string): boolean {
    return this._scheduledTasks.has(name) || this._watchedRoutines.has(name);
  }

  /**
   * Loads a single routine from a TOML file and schedules it.
   */
  async loadRoutine(filePath: string): Promise<void> {
    try {
      const content = await fs.readFile(filePath, 'utf8');
      const raw: unknown = smol.parse(content);

      if (this._isValidRoutine(raw)) {
        const definition = raw as RoutineDefinition;
        if (definition.routine.enabled !== false) {
          // Unload any previous registration for this routine name so that
          // switching trigger types does not leave stale cron jobs or watchers.
          this._unloadRoutine(definition.routine.name);

          // #357: kill date. Past it, the routine is not loaded at all, and
          // one Zora made is moved out of the way so it stops piling up.
          const zora = definition.routine.created_by === 'zora';
          let expiresAt = definition.routine.expires !== undefined ? parseExpires(definition.routine.expires) : null;
          const st = await fs.stat(filePath);
          const ident: FileIdent = { ino: st.ino, mtimeMs: st.mtimeMs };
          if (expiresAt === null && zora) expiresAt = st.mtimeMs + ZORA_ROUTINE_DEFAULT_TTL_DAYS * DAY_MS;
          if (expiresAt !== null && this._now().getTime() >= expiresAt) {
            await this._retireFile(definition.routine.name, filePath, zora, ident);
            return;
          }
          if (expiresAt !== null) this._expiry.set(definition.routine.name, { at: expiresAt, file: filePath, zora, ident });

          if (definition.routine.trigger === 'file_change') {
            this.watchRoutine(definition);
          } else if (definition.routine.trigger === 'cron' || definition.routine.trigger === undefined) {
            if (!definition.routine.schedule) {
              log.error(
                { routine: definition.routine.name },
                'Cron routine missing schedule — skipping',
              );
              return;
            }
            this.scheduleRoutine(definition);
          } else {
            log.warn(
              { routine: definition.routine.name, trigger: definition.routine.trigger as string },
              'Unknown trigger type — skipping routine',
            );
          }
        }
      } else {
        log.error({ filePath }, 'Invalid routine definition');
      }
    } catch (err) {
      log.error({ filePath, err }, 'Failed to load routine');
    }
  }

  /**
   * Schedules a routine using node-cron.
   * Passes model_preference and max_cost_tier through the task submitter
   * so the Router can select the appropriate provider.
   */
  scheduleRoutine(definition: RoutineDefinition): void {
    const { routine } = definition;

    if (!routine.schedule) {
      log.error(
        { routine: routine.name },
        'Cron routine missing schedule — skipping',
      );
      return;
    }

    // Stop existing task if it exists
    if (this._scheduledTasks.has(routine.name)) {
      this._scheduledTasks.get(routine.name)!.destroy();
      this._scheduledTasks.delete(routine.name);
    }

    const reg = this._register(definition);
    const schedule = routine.schedule;
    // #353: "8 AM PT" must mean that wherever the daemon runs.
    const scheduledTask = cron.schedule(schedule, async () => {
      try {
        await this._runAndCheck(definition, reg);
      } catch (err) {
        log.error({ routine: routine.name, err }, 'Routine execution failed');
      }
    }, routine.timezone ? { timezone: routine.timezone } : undefined);

    this._scheduledTasks.set(routine.name, scheduledTask);
  }

  /**
   * Directly runs a routine's task through the submitter (for testing and manual triggers).
   */
  async runRoutine(definition: RoutineDefinition): Promise<string> {
    const reg = this._registrations.get(definition.routine.name);
    // Captured now, so a completion after a same-name reload is ignored (#202).
    return this._runAndCheck(definition, reg);
  }

  /** Replace any registration for this routine name with a fresh one. */
  private _register(definition: RoutineDefinition): Registration {
    const name = definition.routine.name;
    const prev = this._registrations.get(name);
    if (prev) prev.obsolete = true;
    const reg: Registration = { definition, obsolete: false, successes: 0, inFlight: 0 };
    this._registrations.set(name, reg);
    return reg;
  }

  /**
   * Submit one run, then evaluate `until` on its result (#202). Only a run
   * that returned counts; a thrown run neither counts nor stops, and releases
   * the capacity it reserved. For `max_runs`, capacity is reserved before
   * submission so overlapping triggers cannot admit more than the cap.
   */
  private async _runAndCheck(definition: RoutineDefinition, reg?: Registration): Promise<string> {
    const { routine } = definition;
    const until = routine.until;
    // A stale scheduled/watch callback (unloaded, reloaded or stopAll'd) must not submit (#202).
    if (reg?.obsolete) return '';
    // #357: past its kill date, a routine stops instead of running once more.
    const exp = this._expiry.get(routine.name);
    if (exp && this._now().getTime() >= exp.at) {
      await this._retire(routine.name);
      return '';
    }
    const tracked = until && reg ? reg : undefined;

    if (tracked && until && until.max_runs !== undefined && tracked.successes + tracked.inFlight >= until.max_runs) {
      log.info({ routine: routine.name }, 'Routine max_runs capacity reserved — skipping overlapping trigger');
      return '';
    }
    if (tracked) tracked.inFlight++;

    let result: string;
    try {
      result = await this._submitAndDeliver(definition);
    } finally {
      if (tracked) tracked.inFlight--;
    }

    // Obsolete registration (unloaded/reloaded while running): ignore completion.
    if (tracked && until && !tracked.obsolete) {
      tracked.successes++;
      const runs = tracked.successes;
      const hitContains = until.contains !== undefined && String(result).includes(until.contains);
      const hitMax = until.max_runs !== undefined && runs >= until.max_runs;
      if (hitContains || hitMax) {
        log.info(
          { routine: routine.name, runs, reason: hitContains ? 'contains' : 'max_runs' },
          'Routine until-condition met — unloading',
        );
        this._unloadRoutine(routine.name);
      }
    }
    return result;
  }

  /**
   * One submission, then delivery to `post_to` when the routine has one
   * (#353). A failed run posts a short note there and still throws, so the
   * `until` bookkeeping above treats it as before. Delivery problems are
   * logged, never thrown: a run that worked must not count as failed because
   * Slack was down.
   */
  private async _submitAndDeliver(definition: RoutineDefinition): Promise<string> {
    const { routine, task } = definition;
    let result: string;
    let card: ReplyCard | undefined;
    const reportOnly = routine.does === 'notify';
    // #374: cards only where the target can show them (Slack today), as for channel replies.
    // #374: the note promises delivery, so only when something can deliver.
    const deliverer = routine.post_to ? this._deliver?.() : undefined;
    const posts = routine.post_to !== undefined && Boolean(deliverer?.showsCards?.(routine.post_to.adapter));
    try {
      result = await this._submitTask({
        // #374: a run that posts is told its reply is the post (see routineDeliveryNote).
        prompt: task.prompt,
        ...(routine.post_to && deliverer
          ? { deliveryNote: routineDeliveryNote(routine.name, routine.post_to, { reportOnly, cards: posts }) }
          : {}),
        model: routine.model_preference,
        maxCostTier: routine.max_cost_tier,
        // #374: show_card only lays out the reply RoutineManager is already
        // posting to the routine's fixed target; it sends nothing itself.
        // #377: reads_gmail swaps local file reads for Gmail reads.
        toolAllowlist: reportOnly
          ? [...(routine.labels_gmail === true ? GMAIL_LABEL_ROUTINE_TOOLS : routine.reads_gmail === true ? GMAIL_ROUTINE_TOOLS : NOTIFY_ROUTINE_TOOLS), ...(posts ? [qualifyZoraToolName(SHOW_CARD_TOOL_NAME)] : [])]
          : undefined,
        // #374: no buttons on a routine's card. A press comes back as a bare
        // message ("Yes"), and a routine post is not in the conversation
        // history that would say what it answers. show_card refuses them on a
        // routine run (so the checked card is the posted one); this is the
        // backstop.
        ...(posts ? { onReplyCard: (c: ReplyCard) => { card = withoutButtons(c); } } : {}),
        ...(routine.grants?.length
          ? { grants: routine.grants.map((g, i): ActionGrant => ({ id: `routine:${routine.name}:${g.action}:${i}`, action: g.action, ...(g.branches ? { branches: [...g.branches] } : {}), ...(g.remotes ? { remotes: [...g.remotes] } : {}), ...(g.destinations ? { destinations: [...g.destinations] } : {}) })) }
          : {}),
      });
    } catch (err) {
      if (routine.post_to) {
        const why = (err instanceof Error ? err.message : String(err)).slice(0, MAX_FAILURE_NOTE);
        await this._post(routine.name, routine.post_to, `⚠️ Scheduled job "${routine.name}" did not finish: ${why}`);
      }
      throw err;
    }
    const text = typeof result === 'string' ? result : '';
    if (routine.post_to && (text.trim() || card)) {
      await this._post(routine.name, routine.post_to, text, card);
    }
    return result;
  }

  private async _post(name: string, target: RoutinePostTo, text: string, card?: ReplyCard): Promise<void> {
    const deliver = this._deliver?.();
    if (!deliver) {
      log.warn({ routine: name, adapter: target.adapter }, 'Routine has post_to but no channel delivery is available (channels not running?) — result not posted');
      return;
    }
    try {
      await (card ? deliver(target, text, card) : deliver(target, text));
    } catch (err) {
      log.warn({ routine: name, adapter: target.adapter, errName: err instanceof Error ? err.name : typeof err }, 'Routine result delivery failed');
    }
  }

  /**
   * #357: stop every loaded routine whose kill date has passed. Called by the
   * daily upkeep, so an expired routine whose trigger never fires again still
   * leaves the list. Returns the names retired.
   */
  async retireExpired(): Promise<string[]> {
    const due = [...this._expiry.entries()].filter(([, e]) => this._now().getTime() >= e.at).map(([name]) => name);
    const retired: string[] = [];
    for (const name of due) {
      // Re-read: an earlier retirement awaited, and this one may have been renewed meanwhile.
      const e = this._expiry.get(name);
      if (!e || this._now().getTime() < e.at) continue;
      await this._retire(name);
      retired.push(name);
    }
    return retired;
  }

  /** #357: when a loaded routine expires, or undefined if it has no kill date. */
  expiresAt(name: string): Date | undefined {
    const e = this._expiry.get(name);
    return e ? new Date(e.at) : undefined;
  }

  private async _retire(name: string): Promise<void> {
    const e = this._expiry.get(name);
    this._unloadRoutine(name);
    if (e) await this._retireFile(name, e.file, e.zora, e.ident);
  }

  /**
   * #357: a routine Zora made is moved to routines/expired/ (kept, not
   * deleted: renewing it is one create_routine away, and the file says what it
   * did). One the owner wrote stays where it is; it is only not loaded.
   */
  private async _retireFile(name: string, file: string, zora: boolean, ident: FileIdent): Promise<void> {
    if (!zora) {
      log.info({ routine: name }, 'Routine is past its expires date — not running it (the file is left in place)');
      return;
    }
    const dir = path.join(this._routinesDir, 'expired');
    const stamp = this._now().toISOString().slice(0, 10);
    try {
      await fs.mkdir(dir, { recursive: true });
      // A routine renewed while we waited (create_routine writes a new file
      // and loads it) must keep its file: only the file that expired moves.
      if (this._expiry.has(name) || this.isLoaded(name)) return;
      const st = await fs.stat(file);
      if (st.ino !== ident.ino || st.mtimeMs !== ident.mtimeMs) return;
      await fs.rename(file, path.join(dir, `${path.basename(file, '.toml')}.${stamp}.toml.expired`));
      log.info({ routine: name }, 'Routine Zora made is past its kill date — moved to routines/expired/');
    } catch (err) {
      log.warn({ routine: name, err }, 'Could not move an expired routine file; it stays unloaded');
    }
  }

  /**
   * Registers a file-change triggered routine with the EventTriggerManager.
   * When the watched path changes, the routine's task is submitted through
   * the same RoutineTaskSubmitter used by cron-scheduled routines.
   */
  watchRoutine(definition: RoutineDefinition): void {
    const { routine } = definition;

    if (!routine.watch_path) {
      log.error(
        { routine: routine.name },
        'Event-triggered routine missing watch_path — skipping',
      );
      return;
    }

    const debounceMs = this._parseDebounceMs(routine.debounce ?? 0);
    const reg = this._register(definition);

    // Unwatch any previous registration for this routine name
    const prevPath = this._watchedRoutines.get(routine.name);
    if (prevPath) {
      this._eventTriggers.unwatch(prevPath);
      this._watchedRoutines.delete(routine.name);
    }

    const watchPath = routine.watch_path.replace(/^~/, os.homedir());

    // Prevent two routines from sharing the same watch_path — the second
    // registration would silently shadow the first, causing dropped callbacks.
    const existingOwner = [...this._watchedRoutines.entries()].find(
      ([, p]) => p === watchPath,
    );
    if (existingOwner) {
      log.error(
        { routine: routine.name, watchPath, existingOwner: existingOwner[0] },
        'watch_path already registered by another routine — skipping',
      );
      return;
    }

    this._eventTriggers.watch(watchPath, debounceMs, (changedPath: string) => {
      log.info({ routine: routine.name, changedPath }, 'File-change event triggered routine');
      void this._runAndCheck(definition, reg).catch((err: unknown) => {
        log.error({ routine: routine.name, changedPath, err }, 'Event-triggered routine execution failed');
      });
    });

    this._watchedRoutines.set(routine.name, watchPath);
    log.info({ routine: routine.name, watchPath, debounceMs }, 'Registered file-change triggered routine');
  }

  /**
   * Parses a debounce value into milliseconds.
   * Accepts a number (treated as ms directly) or a duration string: "5m", "30s", "500ms".
   * Defaults to 0 on parse failure or when value is 0/"".
   */
  private _parseDebounceMs(debounce: string | number): number {
    if (typeof debounce === 'number') return debounce;
    if (debounce === '0' || debounce === '') return 0;
    const match = debounce.match(/^(\d+)(ms|s|m|h)$/);
    if (!match) {
      log.warn({ debounce }, 'Unrecognised debounce format, defaulting to 0');
      return 0;
    }
    const value = parseInt(match[1]!, 10);
    switch (match[2]) {
      case 'ms': return value;
      case 's':  return value * 1_000;
      case 'm':  return value * 60_000;
      case 'h':  return value * 3_600_000;
      default:   return 0;
    }
  }

  /**
   * Basic validation for RoutineDefinition.
   */
  private _isValidRoutine(raw: unknown): raw is RoutineDefinition {
    if (!raw || typeof raw !== 'object') return false;
    const obj = raw as Record<string, unknown>;
    const routine = obj['routine'];
    const task = obj['task'];
    if (
      !routine || typeof routine !== 'object' ||
      !task || typeof task !== 'object'
    ) {
      return false;
    }
    const r = routine as Record<string, unknown>;
    const t = task as Record<string, unknown>;

    if (typeof r['name'] !== 'string' || typeof t['prompt'] !== 'string') {
      return false;
    }

    // 'file_change' trigger requires watch_path; 'cron' (or absent) requires schedule.
    const trigger = r['trigger'];
    if (trigger === 'file_change') {
      if (typeof r['watch_path'] !== 'string') {
        log.error(
          { routine: r['name'] },
          'file_change routine is missing watch_path — rejecting',
        );
        return false;
      }
    } else {
      // cron or absent: schedule is required
      if (typeof r['schedule'] !== 'string') {
        return false;
      }
    }

    // #202: `until` must be well-formed or the routine is rejected.
    if (r['until'] !== undefined) {
      const u = r['until'];
      const c = (u as Record<string, unknown> | null)?.['contains'];
      const m = (u as Record<string, unknown> | null)?.['max_runs'];
      const okShape = u !== null && typeof u === 'object' && !Array.isArray(u);
      const okContains = c === undefined || (typeof c === 'string' && c.length >= 1 && c.length <= 200);
      const okMax = m === undefined || (typeof m === 'number' && Number.isInteger(m) && m >= 1);
      if (!okShape || !okContains || !okMax || (c === undefined && m === undefined)) {
        log.error({ routine: r['name'] }, 'Invalid until (need contains: 1-200 chars and/or max_runs: positive integer) — rejecting');
        return false;
      }
    }

    // #202: `does` must be "act" or "notify"; anything else rejects (fail closed, not silently "act").
    if (r['does'] !== undefined && r['does'] !== 'act' && r['does'] !== 'notify') {
      log.error({ routine: r['name'] }, 'Invalid does (must be "act" or "notify") — rejecting');
      return false;
    }

    // #233: grants must be well-formed or the routine is rejected (never silently widened/dropped).
    if (r['grants'] !== undefined && !this._validGrants(r['grants'])) {
      log.error({ routine: r['name'] }, 'Invalid grants (git_push needs branches+remotes, send_message needs destinations; non-empty string arrays) — rejecting');
      return false;
    }

    // #353: timezone and post_to must be well-formed or the routine is rejected:
    // firing at the wrong hour, or posting somewhere unintended, is worse than not loading.
    if (r['timezone'] !== undefined && !isValidTimeZone(r['timezone'])) {
      log.error({ routine: r['name'] }, 'Invalid timezone (need an IANA zone such as "America/Los_Angeles") — rejecting');
      return false;
    }
    if (r['post_to'] !== undefined && !isValidPostTo(r['post_to'])) {
      log.error({ routine: r['name'] }, 'Invalid post_to (need adapter and channel strings; channel = "direct" needs user) — rejecting');
      return false;
    }
    // #357: an unreadable kill date rejects the routine: one that was meant to
    // stop must not run forever because its date had a typo.
    if (r['expires'] !== undefined && parseExpires(r['expires']) === null) {
      log.error({ routine: r['name'] }, 'Invalid expires (need "YYYY-MM-DD" or an ISO date-time) — rejecting');
      return false;
    }
    if (r['reads_gmail'] !== undefined && typeof r['reads_gmail'] !== 'boolean') {
      log.error({ routine: r['name'] }, 'Invalid reads_gmail (need true or false) — rejecting');
      return false;
    }
    if (r['labels_gmail'] !== undefined && typeof r['labels_gmail'] !== 'boolean') {
      log.error({ routine: r['name'] }, 'Invalid labels_gmail (need true or false) — rejecting');
      return false;
    }
    if (r['created_by'] !== undefined && r['created_by'] !== 'zora') {
      log.error({ routine: r['name'] }, 'Invalid created_by (only "zora" is recognised) — rejecting');
      return false;
    }
    // #353: a routine Zora wrote is report-only and carries no grants. The tool
    // enforces this when writing; refusing it here too means a hand-edit that
    // keeps the mark can't quietly turn a chat-made routine into an "act" one.
    if (r['created_by'] === 'zora' && (r['does'] !== 'notify' || r['grants'] !== undefined)) {
      log.error({ routine: r['name'] }, 'Routine marked created_by = "zora" must be does = "notify" with no grants — rejecting');
      return false;
    }

    // Validate optional max_cost_tier if present
    if (r['max_cost_tier'] !== undefined) {
      const validTiers = ['free', 'included', 'metered', 'premium'];
      if (!validTiers.includes(r['max_cost_tier'] as string)) {
        log.warn({ routine: r['name'], costTier: r['max_cost_tier'], validTiers }, 'Invalid max_cost_tier, ignoring');
      }
    }

    return true;
  }

  private _validGrants(g: unknown): boolean {
    if (!Array.isArray(g) || g.length === 0 || g.length > 10) return false;
    const strs = (v: unknown) => Array.isArray(v) && v.length > 0 && v.length <= 20
      && v.every(x => typeof x === 'string' && x.length >= 1 && x.length <= 200);
    return g.every(e => {
      if (!e || typeof e !== 'object') return false;
      const o = e as Record<string, unknown>;
      if (o['action'] === 'send_message') {
        // #309: exact ids only; a wildcard would be a blanket send grant.
        return strs(o['destinations']) && !(o['destinations'] as string[]).some(d => /[*?]/.test(d));
      }
      return o['action'] === 'git_push' && strs(o['branches']) && strs(o['remotes'])
        // a bare '*' branch grant would be a blanket push grant
        && !(o['branches'] as string[]).some(b => /^\*+$/.test(b));
    });
  }

  /**
   * Stops all scheduled cron tasks and all file-change watchers.
   */
  stopAll(): void {
    for (const task of this._scheduledTasks.values()) {
      // destroy() releases the underlying timer handle so the process can exit.
      // stop() only pauses but keeps the timer alive, preventing process exit.
      task.destroy();
    }
    this._scheduledTasks.clear();
    this._expiry.clear();
    for (const reg of this._registrations.values()) reg.obsolete = true;
    this._registrations.clear();

    // Stop all file-change watchers and clear tracking state.
    this._eventTriggers.unwatchAll();
    this._watchedRoutines.clear();
  }

  get scheduledCount(): number {
    return this._scheduledTasks.size;
  }

  /** Number of active file-change watched routines. */
  get watchedCount(): number {
    return this._watchedRoutines.size;
  }
}

/** #353: an IANA zone Intl (and so node-cron) understands. */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const POST_TO_ID_RE = /^[A-Za-z0-9._:@+=/-]{1,128}$/; // Slack ids, Signal base64 group ids

/** #353: post_to = { adapter, channel, user? }; "direct" needs a user. */
export function isValidPostTo(v: unknown): v is RoutinePostTo {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const ok = (x: unknown) => typeof x === 'string' && POST_TO_ID_RE.test(x);
  if (!ok(o['adapter']) || !ok(o['channel'])) return false;
  if (o['user'] !== undefined && !ok(o['user'])) return false;
  if (o['channel'] === 'direct' && o['user'] === undefined) return false;
  return true;
}
