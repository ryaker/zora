/**
 * ClaudeProvider — LLMProvider implementation backed by the Claude Agent SDK.
 *
 * Spec §4.2 "Claude Provider" (type: "claude-sdk"):
 *   - SDK: @anthropic-ai/claude-agent-sdk
 *   - Authentication: Mac session token (no API key required)
 *   - Execution mode: Embedded agent with streaming events
 *   - Max turns: configurable (default 200)
 *
 * Design decisions:
 *   - query function is dependency-injected (queryFn) so tests never spawn real processes
 *   - SDKMessage → AgentEvent mapping is explicit and exhaustive
 *   - AbortController wired through for clean cancellation
 *   - Auth/quota checks use accountInfo() probe on the Query object
 */

import type {
  LLMProvider,
  AuthStatus,
  QuotaStatus,
  ProviderUsage,
  AgentEvent,
  AgentEventType,
  TaskContext,
  ProviderCapability,
  CostTier,
  ProviderConfig,
  ZoraPolicy,
  ImageInput,
} from '../types.js';
import {
  isTextEvent, isToolCallEvent, isToolResultEvent, isSteeringEvent,
} from '../types.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { buildZoraMcpServer } from '../tools/zora-mcp-server.js';
import { toSdkMcpServers } from '../config/loader.js';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { ZoraSdkHooks } from '../hooks/sdk-hook-bridge.js';
import { buildEnforcedSdkOptions } from '../security/enforced-sdk-options.js';
import { buildShellSandboxSpec, sandboxModeOf, toSdkSandboxSettings } from '../security/shell-sandbox.js';

// ─── SDK types (re-exported for test fixture typing) ────────────────

/**
 * Minimal subset of SDK message types we consume.
 * Using structural types rather than importing SDK internals directly
 * to keep the boundary clean and testable.
 */

export interface SDKAssistantMessage {
  type: 'assistant';
  uuid: string;
  session_id: string;
  message: {
    role: 'assistant';
    content: Array<
      | { type: 'text'; text: string }
      | { type: 'thinking'; thinking: string }
      | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
      | { type: 'tool_result'; tool_use_id: string; content: unknown }
    >;
  };
  parent_tool_use_id: string | null;
}

export interface SDKResultMessage {
  type: 'result';
  subtype: 'success' | 'error_max_turns' | 'error_during_execution' | 'error_max_budget_usd' | 'error_max_structured_output_retries';
  uuid: string;
  session_id: string;
  duration_ms: number;
  is_error: boolean;
  num_turns: number;
  result?: string;
  total_cost_usd: number;
  errors?: string[];
}

export interface SDKSystemMessage {
  type: 'system';
  subtype: string;
  uuid: string;
  session_id: string;
  model?: string;
  tools?: string[];
}

/**
 * #219: the SDK reports "some settings did not load" as an informational system
 * message tagged `settings_not_in_effect`. The tag lives in the bundled Claude
 * Code binary, not the SDK's type declarations, so it is read structurally.
 *
 * Only the stable tag and trusted metadata are carried. The SDK's diagnostic
 * text is deliberately dropped: it is not under Zora's control, so it must not
 * be persisted into the audit log (a length cap is not redaction).
 */
export interface SettingsNotInEffectNotice {
  tag: 'settings_not_in_effect';
  /** Zora job the run belongs to, when known. */
  jobId?: string;
  /** SDK session id from the same message, when present. */
  sessionId?: string;
  /** Which Zora path observed it (provider name or execution-loop label). */
  source: string;
}

export type SystemNoticeHandler = (notice: SettingsNotInEffectNotice) => void;

/** Returns a metadata-only notice if `message` is the settings_not_in_effect system message. */
export function extractSettingsNotice(
  message: unknown,
  ctx: { source: string; jobId?: string },
): SettingsNotInEffectNotice | null {
  if (typeof message !== 'object' || message === null) return null;
  const m = message as Record<string, unknown>;
  if (m.type !== 'system' || m.subtype !== 'informational' || m.tag !== 'settings_not_in_effect') {
    return null;
  }
  return {
    tag: 'settings_not_in_effect',
    source: ctx.source,
    ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
    ...(typeof m.session_id === 'string' ? { sessionId: m.session_id } : {}),
  };
}

export interface SDKUserMessage {
  type: 'user';
  uuid?: string;
  session_id: string;
  message: unknown;
  parent_tool_use_id: string | null;
}

export type SDKMessage =
  | SDKAssistantMessage
  | SDKResultMessage
  | SDKSystemMessage
  | SDKUserMessage
  | { type: string; [key: string]: unknown }; // catch-all for types we don't handle

/**
 * Minimal Query interface matching what the SDK returns.
 * We only depend on the AsyncGenerator behavior + abort.
 */
export interface SDKQuery extends AsyncGenerator<SDKMessage, void> {
  abort?: () => void;
}

/**
 * #338: the one user message Zora streams in when a task carries images. The
 * SDK's SDKUserMessage, narrowed to what Zora sets.
 */
export interface SDKUserMessageInput {
  type: 'user';
  message: { role: 'user'; content: Array<Record<string, unknown>> };
  parent_tool_use_id: null;
}

/**
 * #338: the task prompt as one user message with the images before the text
 * (the order Anthropic recommends). The SDK closes its input once this
 * iterable ends, so the run finishes exactly as it does with a string prompt.
 */
export function promptWithImages(text: string, images: ImageInput[]): AsyncIterable<SDKUserMessageInput> {
  const content: Array<Record<string, unknown>> = [
    ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })),
    { type: 'text', text },
  ];
  return (async function* () {
    yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };
  })();
}

/**
 * The injectable query function type.
 * Matches the SDK's `query({ prompt, options })` signature.
 */
export type QueryFn = (params: {
  /** #338: a single streamed user message when the task carries images. */
  prompt: string | AsyncIterable<SDKUserMessageInput>;
  options?: Record<string, unknown>;
}) => SDKQuery;

/**
 * SDK-04: default model for the Claude provider.
 *
 * Kept as a named constant so the CLI's generated config and the runtime
 * fallback cannot drift apart — they did, and a new install got a different
 * model depending on whether `model` was written into config.toml.
 */
import { DEFAULT_CLAUDE_MODEL } from './model-defaults.js';
export { DEFAULT_CLAUDE_MODEL };

// ─── Provider Options ───────────────────────────────────────────────

export interface ClaudeProviderOptions {
  /** Provider config from config.toml */
  config: ProviderConfig;

  /** Injected query function. Defaults to the real SDK's query(). */
  queryFn?: QueryFn;

  /** Working directory for the agent. Defaults to process.cwd(). */
  cwd?: string;
  /** #325: Zora config dir whose control files the shell sandbox protects (plus ~/.zora always). */
  zoraDir?: string;

  /** System prompt prefix. */
  systemPrompt?: string;

  /** Allowed tools list for the SDK. */
  allowedTools?: string[];

  /**
   * SEC-20: Permission mode. Defaults to 'default', which is the only mode in
   * which the SDK consults `canUseTool`.
   *
   * The SDK's permission-bypass mode is deliberately not offered here: it skips
   * every permission check, the SDK does not invoke `canUseTool` under it, and
   * it requires `allowDangerouslySkipPermissions` which Zora never sets. While
   * it was the default, PolicyEngine, the SEC-10 capability tokens, and the
   * channel allowlist were all inert on the main task path and policy.toml was
   * advisory. Anyone who genuinely wants that mode can set the SDK flag
   * themselves and own the consequences.
   *
   * SEC-23: narrowed to the single literal `'default'`. It was a three-member
   * union whose other two members no call site used and neither of which
   * consults `canUseTool` for every tool. The invariant "permissionMode is
   * 'default' everywhere" is now checked by the compiler rather than by a grep.
   */
  permissionMode?: 'default';

  /**
   * SEC-21: provider-level SDK hooks. Per-task hooks arrive on
   * `TaskContext.sdkHooks` and take precedence for the events they define.
   */
  hooks?: ZoraSdkHooks;

  /**
   * SEC-23: the resolved policy, so the provider can put layer [1] of the
   * enforcement chain — the static `disallowedTools` ban — in front of the
   * dynamic gates. Both CLI factories pass it. When absent the provider still
   * runs (the dynamic gates are unaffected) but with no static bans, so leaving
   * it out is a real, if quiet, weakening; the coverage test asserts the
   * factories supply it.
   */
  policy?: ZoraPolicy;
}

// ─── Claude Provider ────────────────────────────────────────────────

export class ClaudeProvider implements LLMProvider {
  readonly name: string;
  readonly rank: number;
  readonly capabilities: ProviderCapability[];
  readonly costTier: CostTier;

  private readonly _config: ProviderConfig;
  private _queryFn: QueryFn;
  private readonly _cwd: string;
  private readonly _systemPrompt: string;
  private readonly _allowedTools: string[];
  private readonly _hooks: ZoraSdkHooks;
  /** SEC-23: source for the policy-derived static tool bans. */
  private readonly _policy: ZoraPolicy | undefined;
  /** #325: SDK `sandbox` option derived from policy; undefined = off. */
  private readonly _sandbox: Record<string, unknown> | undefined;

  /** Active queries indexed by jobId for abort support */
  private readonly _activeQueries: Map<string, { abort: AbortController; query: SDKQuery }> = new Map();

  /** Circuit breaker for failure tracking (PROV-02) */
  private readonly _circuitBreaker: CircuitBreaker;

  /** Cached auth status from last check */
  private _lastAuthStatus: AuthStatus | null = null;

  /** Track cumulative cost */
  private _totalCostUsd = 0;

  /** Track cumulative token usage */
  private _totalInputTokens = 0;
  private _totalOutputTokens = 0;
  private _requestCount = 0;
  private _lastRequestAt: Date | null = null;

  /** #219: receives settings_not_in_effect notices; wired by the Orchestrator to the audit log. */
  private _systemNoticeHandler: SystemNoticeHandler | null = null;

  setSystemNoticeHandler(handler: SystemNoticeHandler | null): void {
    this._systemNoticeHandler = handler;
  }

  constructor(options: ClaudeProviderOptions) {
    const { config } = options;
    this.name = config.name;
    this.rank = config.rank;
    this.capabilities = config.capabilities;
    this.costTier = config.cost_tier;

    this._config = config;
    this._cwd = options.cwd ?? process.cwd();
    this._systemPrompt = options.systemPrompt ?? '';
    this._allowedTools = options.allowedTools ?? [];
    this._hooks = options.hooks ?? {};
    this._policy = options.policy;
    this._sandbox = options.policy
      ? toSdkSandboxSettings(
          buildShellSandboxSpec(options.policy, options.zoraDir ? [options.zoraDir] : []),
          sandboxModeOf(options.policy),
          options.policy,
        )
      : undefined;
    this._circuitBreaker = new CircuitBreaker();

    // Dependency injection: use provided queryFn or lazy-load the real SDK
    if (options.queryFn) {
      this._queryFn = options.queryFn;
    } else {
      // Lazy import to avoid requiring the SDK at construction time
      // This will be resolved at first execute() call
      this._queryFn = null as unknown as QueryFn;
    }
  }

  /**
   * Resolve the query function — lazy-loads the real SDK if no mock was injected.
   */
  private async _resolveQueryFn(): Promise<QueryFn> {
    if (this._queryFn) return this._queryFn;

    // Dynamic import of the real SDK
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    const realQuery = sdk.query as unknown as QueryFn;
    // Cache it so we don't re-import
    this._queryFn = realQuery;
    return realQuery;
  }

  // ─── LLMProvider interface ──────────────────────────────────────

  /** #338: every Claude model Zora runs takes image input. */
  async canSeeImages(): Promise<boolean> {
    return true;
  }

  async isAvailable(): Promise<boolean> {
    // Claude is available if:
    // 1. Provider is enabled in config
    // 2. Auth is valid (or we haven't checked yet — optimistic)
    // 3. Circuit breaker is not OPEN (PROV-02)
    if (!this._config.enabled) return false;
    if (this._lastAuthStatus && !this._lastAuthStatus.valid) return false;
    if (this._circuitBreaker.isOpen()) return false;
    return true;
  }

  async checkAuth(): Promise<AuthStatus> {
    // For the injected mock path, we can't probe the real SDK.
    // Return optimistic auth if we have no cached status.
    // In production, the orchestrator's heartbeat loop calls this periodically
    // and the real SDK will surface auth errors during execute().
    if (this._lastAuthStatus) {
      return this._lastAuthStatus;
    }

    // Default to optimistic — auth will be validated on first execute()
    const status: AuthStatus = {
      valid: true,
      expiresAt: null,
      canAutoRefresh: true,
      requiresInteraction: false,
    };
    this._lastAuthStatus = status;
    return status;
  }

  async getQuotaStatus(): Promise<QuotaStatus> {
    // PROV-01: Derive health score from circuit breaker state
    const cbState = this._circuitBreaker.getState();
    return {
      isExhausted: cbState === 'OPEN',
      remainingRequests: null,
      cooldownUntil: null,
      healthScore: this._circuitBreaker.healthScore,
    };
  }

  async *execute(task: TaskContext): AsyncGenerator<AgentEvent> {
    // PROV-02: Reject immediately if circuit breaker is OPEN
    if (this._circuitBreaker.isOpen()) {
      yield {
        type: 'error' as AgentEventType,
        timestamp: new Date(),
        source: this.name,
        content: {
          message: `Circuit breaker is OPEN for provider ${this.name} — too many recent failures`,
          isCircuitOpen: true,
        },
      };
      return;
    }

    const queryFn = await this._resolveQueryFn();
    const abortController = new AbortController();

    // SDK-01: register Zora's tools as an in-process MCP server. The previous
    // `sdkOptions['customTools'] = ...` was a no-op — the SDK has no such option,
    // so every Zora tool was dropped before it reached the model (and the .map()
    // stripped `handler`, so even a passthrough could not have executed).
    // #254 review: `disableTools` (set by the internal single-shot text paths
    // when an Ollama-first router falls back to Claude) means SEC-23's
    // `toolSurface: 'none'`: no Zora tools, no built-ins, no inherited MCP.
    const noTools = task.disableTools === true;
    // #279: `[mcp.servers]` connectors are the base servers; zora-tools is
    // merged over them so a configured server cannot shadow Zora's own.
    const { mcpServers, toolNames: zoraToolNames } = noTools
      ? buildZoraMcpServer(undefined)
      : buildZoraMcpServer(
        task.customTools,
        task.mcpServers ? (toSdkMcpServers(task.mcpServers) as Record<string, McpServerConfig>) : undefined,
      );

    // SEC-21: PreToolUse/PostToolUse hooks are the pre-execution layer. They run
    // ahead of canUseTool and a deny there is a real deny — the SDK never
    // invokes the tool. Per-task hooks win over provider-level ones per event.
    const hooks: ZoraSdkHooks = { ...this._hooks, ...(task.sdkHooks ?? {}) };

    // SEC-23: the whole enforcement half of the options comes from one builder,
    // shared with every ExecutionLoop path. This used to be four independent
    // hand-assembled objects that each decided which defenses to include, which
    // is precisely how the heartbeat path ended up without a hook chain.
    //
    // An allowlist is a filter, not a registry: when `_allowedTools` is empty the
    // builder returns `undefined` and the key stays unset, so the SDK permits its
    // built-ins and the zora-tools MCP server alike. When it is set, Zora's own
    // tools have to be named explicitly or the filter would drop them — hence
    // `extraAllowedTools`.
    const enforced = buildEnforcedSdkOptions({
      // No policy supplied (library embedding, tests) means no *static* bans;
      // canUseTool and the hook chain are unaffected.
      policy: this._policy,
      canUseTool: task.canUseTool,
      hooks,
      baseAllowedTools: this._allowedTools.length > 0 ? this._allowedTools : undefined,
      extraAllowedTools: zoraToolNames,
      ...(noTools ? { toolSurface: 'none' as const } : {}),
    });

    // Build SDK options
    const sdkOptions: Record<string, unknown> = {
      abortController,
      // SDK-04: default to the current Opus generation. 'claude-sonnet-4-6' is
      // two generations back — it still works, but new installs were getting a
      // previous-generation default.
      model: task.modelOverride ?? this._config.model ?? DEFAULT_CLAUDE_MODEL,
      cwd: this._cwd,
      maxTurns: task.maxTurns ?? this._config.max_turns ?? 200,
      // Prefer the per-task system prompt, falling back to the provider default.
      systemPrompt: task.systemPrompt || this._systemPrompt,
      permissionMode: enforced.permissionMode,
      disallowedTools: enforced.disallowedTools,
    };

    if (noTools) {
      // `allowedTools: []` only filters permission prompts; `tools: []` removes
      // the built-ins from the model's context (#194), strictMcpConfig drops
      // settings-inherited MCP servers.
      sdkOptions['tools'] = [];
      sdkOptions['strictMcpConfig'] = true;
    } else if (Object.keys(mcpServers).length > 0) {
      sdkOptions['mcpServers'] = mcpServers;
    }
    if (enforced.allowedTools) {
      sdkOptions['allowedTools'] = enforced.allowedTools;
    }
    // #325: OS sandbox for the SDK's Bash, from the same policy-derived spec
    // as the Ollama bash tool. Undefined when policy or mode leave it off.
    if (!noTools && this._sandbox) {
      sdkOptions['sandbox'] = this._sandbox;
    }
    if (enforced.canUseTool) {
      sdkOptions['canUseTool'] = enforced.canUseTool;
    }
    if (Object.keys(enforced.hooks).length > 0) {
      sdkOptions['hooks'] = enforced.hooks;
    }

    // SDK-04: reasoning effort, when configured. Left unset otherwise so the
    // SDK's own default applies rather than Zora pinning one.
    if (this._config.effort) {
      sdkOptions['effort'] = this._config.effort;
    }

    // Build the prompt from task context
    // #338: with images, the same text goes as one streamed user message.
    const textPrompt = this._buildPrompt(task);
    const prompt = task.images?.length ? promptWithImages(textPrompt, task.images) : textPrompt;

    // TYPE-11: Track turn count and tool timing for lifecycle events
    let turnCount = 0;
    const taskStartTime = Date.now();
    const pendingTools = new Map<string, number>(); // toolCallId → start timestamp

    // TYPE-11: Emit task.start before any SDK interaction
    yield {
      type: 'task.start' as AgentEventType,
      timestamp: new Date(),
      source: this.name,
      content: { jobId: task.jobId, task: task.task },
    };

    try {
      // Create the SDK query
      const sdkQuery = queryFn({ prompt, options: sdkOptions });

      // Register for abort support
      this._activeQueries.set(task.jobId, { abort: abortController, query: sdkQuery });

      let emittedResult = false;

      for await (const message of sdkQuery) {
        // TYPE-11: Emit turn.start on each new assistant message
        if (message.type === 'assistant') {
          turnCount++;
          yield {
            type: 'turn.start' as AgentEventType,
            timestamp: new Date(),
            source: this.name,
            content: { turn: turnCount },
          };
        }

        const notice = extractSettingsNotice(message, { source: this.name, jobId: task.jobId });
        if (notice && this._systemNoticeHandler) {
          try {
            this._systemNoticeHandler(notice);
          } catch {
            // Observational only: an audit failure must not break the task.
          }
        }

        const events = this._mapSDKMessage(message);
        for (const event of events) {
          // TYPE-11: Emit tool.start before tool_call, tool.end after tool_result
          if (event.type === 'tool_call') {
            const tc = event.content as { toolCallId: string; tool: string };
            pendingTools.set(tc.toolCallId, Date.now());
            yield {
              type: 'tool.start' as AgentEventType,
              timestamp: new Date(),
              source: this.name,
              content: { toolCallId: tc.toolCallId, tool: tc.tool },
            };
          }

          if (event.type === 'done' || (event.type === 'error' && message.type === 'result')) {
            emittedResult = true;
          }
          yield event;

          // TYPE-11: Emit tool.end after tool_result
          if (event.type === 'tool_result') {
            const tr = event.content as { toolCallId: string; result?: unknown; error?: string };
            const startTime = pendingTools.get(tr.toolCallId);
            pendingTools.delete(tr.toolCallId);
            yield {
              type: 'tool.end' as AgentEventType,
              timestamp: new Date(),
              source: this.name,
              content: {
                toolCallId: tr.toolCallId,
                tool: '', // tool name not available on result
                duration_ms: startTime ? Date.now() - startTime : undefined,
                error: tr.error,
              },
            };
          }

          // If we got a result message, update internal state
          if (message.type === 'result') {
            this._handleResultMessage(message as SDKResultMessage);
          }
        }

        // TYPE-11: Emit turn.end after processing an assistant message
        if (message.type === 'assistant') {
          yield {
            type: 'turn.end' as AgentEventType,
            timestamp: new Date(),
            source: this.name,
            content: { turn: turnCount },
          };
        }
      }

      // PROV-02: Record success on the circuit breaker
      this._circuitBreaker.recordSuccess();

      // TYPE-11: Emit task.end
      yield {
        type: 'task.end' as AgentEventType,
        timestamp: new Date(),
        source: this.name,
        content: {
          jobId: task.jobId,
          duration_ms: Date.now() - taskStartTime,
          success: true,
        },
      };

      // Only yield fallback if the SDK never emitted a result message
      if (!emittedResult) {
        yield {
          type: 'done' as AgentEventType,
          timestamp: new Date(),
          source: this.name,
          content: { text: '' },
        };
      }
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);

      // PROV-02: Record failure on the circuit breaker
      this._circuitBreaker.recordFailure();

      // Check for specific error types that indicate auth/quota issues
      if (this._isAuthError(errorMessage)) {
        this._lastAuthStatus = {
          valid: false,
          expiresAt: null,
          canAutoRefresh: false,
          requiresInteraction: true,
        };
      }

      yield {
        type: 'error' as AgentEventType,
        timestamp: new Date(),
        source: this.name,
        content: {
          message: errorMessage,
          isAuthError: this._isAuthError(errorMessage),
          isQuotaError: this._isQuotaError(errorMessage),
        },
      };

      // TYPE-11: Emit task.end on error
      yield {
        type: 'task.end' as AgentEventType,
        timestamp: new Date(),
        source: this.name,
        content: {
          jobId: task.jobId,
          duration_ms: Date.now() - taskStartTime,
          success: false,
        },
      };
    } finally {
      this._activeQueries.delete(task.jobId);
    }
  }

  async abort(jobId: string): Promise<void> {
    const entry = this._activeQueries.get(jobId);
    if (entry) {
      entry.abort.abort();
      this._activeQueries.delete(jobId);
    }
  }

  // ─── SDK Message Mapping ──────────────────────────────────────────

  /**
   * Map an SDK message to zero or more AgentEvents.
   *
   * One SDK message can produce multiple events because an 'assistant' message
   * contains an array of content blocks (thinking, text, tool_use, tool_result),
   * each of which becomes a separate AgentEvent.
   *
   * Message type mapping:
   *  - 'assistant' -> one event per content block (thinking/text/tool_call/tool_result).
   *  - 'result' -> one 'done' event (success) or one 'error' event (failure).
   *  - 'system'/'user' -> no events (informational/replay only).
   *  - unknown types -> ignored gracefully (no crash on SDK additions).
   */
  private _mapSDKMessage(message: SDKMessage): AgentEvent[] {
    const events: AgentEvent[] = [];

    switch (message.type) {
      case 'assistant': {
        const msg = message as SDKAssistantMessage;
        for (const block of msg.message.content) {
          switch (block.type) {
            case 'thinking':
              events.push({
                type: 'thinking',
                timestamp: new Date(),
                source: this.name,
                content: { text: block.thinking },
              });
              break;
            case 'text':
              events.push({
                type: 'text',
                timestamp: new Date(),
                source: this.name,
                content: { text: block.text },
              });
              break;
            case 'tool_use':
              events.push({
                type: 'tool_call',
                timestamp: new Date(),
                source: this.name,
                content: {
                  toolCallId: block.id,
                  tool: block.name,
                  arguments: block.input,
                },
              });
              break;
            case 'tool_result':
              events.push({
                type: 'tool_result',
                timestamp: new Date(),
                source: this.name,
                content: {
                  toolCallId: block.tool_use_id,
                  result: block.content,
                },
              });
              break;
          }
        }
        break;
      }

      case 'result': {
        const msg = message as SDKResultMessage;
        if (msg.is_error) {
          events.push({
            type: 'error',
            timestamp: new Date(),
            source: this.name,
            content: {
              message: msg.errors?.join('; ') ?? `SDK error: ${msg.subtype}`,
              subtype: msg.subtype,
              duration_ms: msg.duration_ms,
              num_turns: msg.num_turns,
              total_cost_usd: msg.total_cost_usd,
            },
          });
        } else {
          events.push({
            type: 'done',
            timestamp: new Date(),
            source: this.name,
            content: {
              text: msg.result ?? '',
              duration_ms: msg.duration_ms,
              num_turns: msg.num_turns,
              total_cost_usd: msg.total_cost_usd,
            },
          });
        }
        break;
      }

      case 'system': {
        // System messages are informational — we don't emit them as AgentEvents
        // but we could log them for debugging
        break;
      }

      case 'user': {
        // User message replays — skip
        break;
      }

      default: {
        // Unknown message type — ignore gracefully
        break;
      }
    }

    return events;
  }

  // ─── Internal helpers ─────────────────────────────────────────────

  /**
   * Build a prompt string from task context.
   *
   * The prompt is structured with XML-like delimiters:
   *  1. <memory_context> -- Injected memory items for cross-session continuity.
   *  2. <execution_history> -- Prior events, including tool calls/results and
   *     human steering messages. Enables restarts and handoffs to resume mid-task.
   *  3. The raw task prompt.
   *
   * The system prompt (SOUL.md + policy hints) is passed separately via sdkOptions.
   */
  private _buildPrompt(task: TaskContext): string {
    const parts: string[] = [];

    // Memory context (if any)
    if (task.memoryContext.length > 0) {
      parts.push('<memory_context>');
      parts.push(task.memoryContext.join('\n'));
      parts.push('</memory_context>');
      parts.push('');
    }

    // History (if any) — helps with restarts and steering
    if (task.history.length > 0) {
      parts.push('<execution_history>');
      for (const event of task.history) {
        if (isTextEvent(event)) {
          parts.push('  <assistant_response>');
          parts.push(event.content.text);
          parts.push('  </assistant_response>');
        } else if (isToolCallEvent(event)) {
          parts.push(`  <tool_call name="${event.content.tool}" id="${event.content.toolCallId}">`);
          parts.push(JSON.stringify(event.content.arguments, null, 2));
          parts.push('  </tool_call>');
        } else if (isToolResultEvent(event)) {
          parts.push(`  <tool_result id="${event.content.toolCallId}">`);
          parts.push(JSON.stringify(event.content.result, null, 2));
          parts.push('  </tool_result>');
        } else if (isSteeringEvent(event)) {
          parts.push(`  <human_steering source="${event.content.source}" author="${event.content.author}">`);
          parts.push(event.content.text);
          parts.push('  </human_steering>');
        }
      }
      parts.push('</execution_history>');
      parts.push('');
    }

    // The actual task
    parts.push(`Current Task: ${task.task}`);

    return parts.join('\n');
  }

  /**
   * Update internal state based on SDK result message.
   */
  private _handleResultMessage(msg: SDKResultMessage): void {
    this._totalCostUsd += msg.total_cost_usd;
    this._requestCount++;
    this._lastRequestAt = new Date();

    // Aggregate token usage from modelUsage if the SDK exposes it
    const raw = msg as unknown as Record<string, unknown>;
    if (raw.modelUsage && typeof raw.modelUsage === 'object') {
      for (const usage of Object.values(raw.modelUsage as Record<string, Record<string, number>>)) {
        this._totalInputTokens += usage.inputTokens ?? 0;
        this._totalOutputTokens += usage.outputTokens ?? 0;
      }
    }

    // If result was an error, check if it's auth/quota related
    if (msg.is_error && msg.subtype === 'error_max_turns') {
      // Not an auth/quota issue — just hit max turns
    }
  }

  /**
   * Heuristic to detect auth errors from error messages.
   * Pattern-matches against known SDK and HTTP error strings.
   * Used to update _lastAuthStatus so isAvailable() excludes this provider
   * and the orchestrator can trigger re-authentication.
   */
  private _isAuthError(message: string): boolean {
    const authPatterns = [
      'authentication',
      'auth_error',
      'unauthorized',
      'session expired',
      'session_expired',
      'token expired',
      'invalid_token',
      'not authenticated',
      'login required',
    ];
    const lower = message.toLowerCase();
    return authPatterns.some((p) => lower.includes(p));
  }

  /**
   * Heuristic to detect quota/rate-limit errors from error messages.
   */
  private _isQuotaError(message: string): boolean {
    const quotaPatterns = [
      'rate_limit',
      'rate limit',
      'quota',
      'too many requests',
      'capacity',
      'overloaded',
      '429',
    ];
    const lower = message.toLowerCase();
    return quotaPatterns.some((p) => lower.includes(p));
  }

  // ─── Public getters for observability ─────────────────────────────

  get totalCostUsd(): number {
    return this._totalCostUsd;
  }

  get activeJobCount(): number {
    return this._activeQueries.size;
  }

  get lastAuthStatus(): AuthStatus | null {
    return this._lastAuthStatus;
  }

  /** Expose circuit breaker for external inspection / testing */
  get circuitBreaker(): CircuitBreaker {
    return this._circuitBreaker;
  }

  getUsage(): ProviderUsage {
    return {
      totalCostUsd: this._totalCostUsd,
      totalInputTokens: this._totalInputTokens,
      totalOutputTokens: this._totalOutputTokens,
      requestCount: this._requestCount,
      lastRequestAt: this._lastRequestAt,
    };
  }

  /**
   * Force-set auth status (used by orchestrator on external auth events).
   */
  setAuthStatus(status: AuthStatus): void {
    this._lastAuthStatus = status;
  }

  /**
   * Reset cached status (used after auth recovery).
   */
  resetStatus(): void {
    this._lastAuthStatus = null;
    this._circuitBreaker.reset();
  }
}
