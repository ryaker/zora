/**
 * RetryQueue — Persistence and scheduling for failed tasks.
 *
 * Spec §4.2 "Scheduler":
 *   - Tasks failed due to quota/transient errors are scheduled for retry.
 *   - Uses exponential backoff for cooldown tracking.
 *   - Persists state to prevent loss across restarts.
 */

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { writeAtomic } from '../utils/fs.js';
import { isENOENT } from '../utils/errors.js';
import type { TaskContext } from '../types.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('retry-queue');

/** Maximum backoff cap: 24 hours */
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;

export interface RetryEntry {
  task: TaskContext;
  retryCount: number;
  lastError: string;
  nextRunAt: Date;
}

export class RetryQueue {
  private readonly _stateFile: string;
  private _queue: RetryEntry[] = [];

  constructor(baseDir: string = path.join(os.homedir(), '.zora')) {
    this._stateFile = path.join(baseDir, 'state', 'retry-queue.json');
  }

  /**
   * Initializes the queue by loading persisted state.
   */
  async init(): Promise<void> {
    try {
      const dir = path.dirname(this._stateFile);
      // Spec §4.3: Secure directory creation with restrictive permissions (0o700)
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      
      const content = await fs.readFile(this._stateFile, 'utf8');
      const raw = JSON.parse(content) as Array<Record<string, unknown>>;
      this._queue = raw.map(entry => {
        const date = new Date(entry['nextRunAt'] as string);
        return {
          task: entry['task'] as TaskContext,
          retryCount: entry['retryCount'] as number,
          lastError: entry['lastError'] as string,
          // Guard against Invalid Date: treat as immediately ready
          nextRunAt: isNaN(date.getTime()) ? new Date(0) : date,
        };
      });
    } catch (err: unknown) {
      if (isENOENT(err)) {
        // File doesn't exist, which is fine on first run.
        this._queue = [];
      } else {
        // For corruption or other errors, log it and start fresh.
        log.warn({ stateFile: this._stateFile, err }, 'Failed to load state, starting fresh');
        this._queue = [];
      }
    }
  }

  /**
   * Adds a task to the retry queue with exponential backoff.
   */
  async enqueue(task: TaskContext, error: string, maxRetries: number = 3): Promise<void> {
    const existingIndex = this._queue.findIndex(e => e.task.jobId === task.jobId);
    let retryCount = 1;
    
    if (existingIndex !== -1) {
      retryCount = this._queue[existingIndex]!.retryCount + 1;
      if (retryCount > maxRetries) {
        this._queue.splice(existingIndex, 1);
        await this._save();
        throw new Error(`Max retries exceeded for task ${task.jobId}`);
      }
    }

    // Quadratic backoff: 1m, 4m, 9m... (retryCount^2 minutes), capped at 24h
    const delayMs = Math.min(Math.pow(retryCount, 2) * 60 * 1000, MAX_BACKOFF_MS);
    const nextRunAt = new Date(Date.now() + delayMs);

    // #279: connector config carries resolved `env:NAME` secrets (OAuth client
    // secrets, API keys) and is re-read from config.toml on resume anyway, so it
    // must never be written to the on-disk retry queue.
    const { mcpServers: _omitMcpServers, ...persistable } = task;
    const entry: RetryEntry = {
      task: persistable,
      retryCount,
      lastError: error,
      nextRunAt
    };

    if (existingIndex !== -1) {
      this._queue[existingIndex] = entry;
    } else {
      this._queue.push(entry);
    }

    await this._save();
  }

  /**
   * Returns tasks that are ready to be retried (nextRunAt <= now).
   * Prefer getReadyEntries() when you need the full RetryEntry for ERR-08 state-continuity resume.
   */
  getReadyTasks(): TaskContext[] {
    return this.getReadyEntries().map(e => e.task);
  }

  /**
   * ERR-08: Returns the full RetryEntry for ready tasks, preserving full TaskContext.
   * Callers should prefer this over getReadyTasks() to enable state-continuity resume.
   */
  getReadyEntries(): RetryEntry[] {
    const now = Date.now();
    return this._queue.filter(e => {
      const time = e.nextRunAt.getTime();
      return isNaN(time) || time <= now;
    });
  }

  /**
   * PERF-05: Earliest `nextRunAt` in the queue, as epoch milliseconds.
   *
   * Lets the orchestrator sleep until something is actually due instead of
   * waking on a fixed tick. An entry with an unparseable date is treated as
   * immediately ready, matching getReadyEntries().
   *
   * @returns Epoch ms of the soonest scheduled retry, or null when the queue is empty.
   */
  nextRunAt(): number | null {
    let earliest: number | null = null;
    for (const entry of this._queue) {
      const time = entry.nextRunAt.getTime();
      const at = isNaN(time) ? 0 : time;
      if (earliest === null || at < earliest) earliest = at;
    }
    return earliest;
  }

  /**
   * Removes a task from the queue once successfully completed.
   */
  async remove(jobId: string): Promise<void> {
    this._queue = this._queue.filter(e => e.task.jobId !== jobId);
    await this._save();
  }

  private async _save(): Promise<void> {
    await writeAtomic(this._stateFile, JSON.stringify(this._queue, null, 2));
  }

  get size(): number {
    return this._queue.length;
  }
}
