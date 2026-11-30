/**
 * DashboardServer — Local API and static file server for the Zora UI.
 *
 * Spec §6.0 "Web Dashboard Spec":
 *   - Binds to localhost:8070 by default.
 *   - Serves as the primary ingress for async steering.
 */

import express from 'express';
import { readFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import type { Response as ExpressResponse } from 'express';
import type { ExecutionLoop } from '../orchestrator/execution-loop.js';
import type { SessionManager } from '../orchestrator/session-manager.js';
import type { SteeringManager } from '../steering/steering-manager.js';
import type { AuthMonitor } from '../orchestrator/auth-monitor.js';
import type { LLMProvider, ProviderQuotaSnapshot } from '../types.js';
import { createAuthMiddleware } from './auth-middleware.js';
import { createLogger } from '../utils/logger.js';
import { CostTracker } from './cost-tracker.js';
import { shouldIncludeEvent } from '../utils/event-filter.js';
import type { VerbosityLevel } from '../utils/event-filter.js';
import { resolveDashboardToken } from '../config/dashboard-token.js';
import type { AgentEvent, ProjectConfig } from '../types.js';

const log = createLogger('dashboard');
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Quota threshold for marking a provider as degraded.
 * Providers with healthScore below this value are considered DEGRADED.
 */
const DEGRADED_QUOTA_THRESHOLD = 0.5;

export interface SubmitTaskFn {
  (prompt: string): Promise<string>; // returns jobId
}

export interface DashboardOptions {
  loop?: ExecutionLoop;
  providers?: LLMProvider[];
  sessionManager: SessionManager;
  steeringManager: SteeringManager;
  authMonitor: AuthMonitor;
  submitTask?: SubmitTaskFn;
  /** #325: kill switch. Routes answer 503 when unset. */
  haltSwitch?: {
    halt(by: string, reason?: string): Promise<{ state?: { persisted?: boolean }; cancelled: string[] }>;
    resume(by: string): Promise<{ persisted?: boolean }>;
    status(): { halted: boolean; by?: string; reason?: string; at?: string };
  };
  port?: number;
  host?: string;
  /**
   * Bearer token for dashboard API authentication.
   * When set, all API routes (except /api/health) require
   * Authorization: Bearer <token>. When unset, auth is
   * skipped (localhost-only use case).
   */
  dashboardToken?: string;
  /** Optional TLCI cost tracker — enables /api/tlci-stats endpoint */
  costTracker?: CostTracker;
  /** ZoraPolicy — enables /api/policy endpoint for the Security settings tab */
  policy?: import('../types.js').ZoraPolicy;
  /** Per-project identity config — name, color, icon for multi-instance differentiation */
  projectConfig?: ProjectConfig;
  /** Agent name from config.agent.name — used as fallback when project.name is unset */
  agentName?: string;
}

export class DashboardServer {
  private readonly _app: express.Application;
  private readonly _options: DashboardOptions;
  private _server: Server | undefined;
  /** TYPE-12: Map SSE clients to their verbosity level */
  private readonly _sseClients: Map<ExpressResponse, VerbosityLevel> = new Map();
  /**
   * #167: outcome of dashboard-submitted jobs, for per-job reconnect recovery.
   * Fed by the same job_completed / job_failed broadcasts that settle a job
   * (task-promise settlement), so it agrees with the SSE terminal contract —
   * unlike /api/jobs, whose status is inferred from provider events.
   * Bounded; oldest entries are evicted first.
   */
  private readonly _jobOutcomes: Map<string, { status: 'running' | 'completed' | 'failed'; text?: string; error?: string }> = new Map();
  private static readonly MAX_JOB_OUTCOMES = 200;

  private _recordJobOutcome(jobId: string, outcome: { status: 'running' | 'completed' | 'failed'; text?: string; error?: string }): void {
    this._jobOutcomes.delete(jobId); // re-insert to refresh eviction order
    this._jobOutcomes.set(jobId, outcome);
    // #167: the cap applies to finished jobs only. Evicting a still-running job
    // would report it as 'unknown' and the UI would wrongly blame a restart.
    let terminal = 0;
    for (const o of this._jobOutcomes.values()) if (o.status !== 'running') terminal++;
    for (const [id, o] of this._jobOutcomes) {
      if (terminal <= DashboardServer.MAX_JOB_OUTCOMES) break;
      if (o.status === 'running') continue;
      this._jobOutcomes.delete(id);
      terminal--;
    }
  }
  /** TLCI cost tracker — undefined when not configured */
  private readonly _tlciCostTracker: CostTracker | undefined;
  private readonly _authToken: string | undefined;
  private readonly _authMiddleware: import('express').RequestHandler | null;
  private readonly _indexHtmlPath: string;
  /**
   * Fully-rendered index.html (token already injected) — built once and reused.
   * Both the disk read and the token-injection regex work used to run per request;
   * neither depends on anything request-scoped, so both are hoisted out of the
   * hot path. `start()` warms this asynchronously; the sync read below is only a
   * fallback for the first request when the server was never started (tests).
   */
  private _indexHtmlCache: string | undefined;
  /** Pre-rendered static JSON/SVG bodies — computed on first request, then reused. */
  private _policyResponseCache: unknown | undefined;
  private _projectResponseCache: unknown | undefined;
  private _faviconCache: string | undefined;

  constructor(options: DashboardOptions) {
    this._options = options;
    this._tlciCostTracker = options.costTracker;
    // #174: one selection rule (env wins, blank ignored) shared with the daemon,
    // so a blank env var can never enable auth with an unusable token.
    this._authToken = resolveDashboardToken(options.dashboardToken);
    this._indexHtmlPath = path.join(__dirname, 'frontend', 'dist', 'index.html');
    this._app = express();

    // R22: Explicit body size limits
    this._app.use(express.json({ limit: '1mb' }));

    // R21: Rate limiting — 100 requests per 15 minutes per IP (API routes only).
    // Static assets are not rate-limited since they're served from localhost.
    this._app.use('/api', this._createRateLimiter());

    // SEC-01: Mount Bearer token auth on API routes when a token is configured.
    // When no dashboardToken is set, auth is skipped entirely — this covers
    // the localhost-only use case where the dashboard is not exposed externally.
    //
    // The middleware instance is stored as a class field so it can also be
    // applied to the index and SPA catch-all routes in _setupRoutes(), preventing
    // token leakage via unauthenticated GET '/' requests that would otherwise
    // receive window.__ZORA_TOKEN__ in the HTML response.
    this._authMiddleware = this._authToken
      ? createAuthMiddleware({ staticToken: this._authToken })
      : null;

    if (this._authMiddleware) {
      // For SSE only: promote ?token= to Authorization header.
      // EventSource cannot send custom headers; ?token= is the standard workaround.
      // All other /api/* routes must use Authorization: Bearer — never a URL token —
      // to avoid credentials appearing in server logs and referrer headers.
      this._app.get('/api/events', (req, _res, next) => {
        const raw = req.query['token'];
        if (!req.headers.authorization && typeof raw === 'string' && raw.length <= 512) {
          req.headers.authorization = `Bearer ${raw}`;
        }
        next();
      });
      this._app.use('/api', this._authMiddleware);
      log.info('Dashboard API authentication enabled');
    } else {
      log.warn('Dashboard API authentication disabled — no dashboardToken configured');
    }

    // Serve static frontend files (Vite build output).
    // index.html gets window.__ZORA_TOKEN__ injected so the React app can authenticate
    // axios calls and SSE without needing a separate token endpoint.
    // Auth is applied here too so an unauthenticated request cannot read the
    // injected token from the HTML response.
    const staticPath = path.join(__dirname, 'frontend', 'dist');
    if (this._authMiddleware) {
      this._app.get('/', this._authMiddleware, (_req, res) => this._serveIndex(res));
    } else {
      this._app.get('/', (_req, res) => this._serveIndex(res));
    }
    this._app.use(express.static(staticPath));

    this._setupRoutes();
  }

  /**
   * Simple in-memory rate limiter (no external dependency).
   * Limits to 500 API requests per 15 minutes per IP.
   * Prunes expired entries periodically to prevent unbounded memory growth.
   */
  private _createRateLimiter(): express.RequestHandler {
    const windowMs = 15 * 60 * 1000;
    const maxRequests = 500;
    const clients = new Map<string, { count: number; resetAt: number }>();
    let lastCleanup = Date.now();

    return (req, res, next) => {
      const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';

      const now = Date.now();

      // Prune expired entries every 5 minutes
      if (now - lastCleanup > 5 * 60 * 1000) {
        for (const [key, rec] of clients) {
          if (rec.resetAt <= now) clients.delete(key);
        }
        lastCleanup = now;
      }

      const record = clients.get(ip);

      if (!record || now > record.resetAt) {
        clients.set(ip, { count: 1, resetAt: now + windowMs });
        next();
        return;
      }

      record.count++;
      if (record.count > maxRequests) {
        res.status(429).json({ ok: false, error: 'Too many requests. Try again later.' });
        return;
      }

      next();
    };
  }

  private _setupRoutes(): void {
    const { steeringManager, authMonitor, sessionManager } = this._options;

    // --- System APIs ---

    /** GET /api/health — LOG-03: Comprehensive health check with provider status, system metrics */
    this._app.get('/api/health', async (_req, res) => {
      try {
        const providers = this._options.providers ?? [];
        const authStatus = await authMonitor.checkAll();

        // Build per-provider health info
        const providerHealth = await Promise.all(
          providers.map(async (p) => {
            const auth = authStatus.get(p.name) ?? { valid: false, expiresAt: null, canAutoRefresh: false, requiresInteraction: true };
            let quota;
            try {
              quota = await p.getQuotaStatus();
            } catch {
              quota = { isExhausted: false, remainingRequests: null, cooldownUntil: null, healthScore: 0 };
            }

            // Determine per-provider status
            let status: 'OK' | 'DEGRADED' | 'DOWN' = 'OK';
            if (!auth.valid) status = 'DOWN';
            else if (quota.isExhausted || quota.healthScore < DEGRADED_QUOTA_THRESHOLD) status = 'DEGRADED';

            return {
              name: p.name,
              status,
              // Back-compat: expose auth fields at top level for existing consumers
              valid: auth.valid,
              expiresAt: auth.expiresAt?.toISOString() ?? null,
              canAutoRefresh: auth.canAutoRefresh,
              auth: {
                valid: auth.valid,
                expiresAt: auth.expiresAt?.toISOString() ?? null,
                canAutoRefresh: auth.canAutoRefresh,
              },
              quota: {
                isExhausted: quota.isExhausted,
                remainingRequests: quota.remainingRequests,
                healthScore: quota.healthScore,
              },
              costTier: p.costTier,
            };
          })
        );

        // Overall system status: CRITICAL if all down, DEGRADED if any down, OK otherwise
        const downCount = providerHealth.filter(p => p.status === 'DOWN').length;
        const degradedCount = providerHealth.filter(p => p.status === 'DEGRADED').length;
        let overallStatus: 'OK' | 'DEGRADED' | 'CRITICAL' = 'OK';
        if (providers.length > 0 && downCount === providers.length) overallStatus = 'CRITICAL';
        else if (downCount > 0 || degradedCount > 0) overallStatus = 'DEGRADED';

        const mem = process.memoryUsage();

        res.json({
          ok: overallStatus !== 'CRITICAL',
          status: overallStatus,
          timestamp: new Date().toISOString(),
          providers: providerHealth,
          system: {
            uptime: Math.floor(process.uptime()),
            memoryUsage: {
              heapUsedMB: Math.round(mem.heapUsed / (1024 * 1024)),
              heapTotalMB: Math.round(mem.heapTotal / (1024 * 1024)),
              rssMB: Math.round(mem.rss / (1024 * 1024)),
            },
          },
          sseClients: this._sseClients.size,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ ok: false, status: 'CRITICAL', error: message });
      }
    });

    /** GET /api/quota — Provider quota, usage, and cost snapshots */
    this._app.get('/api/quota', async (_req, res) => {
      const providers = this._options.providers ?? [];
      try {
        const authStatus = await authMonitor.checkAll();
        const snapshots: ProviderQuotaSnapshot[] = await Promise.all(
          providers.map(async (p) => ({
            name: p.name,
            auth: authStatus.get(p.name) ?? { valid: false, expiresAt: null, canAutoRefresh: false, requiresInteraction: true },
            quota: await p.getQuotaStatus(),
            usage: p.getUsage(),
            costTier: p.costTier,
          }))
        );
        res.json({ ok: true, providers: snapshots });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ ok: false, error: message });
      }
    });

    /**
     * GET /api/task/:jobId — job-scoped recovery for a reconnecting chat tab.
     * status: running | completed | failed | unknown (never seen, or the
     * daemon restarted and lost it).
     */
    this._app.get('/api/task/:jobId', (req, res) => {
      const jobId = req.params['jobId'] ?? '';
      const outcome = this._jobOutcomes.get(jobId);
      if (!outcome) return res.json({ ok: true, jobId, status: 'unknown' });
      res.json({ ok: true, jobId, ...outcome });
    });

    /** GET /api/jobs — R14: List active and historical jobs via SessionManager */
    this._app.get('/api/jobs', async (_req, res) => {
      try {
        const sessions = await sessionManager.listSessions();
        res.json({
          jobs: sessions.map(s => ({
            jobId: s.jobId,
            eventCount: s.eventCount,
            lastActivity: s.lastActivity?.toISOString() ?? null,
            status: s.status,
          })),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ ok: false, error: message });
      }
    });

    /**
     * GET /api/history?limit=N — Return the last N sessions' events for chat replay.
     * The frontend fetches this on load to hydrate the message history.
     */
    this._app.get('/api/history', async (req, res) => {
      try {
        const limit = Math.min(Number(req.query.limit ?? 1), 5);
        const sessions = await sessionManager.listSessions();
        const recent = sessions
          .sort((a, b) => (b.lastActivity?.getTime() ?? 0) - (a.lastActivity?.getTime() ?? 0))
          .slice(0, limit);

        // Only include message-relevant event types — skip tool_result (verbose/large)
        const CHAT_TYPES = new Set(['text', 'text_delta', 'tool_call', 'job_update', 'error']);
        const allEvents: Array<{ jobId: string; event: unknown }> = [];
        for (const session of recent.reverse()) {
          const events = await sessionManager.getHistory(session.jobId);
          for (const event of events) {
            const e = event as { type?: string };
            if (CHAT_TYPES.has(e.type ?? '')) {
              allEvents.push({ jobId: session.jobId, event });
            }
          }
        }
        res.json({ ok: true, events: allEvents });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ ok: false, error: message });
      }
    });

    /** GET /api/system — Real process metrics for dashboard System Info panel */
    this._app.get('/api/system', (_req, res) => {
      const mem = process.memoryUsage();
      res.json({
        uptime: Math.floor(process.uptime()),
        memory: {
          used: Math.round(mem.heapUsed / (1024 * 1024)),
          total: Math.round(mem.heapTotal / (1024 * 1024)),
        },
      });
    });

    // --- Task Submission ---

    /** POST /api/task — Submit a new task to the orchestrator */
    this._app.post('/api/task', async (req, res) => {
      const { prompt } = req.body;

      if (typeof prompt !== 'string' || !prompt.trim()) {
        return res.status(400).json({ ok: false, error: 'prompt must be a non-empty string' });
      }

      const { submitTask } = this._options;
      if (!submitTask) {
        return res.status(503).json({ ok: false, error: 'Task submission not available' });
      }

      try {
        const jobId = await submitTask(prompt.trim());
        // Never overwrite a terminal outcome that settled before this line ran.
        if (!this._jobOutcomes.has(jobId)) this._recordJobOutcome(jobId, { status: 'running' });
        // Note: job_started event is now emitted by the orchestrator via onEvent callback
        res.json({ ok: true, jobId });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ ok: false, error: message });
      }
    });

    // --- #325: kill switch ---
    // Behind the same bearer auth as every /api route. A halted Zora has no
    // tools, so she cannot call /api/resume on herself.

    this._app.get('/api/halt', (_req, res) => {
      const sw = this._options.haltSwitch;
      if (!sw) return res.status(503).json({ ok: false, error: 'Kill switch not available' });
      res.json({ ok: true, ...sw.status() });
    });

    this._app.post('/api/halt', async (req, res) => {
      const sw = this._options.haltSwitch;
      if (!sw) return res.status(503).json({ ok: false, error: 'Kill switch not available' });
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : undefined;
      try {
        const { state, cancelled } = await sw.halt('dashboard', reason);
        // #325: persisted=false means it holds only until a restart.
        res.json({ ok: true, halted: true, cancelled, persisted: state?.persisted !== false });
      } catch (err) {
        res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });

    this._app.post('/api/resume', async (_req, res) => {
      const sw = this._options.haltSwitch;
      if (!sw) return res.status(503).json({ ok: false, error: 'Kill switch not available' });
      try {
        const state = await sw.resume('dashboard');
        res.json({ ok: true, halted: false, persisted: state?.persisted !== false });
      } catch (err) {
        res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });

    // --- Steering APIs ---

    /** POST /api/steer — Inject a steering message */
    this._app.post('/api/steer', async (req, res) => {
      const { jobId, message, author, source } = req.body;

      if (typeof jobId !== 'string' || !jobId.trim() || typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ ok: false, error: 'jobId and message must be non-empty strings' });
      }

      try {
        await steeringManager.injectMessage({
          type: 'steer',
          jobId,
          message,
          author: author ?? 'web-user',
          source: source ?? 'dashboard',
          timestamp: new Date()
        });
        res.json({ ok: true });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        res.status(500).json({ ok: false, error: errorMessage });
      }
    });

    // --- R17: SSE endpoint for real-time job updates ---

    /** GET /api/events — Server-Sent Events stream for live job status
     *  TYPE-12: Accepts ?verbosity=terse|normal|verbose (default: normal) */
    this._app.get('/api/events', (req, res) => {
      const verbosity = (['terse', 'normal', 'verbose'].includes(req.query.verbosity as string)
        ? req.query.verbosity
        : 'normal') as VerbosityLevel;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      res.write('data: {"type":"connected"}\n\n');
      this._sseClients.set(res, verbosity);

      // Keep-alive comment every 30s to prevent proxy/firewall timeouts
      const keepAlive = setInterval(() => {
        res.write(': keepalive\n\n');
      }, 30_000);

      req.on('close', () => {
        clearInterval(keepAlive);
        this._sseClients.delete(res);
      });
    });

    /** GET /api/tlci-stats — TLCI cost tracker snapshot for dashboard UI */
    this._app.get('/api/tlci-stats', async (_req, res) => {
      if (!this._tlciCostTracker) {
        res.status(503).json({ error: 'TLCI cost tracker not enabled' });
        return;
      }
      try {
        const snapshot = await this._tlciCostTracker.getSnapshot();
        res.json(snapshot);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // /api/policy — exposes real ZoraPolicy in the shape SecuritySettings.tsx expects
    this._app.get('/api/policy', (_req, res) => {
      const p = this._options.policy;
      if (!p) {
        res.status(503).json({ ok: false, error: 'Policy not available' });
        return;
      }
      // The policy is fixed for the process lifetime, so the response body is
      // built once instead of on every dashboard poll.
      if (this._policyResponseCache === undefined) {
        // Derive a human-readable preset from shell mode
        const preset = p.shell.mode === 'deny_all' ? 'safe'
          : p.shell.mode === 'allowlist' ? 'balanced'
          : 'power';
        // Return paths as-configured (~ unexpanded) to avoid leaking the
        // server's home directory path to browser clients.
        this._policyResponseCache = {
          ok: true,
          policy: {
            preset,
            allowedPaths: p.filesystem.allowed_paths ?? [],
            deniedPaths: p.filesystem.denied_paths ?? [],
            allowedCommands: p.shell.allowed_commands ?? [],
            blockedCommands: p.shell.denied_commands ?? [],
          },
        };
      }
      res.json(this._policyResponseCache);
    });

    // GET /api/project — project identity for multi-instance differentiation
    this._app.get('/api/project', (_req, res) => {
      // Derived entirely from constructor options, so compute it once.
      if (this._projectResponseCache === undefined) {
        // Normalize: trim whitespace and enforce the same 40-char cap as the config loader.
        // Using || (not ??) so empty strings and whitespace-only values fall through to the fallback.
        const normalize = (v?: string): string | undefined => {
          const trimmed = v?.trim();
          return trimmed ? trimmed.slice(0, 40) : undefined;
        };

        const projectName =
          normalize(this._options.projectConfig?.name) ??
          normalize(this._options.agentName) ??
          'Zora';

        this._projectResponseCache = {
          name: projectName,
          description: this._options.projectConfig?.description ?? null,
          color: this._options.projectConfig?.color ?? null,
          icon: this._options.projectConfig?.icon ?? null,
          port: this._options.port ?? 8070,
        };
      }
      res.json(this._projectResponseCache);
    });

    // GET /favicon.svg — dynamic colored favicon matching project.color
    this._app.get('/favicon.svg', (_req, res) => {
      if (this._faviconCache === undefined) {
        const color = this._options.projectConfig?.color ?? '#ffb347';
        this._faviconCache =
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="${color}"/><text x="16" y="22" text-anchor="middle" font-size="16" fill="#0a0b0f" font-family="monospace" font-weight="bold">Z</text></svg>`;
      }
      res.setHeader('Content-Type', 'image/svg+xml');
      res.send(this._faviconCache);
    });

    // Catch-all: serve index.html for SPA routing (with token injection).
    // Auth is applied so the token injected into the HTML is not readable by
    // unauthenticated clients. API paths fall through to a 404 rather than
    // being served the SPA shell, which would mask missing API routes.
    if (this._authMiddleware) {
      this._app.get('*', this._authMiddleware, (req, res) => {
        if (req.path.startsWith('/api')) {
          res.status(404).json({ error: 'Not found' });
          return;
        }
        this._serveIndex(res);
      });
    } else {
      this._app.get('*', (req, res) => {
        if (req.path.startsWith('/api')) {
          res.status(404).json({ error: 'Not found' });
          return;
        }
        this._serveIndex(res);
      });
    }
  }

  /**
   * Broadcast an event to all connected SSE clients.
   *
   * Per the SSE spec, each line in a multi-line `data:` field is sent as a
   * separate `data:` prefixed line.  JSON.stringify escapes control characters
   * but if the serialised string somehow contains literal newlines (e.g. from
   * pre-stringified content embedded in the event) the EventSource parser
   * would split them, breaking JSON.parse on the client.  We guard against
   * this by splitting on newlines and emitting each as its own `data:` line —
   * the browser's EventSource will concatenate them with `\n` before handing
   * the reassembled string to the `onmessage` handler.
   */
  broadcastEvent(event: { type: string; data: unknown; jobId?: string }): void {
    if (event.jobId && (event.type === 'job_completed' || event.type === 'job_failed')) {
      const d = (event.data ?? {}) as Record<string, unknown>;
      this._recordJobOutcome(event.jobId, event.type === 'job_completed'
        ? { status: 'completed', text: typeof d['text'] === 'string' ? d['text'] : undefined }
        : { status: 'failed', error: typeof d['error'] === 'string' ? d['error'] : 'Task failed' });
    }
    const json = JSON.stringify(event);
    // Split on any literal newline that might have survived serialisation
    const lines = json.split(/\r?\n/);
    const payload = lines.map(l => `data: ${l}`).join('\n') + '\n\n';

    for (const [client, verbosity] of this._sseClients) {
      // TYPE-12: Filter events based on client's verbosity level.
      // If the event data looks like an AgentEvent (has a type field that
      // matches AgentEventType), apply verbosity filtering.
      const eventData = event.data as Record<string, unknown> | undefined;
      if (eventData && typeof eventData === 'object' && 'type' in eventData && 'timestamp' in eventData) {
        if (!shouldIncludeEvent(eventData as unknown as AgentEvent, verbosity)) {
          continue; // Skip this event for this client
        }
      }

      try {
        client.write(payload);
      } catch {
        // Client disconnected — remove and clean up
        this._sseClients.delete(client);
        try { client.end(); } catch { /* already closed */ }
      }
    }
  }

  /** Inject __ZORA_TOKEN__ into raw index.html when auth is enabled. */
  private _renderIndex(raw: string): string {
    if (!this._authToken) return raw;
    // #174: the token can now come from config, so serialize it HTML-safely
    // (no </script> breakout, no U+2028/9) and insert with function replacers so
    // dollar-sign sequences in the token are literal, not replacement patterns.
    const safe = JSON.stringify(this._authToken)
      .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
      .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    const script = `<script>window.__ZORA_TOKEN__=${safe};</script>`;
    // Case-insensitive replace so minified/transformed HTML still works
    const patched = raw.replace(/<\/head>/i, () => `${script}</head>`);
    if (patched !== raw) return patched;
    // </head> not found — prepend script to body as fallback
    return raw.replace(/<body/i, () => `${script}<body`) || raw;
  }

  /** Serve index.html with __ZORA_TOKEN__ injected when auth is enabled. */
  private _serveIndex(res: import('express').Response): void {
    try {
      // Cached, already-rendered HTML — no disk I/O and no regex work per request.
      // Token injection is deterministic at startup, so the cache is valid for the
      // lifetime of the process.
      if (this._indexHtmlCache === undefined) {
        this._indexHtmlCache = this._renderIndex(readFileSync(this._indexHtmlPath, 'utf-8'));
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(this._indexHtmlCache);
    } catch (err) {
      log.error({ err }, 'Failed to serve index.html');
      if (!res.headersSent) {
        res.status(500).send('Internal server error');
      }
    }
  }

  /**
   * Starts the dashboard server on localhost.
   */
  async start(): Promise<void> {
    const port = this._options.port ?? 8070;
    const host = this._options.host ?? '127.0.0.1';

    // Warm the index.html cache off the request path. Best-effort: a missing
    // frontend build (dev/test) leaves the cache unset and _serveIndex() falls
    // back to its sync read, preserving the existing error handling.
    if (this._indexHtmlCache === undefined) {
      try {
        const raw = await fsp.readFile(this._indexHtmlPath, 'utf-8');
        this._indexHtmlCache = this._renderIndex(raw);
      } catch {
        // Frontend not built — _serveIndex() reports the error per request.
      }
    }

    return new Promise((resolve) => {
      this._server = this._app.listen(port, host, () => {
        log.info({ host, port }, 'Zora Tactical Interface active');
        resolve();
      });
      this._server.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          log.warn({ port }, `Dashboard port ${port} in use — continuing without dashboard UI`);
          this._server = undefined;
          resolve(); // Don't crash — Signal channel and other features still work
        } else {
          log.error({ err }, 'Dashboard server error');
          resolve();
        }
      });
    });
  }

  /**
   * Stops the dashboard server.
   */
  async stop(): Promise<void> {
    // Close all SSE connections
    for (const [client] of this._sseClients) {
      client.end();
    }
    this._sseClients.clear();

    if (this._server) {
      await new Promise<void>((resolve, reject) => {
        this._server!.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  }
}
