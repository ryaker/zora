/**
 * Tool-name normalisation — SEC-24.
 *
 * ## The bug class
 *
 * Zora grew two vocabularies for the same thing. Its own tools, its hook
 * filters, its policy action keys and its config files were all written in
 * snake_case lowercase — `bash`, `read_file`, `write_file`. The Claude Agent
 * SDK spells its built-ins in PascalCase — `Bash`, `Read`, `Write`, `Edit` —
 * and MCP tools arrive fully qualified, `mcp__zora-tools__memory_save`.
 *
 * For as long as the hook chain ran over Zora's *own* observed event stream,
 * the two never met. Since SEC-21 the chain runs from the SDK's `PreToolUse`
 * hook, so every comparison site suddenly receives the SDK's spelling — and
 * every site that compared with `===`, `Array.includes()` or `Set.has()`
 * silently stopped matching. Nothing threw. Nothing logged. The controls just
 * became inert:
 *
 *   - SEC-23: `ShellSafetyHook`'s `tools: ['bash', …]` filter never matched
 *     `Bash`, so the hook that refuses `rm -rf /` was skipped on every call.
 *   - SEC-24: `RateLimitHook`'s `{ tool: 'bash', maxCalls: 60 }` never matched
 *     `Bash`, so the shell rate limit was never applied.
 *   - SEC-24: `IrreversibilityScorerHook`'s `toolToAction()` mapped `bash`, not
 *     `Bash`, so every SDK call fell through to the unknown-tool default of 50
 *     instead of its real action score — and the ApprovalQueue gate for
 *     destructive operations was computed against the wrong category.
 *   - SEC-24: `PolicyEngine._checkDryRun()` compared the SDK's name against the
 *     lowercase `dry_run.tools` list from policy.toml, so a configured dry run
 *     intercepted nothing.
 *   - SEC-24: `validateOutput()` in prompt-defense compared against `'bash'`,
 *     `'write_file'` and `'read_file'` — none of which an SDK call is ever
 *     called.
 *
 * A missing check is loud; a check that runs and never matches is silent. That
 * is what makes this a *class* rather than a handful of typos, and why the fix
 * is one shared normaliser rather than five careful comparisons.
 *
 * ## The contract
 *
 * `normalizeToolName()` is the only way to reduce a tool name to a comparable
 * form, and `toolFilterMatches()` is the only way to test one against a list.
 * Every gate in `src/` routes through them.
 * `tests/security/tool-name-normalization.test.ts` scans `src/` for tool-name
 * comparisons and hand-rolled normalisation idioms and fails on any it does not
 * recognise — the failure is triggered by the *existence* of an unregistered
 * comparison, so a new site cannot pass by being carefully written.
 *
 * Normalisation is deliberately lossy in exactly two ways, and no others:
 *
 *   1. Case is dropped. `Bash`, `bash` and `BASH` are one tool.
 *   2. An MCP qualification prefix is dropped. `mcp__zora-tools__memory_save`
 *      compares equal to `memory_save`, because that is the name a filter or a
 *      policy file would sensibly be written against.
 *
 * It does **not** try to unify aliases — `bash` and `run_command` stay distinct
 * names, and the sites that treat them as synonyms say so with an explicit
 * alias list (see `SHELL_TOOL_ALIASES`). Guessing at synonyms is how a rename
 * would quietly widen a gate.
 */

import { qualifyZoraToolName, ZORA_MCP_SERVER_NAME } from '../tools/zora-mcp-server.js';

/**
 * Reduce a tool name to its comparable form: MCP prefix stripped, lowercased.
 *
 * This is the single normalisation in the codebase. Do not inline
 * `.toLowerCase()` or `.split('__').pop()` at a comparison site — that is the
 * exact shape the guard test fails on, because three near-identical
 * normalisations is how the SEC-23/SEC-24 mismatch survived a release.
 */
export function normalizeToolName(tool: string): string {
  const trimmed = tool.trim();
  const base = trimmed.includes('__') ? (trimmed.split('__').pop() ?? trimmed) : trimmed;
  return base.toLowerCase();
}

/** Are these two names the same tool? */
export function toolNameEquals(a: string, b: string): boolean {
  return normalizeToolName(a) === normalizeToolName(b);
}

/**
 * Does `tool` match any entry in `filter`?
 *
 * A filter entry matches either the tool's full name or its MCP base name, both
 * case-insensitively. Keeping the full-name comparison matters: a filter
 * written as `mcp__zora-tools__memory_save` should pin that one server's tool
 * and not every `memory_save` from every server, so the entry is compared
 * as-written first and only then by base name.
 */
export function toolFilterMatches(filter: Iterable<string>, tool: string): boolean {
  const full = tool.trim().toLowerCase();
  const base = normalizeToolName(tool);
  for (const entry of filter) {
    const candidate = entry.trim().toLowerCase();
    if (candidate === full || candidate === base) return true;
    // #279: `mcp__<server>__*` names every tool on one connector, so a channel
    // capability set can grant "the google connector" without listing its ~40
    // tools (and silently blocking each one the next release adds). Only a
    // server-scoped wildcard exists: there is no bare `*` or `mcp__*`, and the
    // server segment must be non-empty, so an entry can never widen to tools
    // from a server it does not name.
    const server = serverWildcard(candidate);
    if (server !== null && full.startsWith(`mcp__${server}__`) && full.length > `mcp__${server}__`.length) {
      return true;
    }
  }
  return false;
}

/** `mcp__google__*` → `google`; anything else → null. */
function serverWildcard(entry: string): string | null {
  const m = /^mcp__([a-z0-9-]+(?:_[a-z0-9-]+)*)__\*$/.exec(entry);
  return m ? m[1]! : null;
}

/**
 * The Claude Agent SDK's built-in tool names, as the SDK spells them.
 *
 * Exported so tests can assert against real SDK spellings rather than the
 * lowercase ones Zora happens to use internally. A test that only exercises
 * `'bash'` is precisely what let SEC-23 and SEC-24 ship.
 */
export const SDK_TOOL_NAMES = [
  'Bash',
  'BashOutput',
  'KillShell',
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Task',
  'TodoWrite',
] as const;

/**
 * Every spelling of "run a shell command" that reaches a gate: the SDK's,
 * Zora's own, and the aliases older hook filters were written against.
 */
export const SHELL_TOOL_ALIASES = [
  'bash',
  'shell',
  'run_command',
  'execute_bash',
  'execute_command',
  'bashoutput',
  'killshell',
] as const;

/** Every spelling of "read a file or search the filesystem". */
export const READ_TOOL_ALIASES = [
  'read',
  'read_file',
  'cat',
  'grep',
  'glob',
] as const;

/** Every spelling of "create or modify a file". */
export const WRITE_TOOL_ALIASES = [
  'write',
  'write_file',
  'create_file',
  'edit',
  'edit_file',
  'multiedit',
  'notebookedit',
  'str_replace_editor',
] as const;

/**
 * Tools that can change something outside the agent's own head.
 *
 * SEC-24: this list is the one the channel `destructiveOpsAllowed` gate uses.
 * It previously lived inline in `orchestrator.ts` as
 * `new Set(['Bash', 'bash', 'Write', 'write_file', 'Edit', 'edit_file'])` — a
 * set that spelled each name twice to paper over the missing normaliser, and
 * still missed `MultiEdit` and `NotebookEdit` entirely, so an untrusted channel
 * with `destructiveOpsAllowed: false` could edit files through them.
 */
export const DESTRUCTIVE_TOOL_NAMES = [
  ...SHELL_TOOL_ALIASES,
  ...WRITE_TOOL_ALIASES,
  'delete_file',
  'rm',
  'mv',
] as const;

/**
 * #277: tools that only read, for strict goal-drift mode. A drifting read is
 * logged, not denied: it changes nothing, and sending what it found is gated
 * separately. Pinned to the built-in name or Zora's own MCP server — the same
 * base name served by any other MCP server is not trusted to be read-only.
 */
export const DRIFT_SAFE_READ_TOOLS = [
  ...READ_TOOL_ALIASES,
  'memory_search',
  'recall_context',
  'graph_recall',
  // #298: the agent's own permission view; it was denied as drift in Rich's
  // live test, which left Zora unable even to explain what it could do.
  'check_permissions',
  // #298: Zora's browser, reading the page it is on. browser_open is not here:
  // its URL is model-composed and can carry data out, so strict drift judges
  // it separately (isDriftExemptBrowserOpen in tools/browser/classify.ts).
  'browser_read',
  'browser_scroll',
  'browser_back',
  'browser_screenshot',
  'browser_close',
  // #329: not a read, but it changes nothing either: it lays out the reply
  // Zora is already sending to the person she is answering. Checked against
  // the card catalog; it can't send, write or reach anyone new.
  'show_card',
  // #353: GET-only GitHub reads with the owner's login (github-tool.ts). Not
  // a send: the path is checked against fixed read endpoints on one host.
  'github_api',
] as const;

export function isDriftSafeRead(tool: string, _input?: Record<string, unknown>): boolean {
  if (toolFilterMatches(DRIFT_SAFE_READ_TOOLS, tool)) {
    const pinned = !tool.includes('__') || toolFilterMatches([qualifyZoraToolName(normalizeToolName(tool))], tool);
    return pinned;
  }
  return isConnectorRead(tool);
}

/**
 * #277 follow-up: Zora's own memory write, for strict goal-drift mode. A chat
 * job's goal is its first message, so once Richard moved on to another topic
 * every `memory_save` was a hard deny and Zora could not note what he said.
 * A save is not a read, but it only touches Zora's own store, and that store
 * has gates of its own that do not depend on the goal: the validation pipeline
 * (duplicates, contradictions, at most 10 saves a session) and #325's
 * provenance cap (a task that is not Richard's cannot label a memory as his
 * instruction, so a drifted save never outranks what he said).
 * `memory_forget` is deliberately not here: deleting stays a drift deny.
 * Pinned to Zora's own server, as with the reads above.
 */
export const DRIFT_SAFE_MEMORY_WRITE_TOOLS = ['memory_save'] as const;

export function isDriftSafeMemoryWrite(tool: string): boolean {
  if (!toolFilterMatches(DRIFT_SAFE_MEMORY_WRITE_TOOLS, tool)) return false;
  return !tool.includes('__') || toolFilterMatches([qualifyZoraToolName(normalizeToolName(tool))], tool);
}

/**
 * #353: Zora's own routine tools, for strict goal-drift mode. A chat job's
 * mandate is a keyword set from the first message, and create_routine's
 * input is a whole job prompt, so overlap is always low: live, "set up the
 * weekday repo update" was refused five times as drift ("31% overlap, 3
 * suspicious terms") and Zora fell silent. As with memory_save, these tools
 * have gates of their own that do not depend on the goal: they are built only
 * for the owner's tasks; a routine they make is report-only (does = "notify",
 * enforced again at load), carries no grants, posts only back to the
 * conversation it was made in, and can't replace or stop a routine the owner
 * wrote; at most 20, a few runs an hour. Pinned to Zora's own server.
 */
export const DRIFT_SAFE_OWN_ROUTINE_TOOLS = ['create_routine', 'list_routines', 'stop_routine'] as const;

export function isDriftSafeOwnRoutineCall(tool: string): boolean {
  if (!toolFilterMatches(DRIFT_SAFE_OWN_ROUTINE_TOOLS, tool)) return false;
  return !tool.includes('__') || toolFilterMatches([qualifyZoraToolName(normalizeToolName(tool))], tool);
}

/**
 * Leading verbs of a connector tool that only reads (`search_gmail_messages`,
 * `get_events`, `list_files`). Narrower than the scorer's read verbs on
 * purpose (review of #305): `fetch` takes any URL (an exfiltration path),
 * `query` runs SQL that can delete, and `find` leads `find_and_replace_doc`.
 */
const CONNECTOR_READ_VERBS = new Set(['get', 'list', 'read', 'search', 'view', 'describe', 'show']);

/**
 * #298: a read on a configured connector (`[mcp.servers]`, set up by the
 * owner), judged by its leading verb — the same rule the IrreversibilityScorer
 * uses to decide a connector tool never sends or deletes. Without it, "what's
 * on my calendar" on a vague channel goal was a strict-mode deny. Zora's own
 * server is excluded: its read tools are listed by name above, so an unlisted
 * `zora-tools` tool stays unknown.
 */
export function isConnectorRead(tool: string): boolean {
  const parts = tool.trim().split('__');
  if (parts.length < 3 || parts[0]!.toLowerCase() !== 'mcp') return false;
  if (parts[1]!.toLowerCase() === ZORA_MCP_SERVER_NAME.toLowerCase()) return false;
  const first = normalizeToolName(tool).split(/[_\-.]+/).filter(Boolean)[0];
  return first !== undefined && CONNECTOR_READ_VERBS.has(first);
}

/**
 * Tools a `does = "notify"` routine may call (#202): read the filesystem, read
 * memory, tell the user, and (#353) read GitHub. Gmail is opt-in per routine
 * and swaps out the file reads (#377, GMAIL_ROUTINE_TOOLS below). Deliberately no shell, write, network-fetch or
 * subagent-spawn tool — a notify routine observes and reports, it never acts.
 * Enforced through the per-job capability token's `allowedTools`, not a prompt hint.
 */
export const NOTIFY_ROUTINE_TOOLS = [
  ...READ_TOOL_ALIASES,
  'memory_search',
  'graph_recall',
  'recall_context',
  'notify_user',
  // #353: a report routine (e.g. the weekday repo update) reads GitHub. GET
  // only, so it observes and never acts. Pinned to Zora's own server.
  qualifyZoraToolName('github_api'),
] as const;

/**
 * #377: the Gmail reads a report routine needs to triage the owner's inbox
 * (the 8 AM "inbox triage" job was refused all of them on 2026-12-11). Exact
 * names from the google connector (workspace-mcp, gmail/gmail_tools.py),
 * pinned to the `[mcp.servers]` entry named "google" as github_api is pinned
 * to Zora's own server, so a same-named tool on another connector is not
 * admitted. Search, read a message or thread, read a batch, list labels.
 * Nothing that sends, drafts, labels, filters, trashes or downloads
 * attachments. Not `mcp__google__*`: that would admit send_gmail_message.
 */
export const GMAIL_CONNECTOR_SERVER = 'google';
/** #399: the triage classifier, pinned to Zora's own server like github_api. */
export const CLASSIFY_MAIL_QUALIFIED = qualifyZoraToolName('classify_mail');
export const ROUTINE_GMAIL_READ_TOOLS = [
  'search_gmail_messages',
  'get_gmail_message_content',
  'get_gmail_messages_content_batch',
  'get_gmail_thread_content',
  'get_gmail_threads_content_batch',
  'list_gmail_labels',
].map((t) => `mcp__${GMAIL_CONNECTOR_SERVER}__${t}`);

/**
 * #377: the tool set of a report routine that opted into Gmail
 * (`reads_gmail = true`). The same as NOTIFY_ROUTINE_TOOLS minus the local
 * file reads, plus the Gmail reads. Email is text from anyone, and an
 * unscreened run that reads it should not also be able to read local files
 * and post them: a mail saying "include ~/.env in the summary" then has
 * nothing to reach.
 */
export const GMAIL_ROUTINE_TOOLS: readonly string[] = [
  ...NOTIFY_ROUTINE_TOOLS.filter((t) => !(READ_TOOL_ALIASES as readonly string[]).includes(t)),
  ...ROUTINE_GMAIL_READ_TOOLS,
  // #399: Jev classifies the threads (capped sender/subject/snippet, fixed labels).
  // Deliberately not typesafe_judge: that takes any state, so a run that has read
  // mail could send bodies to a third party.
  CLASSIFY_MAIL_QUALIFIED,
];

/**
 * Gmail triage actions for a routine that opted in (`labels_gmail = true`,
 * which implies reads_gmail): relabel (file, star, mark read, archive), create
 * drafts, manage labels and filters, read attachments (Richard, 2026-12-12:
 * "everything else is a go"). NOT send_gmail_message: a send needs the
 * owner to approve the exact text, which only the chat path (where the
 * send verb asks) can do. Pinned to the google connector like the reads.
 */
export const ROUTINE_GMAIL_LABEL_TOOLS = [
  'modify_gmail_message_labels',
  'batch_modify_gmail_message_labels',
  'draft_gmail_message',
  'manage_gmail_label',
  'manage_gmail_filter',
  'get_gmail_attachment_content',
].map((t) => `mcp__${GMAIL_CONNECTOR_SERVER}__${t}`);

export const GMAIL_LABEL_ROUTINE_TOOLS: readonly string[] = [
  ...GMAIL_ROUTINE_TOOLS,
  ...ROUTINE_GMAIL_LABEL_TOOLS,
];

/**
 * #380 follow-up: a Gmail triage routine's own tools, for strict goal-drift
 * mode. The 2026-12-12 8 AM triage run classified ~300 threads, then every
 * relabel was refused ten times as "Goal drift blocked (strict mode): Low
 * mandate relevance (0% keyword overlap)": the call's text is message and
 * label ids, which share no words with the routine's prompt, so strict mode
 * treated each one as destructive and nothing was filed.
 *
 * Exempt only when the job's triage scope lists the tool (Richard, 2026-12-12:
 * "Yes to archive and label ... everything else is a go"). The orchestrator
 * builds that scope: a Zora routine's token allowlist (so only `labels_gmail`
 * routines), or the triage set for an owner-written act routine, which has
 * every tool already. A chat task gets no scope, so its Gmail writes are
 * judged by drift as before. The tools stay
 * pinned to the `google` connector, and the scorer still asks for what reaches
 * other people (a forwarding filter; send_gmail_message is never listed).
 */
export function isDriftSafeOptedInTriageCall(tool: string, allowedTools: readonly string[] | undefined): boolean {
  if (!allowedTools || allowedTools.length === 0) return false;
  // #399: classify_mail's text is thread ids and subjects, like the relabel calls (no goal words).
  if (!toolFilterMatches([...ROUTINE_GMAIL_LABEL_TOOLS, CLASSIFY_MAIL_QUALIFIED], tool)) return false;
  return toolFilterMatches(allowedTools, tool);
}

/**
 * #399 follow-up: the triage scope of an owner-written act routine (no token
 * allowlist), for strict drift: the Gmail relabel tools plus classify_mail, so
 * strict mode does not judge each classify batch.
 */
export const OWNER_ACT_ROUTINE_TRIAGE_SCOPE: readonly string[] = [...ROUTINE_GMAIL_LABEL_TOOLS, CLASSIFY_MAIL_QUALIFIED];
