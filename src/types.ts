/**
 * Zora Core Types — v0.5
 *
 * All types defined in the spec §4.2. This file is the single source of truth
 * for shared interfaces across the codebase.
 */
import type { ActionGrant } from './security/action-grants.js';
import type { CapabilitySet } from './types/channel.js';

// ─── Provider Capabilities & Cost ────────────────────────────────────

/**
 * Provider capability tags used for task routing.
 * Users can extend with arbitrary strings.
 */
export type ProviderCapability =
  | 'reasoning'
  | 'coding'
  | 'creative'
  | 'structured-data'
  | 'large-context'
  | 'search'
  | 'fast'
  | (string & {}); // custom capabilities

/**
 * Cost classification for routing decisions.
 */
export type CostTier = 'free' | 'included' | 'metered' | 'premium';

/**
 * Routing modes controlling provider selection strategy.
 */
export type RoutingMode =
  | 'respect_ranking'
  | 'optimize_cost'
  | 'provider_only'
  | 'round_robin';

// ─── Auth & Quota ────────────────────────────────────────────────────

export interface AuthStatus {
  valid: boolean;
  expiresAt: Date | null;
  canAutoRefresh: boolean;
  requiresInteraction: boolean;
}

export interface QuotaStatus {
  isExhausted: boolean;
  remainingRequests: number | null;
  cooldownUntil: Date | null;
  healthScore: number; // 0-1
}

/** Extended usage snapshot for dashboard display */
export interface ProviderUsage {
  totalCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  requestCount: number;
  lastRequestAt: Date | null;
}

/** Combined provider status for the /api/quota endpoint */
export interface ProviderQuotaSnapshot {
  name: string;
  auth: AuthStatus;
  quota: QuotaStatus;
  usage: ProviderUsage;
  costTier: CostTier;
}

// ─── Agent Events ────────────────────────────────────────────────────

export type AgentEventType =
  | 'thinking'
  | 'tool_call'
  | 'tool_result'
  | 'text'
  | 'error'
  | 'done'
  | 'steering'
  // #289: failed provider attempt; session log only, never model history
  | 'attempt'
  // TYPE-11: Lifecycle markers for fine-grained streaming
  | 'task.start'
  | 'task.end'
  | 'turn.start'
  | 'turn.end'
  | 'text.delta'
  | 'tool.start'
  | 'tool.end';

/** TYPE-06: Typed event payload interfaces for each event type */
export interface TextEventContent {
  text: string;
  metadata?: Record<string, unknown>;
}

export interface ThinkingEventContent {
  text: string;
}

export interface ToolCallEventContent {
  toolCallId: string;
  tool: string;
  arguments: Record<string, unknown>;
}

export interface ToolResultEventContent {
  toolCallId: string;
  result: unknown;
  error?: string;
}

export interface ErrorEventContent {
  message: string;
  code?: number | string;
  isAuthError?: boolean;
  isQuotaError?: boolean;
  subtype?: string;
  details?: Record<string, unknown>;
}

export interface DoneEventContent {
  text: string;
  duration_ms?: number;
  num_turns?: number;
  total_cost_usd?: number;
  model?: string;
  aborted?: boolean;
  [key: string]: unknown;
}

export interface SteeringEventContent {
  text: string;
  source: string;
  author: string;
}

// TYPE-11: Lifecycle event content interfaces

export interface TaskStartContent {
  jobId: string;
  task: string;
}

export interface TaskEndContent {
  jobId: string;
  duration_ms: number;
  success: boolean;
}

export interface TurnStartContent {
  turn: number;
}

export interface TurnEndContent {
  turn: number;
  usage?: { input_tokens: number; output_tokens: number; cost_usd: number };
}

export interface TextDeltaContent {
  delta: string;
}

export interface ToolStartContent {
  toolCallId: string;
  tool: string;
}

export interface ToolEndContent {
  toolCallId: string;
  tool: string;
  duration_ms?: number;
  error?: string;
}

/** Discriminated union of all typed event payloads */
export type AgentEventContent =
  | TextEventContent
  | ThinkingEventContent
  | ToolCallEventContent
  | ToolResultEventContent
  | ErrorEventContent
  | DoneEventContent
  | SteeringEventContent
  | TaskStartContent
  | TaskEndContent
  | TurnStartContent
  | TurnEndContent
  | TextDeltaContent
  | ToolStartContent
  | ToolEndContent;

export interface AgentEvent {
  type: AgentEventType;
  timestamp: Date;
  /** LOG-04: Provider or component that emitted this event (e.g. 'claude', 'gemini', 'system') */
  source?: string;
  content: unknown;
}

/**
 * Type-safe event accessors. Use these helpers to narrow event content
 * after checking event.type via discriminated union pattern.
 */
export function isTextEvent(event: AgentEvent): event is AgentEvent & { content: TextEventContent } {
  return event.type === 'text';
}

export function isToolCallEvent(event: AgentEvent): event is AgentEvent & { content: ToolCallEventContent } {
  return event.type === 'tool_call';
}

export function isToolResultEvent(event: AgentEvent): event is AgentEvent & { content: ToolResultEventContent } {
  return event.type === 'tool_result';
}

export function isErrorEvent(event: AgentEvent): event is AgentEvent & { content: ErrorEventContent } {
  return event.type === 'error';
}

export function isDoneEvent(event: AgentEvent): event is AgentEvent & { content: DoneEventContent } {
  return event.type === 'done';
}

export function isSteeringEvent(event: AgentEvent): event is AgentEvent & { content: SteeringEventContent } {
  return event.type === 'steering';
}

export function isThinkingEvent(event: AgentEvent): event is AgentEvent & { content: ThinkingEventContent } {
  return event.type === 'thinking';
}

// TYPE-11: Lifecycle event type guards

export function isTaskStartEvent(event: AgentEvent): event is AgentEvent & { content: TaskStartContent } {
  return event.type === 'task.start';
}

export function isTaskEndEvent(event: AgentEvent): event is AgentEvent & { content: TaskEndContent } {
  return event.type === 'task.end';
}

export function isTurnStartEvent(event: AgentEvent): event is AgentEvent & { content: TurnStartContent } {
  return event.type === 'turn.start';
}

export function isTurnEndEvent(event: AgentEvent): event is AgentEvent & { content: TurnEndContent } {
  return event.type === 'turn.end';
}

export function isTextDeltaEvent(event: AgentEvent): event is AgentEvent & { content: TextDeltaContent } {
  return event.type === 'text.delta';
}

export function isToolStartEvent(event: AgentEvent): event is AgentEvent & { content: ToolStartContent } {
  return event.type === 'tool.start';
}

export function isToolEndEvent(event: AgentEvent): event is AgentEvent & { content: ToolEndContent } {
  return event.type === 'tool.end';
}

// ─── Task Context ────────────────────────────────────────────────────

/**
 * Complexity classification for routing decisions.
 * Spec §5.1: "When a new task arrives, the Router classifies it along two axes"
 */
export type TaskComplexity = 'simple' | 'moderate' | 'complex';

/**
 * Resource type classification for routing.
 */
export type TaskResourceType =
  | 'reasoning'
  | 'coding'
  | 'data'
  | 'creative'
  | 'search'
  | 'mixed';

// ─── Error Budget (ERR-09) ───────────────────────────────────────────

/**
 * ERR-09: Hard recovery budget — tracks retry and turn consumption.
 * The Orchestrator enforces these limits before every provider call.
 */
export interface ErrorBudget {
  /** Maximum retry attempts allowed for this task */
  maxBudget: number;
  /** Number of retry attempts consumed so far */
  budgetConsumed: number;
  /**
   * Hard turn limit for this task. Maps to `TaskContext.maxTurns` — when
   * `turnsConsumed >= maxTurns` (and maxTurns > 0), the Orchestrator emits
   * an `error_budget_exceeded` event and terminates execution. A value of 0
   * means no turn limit is enforced.
   */
  maxTurns: number;
  /** Number of turns consumed so far */
  turnsConsumed: number;
}

export interface TaskContext {
  jobId: string;
  task: string;
  requiredCapabilities: ProviderCapability[];
  complexity: TaskComplexity;
  resourceType: TaskResourceType;
  systemPrompt: string;
  memoryContext: string[];
  history: AgentEvent[];
  modelPreference?: string; // per-routine override (provider name)
  /** #261: per-call model id, honoured by claude-sdk only (advisor). */
  modelOverride?: string;
  maxCostTier?: CostTier;   // cost ceiling for routing (e.g. 'included' skips 'premium')
  maxTurns?: number;
  /** #202: tool allowlist for this job (from a `does = "notify"` routine). Persisted so a resumed job keeps it. */
  toolAllowlist?: string[];
  /** #233: per-job action grants (trusted, set by the submitter). Persisted so a resumed job keeps them. */
  grants?: ActionGrant[];
  /**
   * #325: where the task came from, set by the orchestrator (never by the
   * model). Decides whether memories saved by this task may be labelled
   * `user_instruction`; see src/memory/memory-provenance.ts. Absent = unknown,
   * which is treated as not the owner. Persisted so a resumed job keeps it.
   */
  origin?: { ownerInstructed: boolean; label: string };
  /**
   * #364: the channel CapabilitySet the task was submitted under (data only, set by
   * the orchestrator). canUseTool is a closure and is not persisted, so a retry or
   * restart recovery rebuilds the channel gate from this; without it a resumed
   * channel task would run with only PolicyEngine and the token.
   */
  channelCapability?: CapabilitySet;
  timeout?: number;
  /** ERR-09: Hard recovery budget — tracks retry and turn limits */
  errorBudget?: ErrorBudget;
  /** Custom tools injected into the execution (memory tools, permissions, etc.) */
  customTools?: Array<{
    name: string;
    description: string;
    input_schema: Record<string, unknown>;
    handler: (input: Record<string, unknown>) => Promise<unknown>;
  }>;
  /**
   * #279: external MCP connectors from `[mcp.servers]` (Gmail, Drive, …).
   * claude-sdk hands them to the SDK; ollama connects them through
   * ExternalMcpHub. Either way their tools are `mcp__<server>__<tool>` and pass
   * the same PreToolUse + canUseTool chain as every other tool. Ignored when
   * `disableTools` is set.
   */
  mcpServers?: Record<string, McpServerEntry>;
  /** SDK canUseTool callback — enforces policy on every tool call */
  canUseTool?: (
    toolName: string,
    input: Record<string, unknown>,
    options: { signal: AbortSignal },
  ) => Promise<{ behavior: 'allow' | 'deny'; message?: string; updatedInput?: Record<string, unknown> }>;
  /**
   * SEC-21: SDK hook matchers (PreToolUse / PostToolUse) built from the
   * ToolHookRunner. Per-task because the hooks are bound to this jobId.
   * See `src/hooks/sdk-hook-bridge.ts`.
   */
  sdkHooks?: import('./hooks/sdk-hook-bridge.js').ZoraSdkHooks;
  /**
   * #254: no tool surface at all — the provider-side equivalent of SEC-23's
   * `toolSurface: 'none'`. Set by the internal single-shot text paths (memory
   * extraction, compression) when they run on a non-SDK provider. Honoured by
   * ollama (sends no tools) and claude-sdk (toolSurface 'none', `tools: []`),
   * so a fallback to Claude keeps the empty surface.
   */
  disableTools?: boolean;
  /**
   * #338: images that come with the task (a photo or screenshot the person
   * sent). Untrusted data, like the message text. Providers that can see pass
   * them to the model; see src/utils/image-input.ts for how they are loaded.
   */
  images?: ImageInput[];
}

// ─── LLM Provider Interface ─────────────────────────────────────────

/**
 * TYPE-07: Known provider types for exhaustiveness checking in factory/switch code.
 * Adding a new provider? Add its config type string here so the compiler
 * flags every switch that needs updating.
 */
export type KnownProviderType = 'claude-sdk' | 'gemini-cli' | 'ollama' | 'openai' | 'echo';

/**
 * The core provider contract. All providers (Claude, Gemini, OpenAI, Ollama, custom)
 * implement this interface. See spec §4.2.
 */
export interface LLMProvider {
  readonly name: string;
  readonly rank: number;
  readonly capabilities: ProviderCapability[];
  readonly costTier: CostTier;

  isAvailable(): Promise<boolean>;
  checkAuth(): Promise<AuthStatus>;
  getQuotaStatus(): Promise<QuotaStatus>;
  getUsage(): ProviderUsage;
  execute(task: TaskContext): AsyncGenerator<AgentEvent>;
  abort(jobId: string): Promise<void>;
  /**
   * #338: whether this provider can show images to its model. The router
   * prefers a provider that can when a task carries images. Absent = no.
   */
  canSeeImages?(): Promise<boolean>;
}

// ─── Images (#338) ──────────────────────────────────────────────────

/** The image formats both Claude and Ollama's vision models accept. */
export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface ImageInput {
  /** Decided from the file's magic bytes, never from what the sender claimed. */
  mediaType: ImageMediaType;
  /** Base64, no data: prefix. */
  data: string;
  /** Display name (e.g. the uploaded filename). Sender-controlled text. */
  name?: string;
}

// ─── Handoff Bundle ──────────────────────────────────────────────────

export interface HandoffBundle {
  jobId: string;
  fromProvider: string;
  toProvider: string;
  createdAt: Date;
  task: string;
  context: {
    summary: string;
    progress: string[];
    artifacts: string[];
  };
  toolHistory: Array<{
    toolCallId: string;
    tool: string;
    arguments: Record<string, unknown>;
    result?: {
      status: 'ok' | 'error';
      output?: string;
      error?: string;
    };
  }>;
}

// ─── Audit Event ─────────────────────────────────────────────────────

export type AuditEventType =
  | 'tool_invocation'
  | 'tool_result'
  | 'policy_violation'
  | 'handoff'
  | 'auth_error'
  | 'notification';

export interface AuditEvent {
  eventId: string;
  jobId: string;
  eventType: AuditEventType;
  timestamp: Date;
  payload: Record<string, unknown>;
}

// ─── Configuration Types ─────────────────────────────────────────────

/** TYPE-04: Base config shared by all providers */
export interface BaseProviderConfig {
  name: string;
  rank: number;
  capabilities: ProviderCapability[];
  cost_tier: CostTier;
  enabled: boolean;
  model?: string;
  max_turns?: number;
  max_concurrent_jobs?: number;
}

/** TYPE-04: Claude SDK provider config */
export interface ClaudeProviderConfig extends BaseProviderConfig {
  type: 'claude-sdk';
  /** Cosmetic only (#255): never read. Claude auth is whatever the SDK finds (`claude login` or ANTHROPIC_API_KEY). */
  auth_method?: 'mac_session' | 'api_key';
  api_key_env?: string;
}

/** TYPE-04: Gemini CLI provider config */
export interface GeminiProviderConfig extends BaseProviderConfig {
  type: 'gemini-cli';
  auth_method?: 'workspace_sso' | 'api_key';
  cli_path?: string;
  api_key_env?: string;
}

/** TYPE-04: Ollama local provider config */
export interface OllamaProviderConfig extends BaseProviderConfig {
  type: 'ollama';
  endpoint?: string;
}

/**
 * Flat ProviderConfig retaining all fields for backward compatibility.
 * Consumers can narrow via `config.type` discriminant when available.
 */
export interface ProviderConfig {
  name: string;
  type: string;
  rank: number;
  capabilities: ProviderCapability[];
  cost_tier: CostTier;
  enabled: boolean;
  auth_method?: string;
  model?: string;
  /**
   * SDK-04: reasoning effort. The main intelligence/latency/cost dial on the
   * current model family, and previously unexposed — nothing in Zora set it, so
   * every task ran at the default ('high') whether it was a heartbeat or a
   * refactor.
   *
   * Reaches the API as `output_config.effort`; the Agent SDK takes it as a
   * top-level `effort` option and does that mapping itself.
   *
   * 'xhigh' requires Opus 4.7+ / Sonnet 5; 'max' requires Opus 4.6+ / Sonnet 4.6+.
   */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  max_turns?: number;
  max_concurrent_jobs?: number;
  cli_path?: string;
  api_key_env?: string;
  endpoint?: string;
  /**
   * #338 (ollama): model to use for a task that carries images when `model`
   * itself can't see them. Unset = the router prefers another provider that
   * can see (e.g. Claude) for those tasks.
   */
  vision_model?: string;
}

/** TYPE-04: Typed provider config discriminated union */
export type TypedProviderConfig = ClaudeProviderConfig | GeminiProviderConfig | OllamaProviderConfig;

export interface AgentConfig {
  name: string;
  workspace: string;
  max_parallel_jobs: number;
  default_timeout: string;
  heartbeat_interval: string;
  /** Provider name to use for heartbeat and background routine tasks. Defaults to rank-1. */
  heartbeat_provider?: string;
  log_level: 'debug' | 'info' | 'warn' | 'error';
  identity: {
    soul_file: string;
  };
  resources: {
    cpu_throttle_percent: number;
    memory_limit_mb: number;
    throttle_check_interval: string;
  };
}

export interface RoutingConfig {
  mode: RoutingMode;
  provider_only_name?: string;
}

export interface FailoverConfig {
  enabled: boolean;
  auto_handoff: boolean;
  max_handoff_context_tokens: number;
  retry_after_cooldown: boolean;
  max_retries: number;
  checkpoint_on_auth_failure: boolean;
  notify_on_failover: boolean;
}

export interface CompressionConfig {
  /** Enable rolling context compression (default: true) */
  enabled: boolean;
  /** Token budget for recent raw messages (default: 30000) */
  working_tier_max_tokens: number;
  /** Token budget for compressed session observations (default: 10000) */
  session_tier_max_tokens: number;
  /** Token budget for cross-session context (default: 5000) */
  cross_session_tier_max_tokens: number;
  /** Number of messages per compression batch (default: 20) */
  chunk_size: number;
  /** Provider name for compression (default: cheapest available) */
  model?: string;
  /** Pre-compute observations before threshold (default: true) */
  async_buffer: boolean;
  /** Force sync compression at this token count (default: 2x working tier) */
  block_after_tokens?: number;
}

export interface MemoryConfig {
  long_term_file: string;
  daily_notes_dir: string;
  items_dir: string;
  categories_dir: string;
  context_days: number;
  max_context_items: number;
  max_category_summaries: number;
  auto_extract_interval: number;
  /** Enable automatic memory extraction after job completion (default: true) */
  auto_extract: boolean;
  /** Rolling context compression configuration */
  compression: CompressionConfig;
}

export interface SecurityConfig {
  policy_file: string;
  audit_log: string;
  audit_hash_chain: boolean;
  audit_single_writer: boolean;
  integrity_check: boolean;
  integrity_interval: string;
  integrity_includes_tool_registry: boolean;
  leak_detection: boolean;
  sanitize_untrusted_content: boolean;
  jit_secret_decryption: boolean;
}

export interface SteeringConfig {
  enabled: boolean;
  poll_interval: string;
  dashboard_port: number;
  /** Bearer token for the dashboard API (supports `env:VAR`). Wired in the daemon (#174). The operator env var ZORA_DASHBOARD_TOKEN, when set, wins over this value. */
  dashboard_token?: string;
  notify_on_flag: boolean;
  flag_timeout: string;
  auto_approve_low_risk: boolean;
  always_flag_irreversible: boolean;
  telegram?: {
    enabled: boolean;
    bot_token?: string;
    allowed_users: string[];
    rate_limit_per_min?: number;
    mode?: 'polling' | 'webhook';
    /**
     * INVARIANT-10: the secret token passed to Telegram's `setWebhook` and
     * echoed back in `X-Telegram-Bot-Api-Secret-Token` on every delivery.
     * 1-256 characters of A-Z, a-z, 0-9, `_` or `-`.
     *
     * Required when `mode = "webhook"`. Without it there is no way to tell a
     * genuine delivery from anyone who found the URL, so the webhook server
     * refuses to start rather than expose an unauthenticated route.
     * Falls back to the `TELEGRAM_WEBHOOK_SECRET_TOKEN` env var.
     */
    webhook_secret?: string;
    /** Port for the inbound webhook listener. Defaults to 8080. */
    webhook_port?: number;
  };
}

export interface NotificationsConfig {
  enabled: boolean;
  on_task_complete: boolean;
  on_error: boolean;
  on_failover: boolean;
  on_auth_expiry: boolean;
  on_all_providers_down: boolean;
}

/**
 * Complete Zora configuration matching config.toml structure.
 */
/** ORCH-12: Hook event names for lifecycle hooks */
export type HookEventName = 'onTaskStart' | 'beforeToolExecute' | 'afterToolExecute' | 'onTaskEnd';

/** ORCH-12: Configuration for a hook defined in config.toml [[hooks]] section */
export interface HookConfigEntry {
  event: HookEventName;
  match?: string;
  script?: string;
}

export interface ProjectConfig {
  /** Short display name shown in the dashboard header (max 40 chars) */
  name?: string;
  /** Optional subtitle shown below the project name */
  description?: string;
  /** Hex color for primary LCARS chrome, e.g. "#ff6b6b" */
  color?: string;
  /** Optional emoji shown in browser tab + header, e.g. "🏦" */
  icon?: string;
}

/** #394: `[drift]` in config.toml. */
export interface DriftConfig {
  /** Who judges goal drift by meaning. 'off' keeps keyword-only drift (and an advisory default mode). */
  judge: 'auto' | 'ollama' | 'typesafe' | 'off';
  /** Ollama model for the judge; default is the main Ollama provider's model. */
  judge_model?: string;
}

export interface ZoraConfig {
  agent: AgentConfig;
  providers: ProviderConfig[];
  routing: RoutingConfig;
  failover: FailoverConfig;
  memory: MemoryConfig;
  security: SecurityConfig;
  steering: SteeringConfig;
  notifications: NotificationsConfig;
  mcp?: McpConfig;
  /** SEC-27/#265: human-in-the-loop gate; see ApprovalTomlConfig. */
  approval?: ApprovalTomlConfig;
  /** #261: consult_advisor tool config. */
  advisor?: AdvisorConfig;
  /** #357: the check before "done" and the IMPOSSIBLE list; see DoneCheckConfig. */
  done_check?: DoneCheckConfig;
  /** ORCH-12: Lifecycle hook definitions from [[hooks]] config sections */
  hooks?: HookConfigEntry[];
  /** Per-project identity config — name, color, icon for multi-instance differentiation */
  project?: ProjectConfig;
  /** #297: the install_skill tool's vetting settings. */
  skills?: SkillsConfig;
  /** #298: Zora's own browser; see BrowserConfig. */
  browser?: BrowserConfig;
  /** #394: who judges goal drift by meaning; see DriftConfig. */
  drift?: DriftConfig;
}

/**
 * #297: `[skills]` in config.toml. Every field is optional; with none set,
 * install_skill vets with the built-in scanner, skill-scanner if it is on
 * PATH, a judge on the primary provider and escalation to the first enabled
 * claude-sdk provider that is not the primary.
 */
export interface SkillsConfig {
  /** false: install_skill only vets (as if dry_run). Default true. */
  auto_install?: boolean;
  /** Cisco skill-scanner: 'auto' (use if installed), 'required' (hold without it), 'off'. */
  external_scanner?: 'auto' | 'required' | 'off';
  /** Provider name for the first-pass judge. Default: the primary. */
  judge_provider?: string;
  /** Provider name for borderline escalation. "none" disables escalation. */
  escalation_provider?: string;
  /**
   * #357: retire a skill Zora installed or wrote herself after this many days
   * unused (moved to ~/.zora/skills/retired/, not deleted). Default 60; 0 = never.
   * Skills the owner put in place by hand are never retired.
   */
  retire_after_days?: number;
}

/**
 * #357: `[done_check]` in config.toml. On unless `enabled = false`. Before a
 * task is reported done, the main model checks the answer against the ask;
 * a FAIL is confirmed by the advisor (within its caps), revised once, and if
 * it still fails the task goes on the IMPOSSIBLE list.
 */
export interface DoneCheckConfig {
  enabled?: boolean;
  /** One revision turn after a confirmed FAIL. Default true. */
  revise?: boolean;
  /** Rerun the IMPOSSIBLE list when the main model changes. Default true. */
  rerun_impossible?: boolean;
}

// ─── Browser Configuration ──────────────────────────────────────────

/**
 * #298: the `[browser]` block in config.toml. Validated, with defaults, by
 * `resolveBrowserConfig()` in src/tools/browser/browser-session.ts.
 */
export interface BrowserConfig {
  /** Offer the browser_* tools. Default true; the browser starts only when one is called. */
  enabled?: boolean;
  /** Run without a window. Default true. */
  headless?: boolean;
  /** Playwright channel: "chrome" (default) uses installed Google Chrome; "" uses Playwright's Chromium. */
  channel?: string;
  /** Path to a Chromium-family binary; wins over channel. Env: ZORA_BROWSER_EXECUTABLE. */
  executable_path?: string;
  /** Zora's own profile (cookies, sign-ins). Default ~/.zora/browser/profile. */
  profile_dir?: string;
  /** Domains the browser never visits (suffix match: "example.com" covers "www.example.com"). */
  blocked_domains?: string[];
  /** Local / private-network hosts the browser may open, e.g. a NAS. Default none. */
  allow_private_hosts?: string[];
  /** Close the browser after this many idle minutes. Default 10. */
  idle_close_minutes?: number;
}

// ─── Approval Configuration ─────────────────────────────────────────

/**
 * The `[approval]` block as written in config.toml. Parsed by
 * `approvalConfigFrom()` in src/core/approval-queue.ts, which validates every
 * field and falls back to defaults; this type only names what may be set.
 */
export interface ApprovalTomlConfig {
  /** #265: defaults to true. Only `false` turns the gate off. */
  enabled?: boolean;
  /** Seconds to wait for an answer before denying. Default 300. */
  timeout_s?: number;
  /**
   * #265: who may answer, as `"<adapter>:<id>"` (e.g. `"slack:U0123"`,
   * `"signal:+14155551234"`). Unset means every `trusted_admin` in
   * channel-policy.toml, on every human channel adapter.
   */
  approvers?: string[];
}

// ─── MCP Configuration ──────────────────────────────────────────────

export interface McpServerEntry {
  type?: 'stdio' | 'sse' | 'http';
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  /**
   * #265: whose voice this server's sends are in. `"zora"` means its own bot
   * identity (Zora's Slack app, its Telegram bot): sends through it are Zora
   * conversing and do not ask. Anything else, including unset, is treated as
   * acting as the user, so a send asks first.
   */
  acts_as?: 'zora' | 'user';
}

export interface McpConfig {
  servers: Record<string, McpServerEntry>;
}

// ─── Routine Types ───────────────────────────────────────────────────

export interface RoutineTask {
  prompt: string;
}

export interface RoutineConfig {
  name: string;
  /**
   * Cron expression for scheduled routines (e.g. "0 * * * *").
   * Required when trigger is absent or 'cron'. Optional when trigger = 'file_change'.
   */
  schedule?: string;
  model_preference?: string;  // provider name (e.g. 'claude-haiku', 'gemini', 'ollama')
  max_cost_tier?: CostTier;   // cost ceiling: 'free' | 'included' | 'metered' | 'premium'
  timeout?: string;
  enabled?: boolean;
  /**
   * Trigger type. Defaults to 'cron' when absent (backward-compatible).
   * 'file_change' enables the EventTriggerManager path; requires watch_path.
   */
  trigger?: 'cron' | 'file_change';
  /**
   * Glob-capable filesystem path to watch. Required when trigger = 'file_change'.
   * Supports glob patterns (e.g. "~/Projects/my-app/src", "~/Dev/&#42;&#42;/dist").
   */
  watch_path?: string;
  /**
   * Debounce window for file-change events. Accepts a duration string (e.g. "5m", "30s",
   * "500ms") or a plain number of milliseconds (e.g. 5000).
   * Defaults to 0 (no debounce) when absent. Applies only to file_change triggers.
   */
  debounce?: string | number;
  /**
   * Done-when (#202). Evaluated on the routine's OWN successful run results,
   * never on a goal-completion signal (none exists). When it holds the routine
   * is unloaded. In-memory: a daemon restart or file reload re-registers it.
   * At least one field is required; an invalid `until` rejects the routine
   * (silently ignoring it would make a "stop when done" routine run forever).
   */
  until?: RoutineUntil;
  /**
   * What the routine may do (#202). "act" (default) = unchanged. "notify" = read
   * and message tools only, enforced by the per-job capability token's
   * allowedTools, not a prompt hint. Invalid values reject the routine.
   */
  does?: RoutineDoes;
  /**
   * #377: a report routine may read the owner's Gmail (read-only tools, and
   * no local file reads in the same run; see GMAIL_ROUTINE_TOOLS). Set only
   * when the owner asked for a job about their mail. Ignored unless
   * does = "notify".
   */
  reads_gmail?: boolean;
  /** Gmail triage: also add/remove labels on messages (file, star, mark read, archive). Implies reads_gmail. Adds relabel, draft, label and filter management, and attachment reads on the google connector (GMAIL_LABEL_ROUTINE_TOOLS); never send_gmail_message. Addressed drafts and forwarding filters still ask at the scorer (#380). */
  labels_gmail?: boolean;
  /**
   * Pre-approved scope for this routine's runs (#233). Written by the person who
   * authors the routine file, so nothing prompts at run time inside it. Only
   * `git_push` with explicit `branches` and `remotes` is accepted today (other
   * actions have no constraint matching yet, so a grant would be a blanket); an
   * invalid entry rejects the routine. Narrow-only: skips the approval prompt, never
   * policy.toml checks.
   */
  grants?: RoutineGrant[];
  /**
   * #353: IANA time zone for `schedule` (e.g. "America/Los_Angeles"). Absent =
   * the daemon's local time, as before. An unknown zone rejects the routine
   * rather than silently firing at the wrong hour.
   */
  timezone?: string;
  /**
   * #353: where each run's result is posted, as Zora speaking as herself (no
   * send approval: the destination is fixed in the routine, not chosen by the
   * run). A run that fails posts a short failure note there instead of
   * failing silently.
   */
  post_to?: RoutinePostTo;
  /**
   * #353: "zora" marks a routine Zora wrote with `schedule_routine`. Her tools
   * may only replace or remove routines carrying this mark, so a routine the
   * owner wrote by hand (possibly with grants) is never rewritten from chat.
   */
  created_by?: 'zora';
  /**
   * #357: kill date. "YYYY-MM-DD" (end of that day, UTC) or a full ISO time.
   * After it the routine stops; one Zora made is also moved to
   * routines/expired/. Zora's routines always carry one (create_routine sets
   * it, default 90 days, renewed by creating the routine again); one written
   * before #357 without it expires 90 days after its file was last written.
   * An unparseable value rejects the routine.
   */
  expires?: string;
}

/** #353: a fixed delivery target for a routine's results. */
export interface RoutinePostTo {
  /** Channel adapter name, e.g. "slack". */
  adapter: string;
  /** Platform channel id (e.g. Slack "C0…"), or "direct" for a DM to `user`. */
  channel: string;
  /** Platform user id; required when channel = "direct". */
  user?: string;
}

export interface RoutineGrant {
  action: 'git_push' | 'send_message';
  /** git_push: branch globs (`*` wildcard) a push may target. */
  branches?: string[];
  /** git_push: remote names a push may target (URLs never match). */
  remotes?: string[];
  /** send_message (#309): exact channel/chat/recipient ids a send may target. */
  destinations?: string[];
}

export type RoutineDoes = 'act' | 'notify';

export interface RoutineUntil {
  /** Stop once a run's result text contains this (case-sensitive, 1–200 chars). */
  contains?: string;
  /** Stop after this many successful runs (positive integer). */
  max_runs?: number;
}

export interface RoutineDefinition {
  routine: RoutineConfig;
  task: RoutineTask;
}

// ─── Policy Types ────────────────────────────────────────────────────

export interface FilesystemPolicy {
  allowed_paths: string[];
  denied_paths: string[];
  resolve_symlinks: boolean;
  follow_symlinks: boolean;
}

export interface ShellPolicy {
  mode: 'allowlist' | 'denylist' | 'deny_all';
  allowed_commands: string[];
  denied_commands: string[];
  split_chained_commands: boolean;
  max_execution_time: string;
  /**
   * #325: OS sandbox for shell commands (Seatbelt on macOS, bubblewrap on
   * Linux, the SDK sandbox on the Claude path). "auto" (default) uses it when
   * available; "required" refuses commands it cannot sandbox; "off" disables it.
   */
  sandbox?: 'auto' | 'required' | 'off';
}

export interface ActionsPolicy {
  reversible: string[];
  irreversible: string[];
  always_flag: string[];
  // New: numeric scoring config (optional — uses defaults if not set)
  scores?: Record<string, number>;
  thresholds?: {
    warn: number;
    flag: number;
    auto_deny: number;
  };
  /**
   * #200: action kinds Zora never performs, even with approval — Richard does
   * them himself. Defaults to `["credential_change", "money_movement"]`. See
   * docs/adr/ADR-009-human-only-actions.md.
   */
  human_only?: string[];
}

export interface NetworkPolicy {
  allowed_domains: string[];
  denied_domains: string[];
  max_request_size: string;
}

// ─── Budget Policy (LLM06/LLM10 Mitigation) ─────────────────────────

export interface BudgetPolicy {
  /** Maximum total tool invocations per session. 0 = unlimited. */
  max_actions_per_session: number;
  /** Per-action-type caps. Keys match action categories from _classifyAction(). */
  max_actions_per_type: Record<string, number>;
  /** Maximum token spend per session. 0 = unlimited. */
  token_budget: number;
  /** What happens when budget is exceeded: 'block' halts, 'flag' asks for approval. */
  on_exceed: 'block' | 'flag';
}

// ─── Dry Run Policy (ASI02 Mitigation) ───────────────────────────────

export interface DryRunPolicy {
  /** Enable dry-run mode globally. */
  enabled: boolean;
  /** Tools to apply dry-run to. Empty = all write operations. */
  tools: string[];
  /** Log the would-be action to the audit log. */
  audit_dry_runs: boolean;
}

export interface ZoraPolicy {
  filesystem: FilesystemPolicy;
  shell: ShellPolicy;
  actions: ActionsPolicy;
  network: NetworkPolicy;
  budget?: BudgetPolicy;
  dry_run?: DryRunPolicy;
  drift_blocking_mode?: 'advisory' | 'strict' | 'paranoid';
}

// ─── Worker Capability Token ─────────────────────────────────────────

export interface WorkerCapabilityToken {
  jobId: string;
  allowedPaths: string[];
  deniedPaths: string[];
  allowedCommands: string[];
  allowedTools: string[];
  /** #233: approval-skipping grants for named actions; narrow-only, see action-grants.ts. */
  grants?: ActionGrant[];
  maxExecutionTime: number;
  createdAt: Date;
  expiresAt: Date;
}

/**
 * #261: `[advisor]` block. On unless `enabled = false`. Ollama (or any rank-1
 * provider) stays in charge; the advisor is a tool-less frontier consult.
 */
export interface AdvisorConfig {
  enabled?: boolean;
  /** Defaults to DEFAULT_ADVISOR_MODEL. */
  model?: string;
  /** Default 3. */
  max_calls_per_task?: number;
  /** Default 20. */
  max_calls_per_day?: number;
}
