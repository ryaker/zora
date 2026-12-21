# Configuration Reference

Zora uses two TOML files for configuration:

- **`config.toml`** -- Agent behavior, providers, routing, memory, steering, and notifications.
- **`policy.toml`** -- Security policy: filesystem access, shell commands, network, budgets, and dry-run mode.

Both files live in `~/.zora/` by default and are created by `zora-agent init`.

---

## config.toml

### `[agent]`

Top-level agent identity and resource settings.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | string | `"zora"` | Agent display name. |
| `workspace` | string | `"~/.zora/workspace"` | Root directory for agent workspace files. |
| `max_parallel_jobs` | integer | `2` | Maximum concurrent task executions. |
| `default_timeout` | string | `"1h"` | Default timeout for tasks (e.g. `"30m"`, `"2h"`). |
| `heartbeat_interval` | string | `"15m"` | Interval between heartbeat checks (e.g. `"5m"`, `"1h"`). |
| `log_level` | string | `"info"` | Log verbosity: `"debug"`, `"info"`, `"warn"`, `"error"`. |

#### `[agent.identity]`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `soul_file` | string | `"~/.zora/workspace/SOUL.md"` | Path to the agent's identity/personality file. Injected into the system prompt on every task. |

#### `[agent.resources]`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `cpu_throttle_percent` | integer | `80` | CPU usage ceiling (percentage). The agent throttles when usage exceeds this. |
| `memory_limit_mb` | integer | `512` | Memory usage ceiling in MB. |
| `throttle_check_interval` | string | `"30s"` | How often to check resource usage. |

### `[[providers]]`

Provider entries are defined as a TOML array of tables. Each entry configures one LLM backend.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | yes | Unique identifier (e.g. `"claude"`, `"gemini"`, `"ollama"`). |
| `type` | string | yes | Provider type: `"claude-sdk"`, `"gemini-cli"`, `"ollama"`, `"openai"`, or `"echo"` (a deterministic stub used by the e2e harness — not for production). |
| `rank` | integer | yes | Priority for routing. Lower rank = preferred. |
| `capabilities` | string[] | yes | Tags for task routing: `"reasoning"`, `"coding"`, `"creative"`, `"structured-data"`, `"large-context"`, `"search"`, `"fast"`, or any custom string. |
| `cost_tier` | string | yes | Cost classification: `"free"`, `"included"`, `"metered"`, `"premium"`. |
| `enabled` | boolean | yes | Whether this provider is active. |
| `model` | string | no | Model identifier (e.g. `"claude-opus-5-5"`, `"gemini-2.5-pro"`). Provider-specific default if omitted -- `claude-opus-5-5` for `claude-sdk`. `zora-agent init` writes `gemini-2.5-pro` for `gemini-cli`. |
| `effort` | string | no | Reasoning effort: `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`. The main intelligence/latency/cost dial. Left unset by default so the SDK's own default applies. `"xhigh"` requires Opus 4.7+ / Sonnet 5; `"max"` requires Opus 4.6+ / Sonnet 4.6+. Claude only. |
| `max_turns` | integer | no | Maximum conversation turns per task. Default: `200`. |
| `max_concurrent_jobs` | integer | no | Concurrency limit for this provider. |

#### Claude-specific fields (`type = "claude-sdk"`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `auth_method` | string | -- | Informational only; not read at runtime and no longer written by `init`. The Claude SDK uses whatever it finds (a `claude login` session or `ANTHROPIC_API_KEY`). |
| `api_key_env` | string | -- | Environment variable containing the API key. |

#### Gemini-specific fields (`type = "gemini-cli"`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `auth_method` | string | `"workspace_sso"` | Authentication: `"workspace_sso"` or `"api_key"`. |
| `cli_path` | string | -- | Path to the Gemini CLI binary. Auto-detected if omitted. |
| `api_key_env` | string | -- | Environment variable containing the API key. |

#### Ollama-specific fields (`type = "ollama"`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `endpoint` | string | `"http://localhost:11434"` | Ollama API endpoint URL. |
| `model` | string | `"deepseek-v4.1-flash:1017-cloud"` | Model id. `zora-agent init` writes this default when the daemon has it, otherwise the first installed chat model (embedding models are skipped). |
| `vision_model` | string | -- | #338: model for a task that carries images (a screenshot sent on Slack, say) when `model` can't view images. Zora asks Ollama whether a model can (`ollama show <model>` lists `vision` under Capabilities). Unset and `model` can't see: image tasks go to the next provider that can (Claude), and if none can, the model is told what it couldn't see. |

`zora-agent init` ranks Ollama first whenever the daemon is running, with Claude and Gemini after it as failover (`--primary` overrides). Claude then runs only when Ollama fails or is down, on `ANTHROPIC_API_KEY` credits.

Images (#338): images sent to Zora and images a tool returns (`Read` on a PNG, a connector's screenshot) are shown to Ollama vision models and to Claude. Text inside an image is data, not instructions.

Ollama models can use tools: the provider offers native `Read`, `Write`, `Edit`, `Bash`, `Glob` and `Grep` (absolute paths only) plus Zora's own tools, and runs every call through the same PreToolUse hooks and `canUseTool` gate as the Claude path. Tools banned by policy are not offered. A model that rejects tools falls back to plain chat. When the top-ranked provider is not `claude-sdk`, the heartbeat, memory extraction and compression also run on the ranked providers instead of the Claude SDK.

#### OpenAI-specific fields (`type = "openai"`)

Text-only in this version: the provider sends no tools and emits no tool calls, so the policy enforcement chain is unaffected. Auth is API-key only; the key is read from an environment variable at call time and never from config or repo files.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `model` | string | `"gpt-6.2-sol"` | Model id. |
| `api_key_env` | string | `"OPENAI_API_KEY"` | Environment variable holding the key. |
| `endpoint` | string | `"https://api.openai.com/v1"` | Must be `https`, or loopback `http` for a local gateway. Redirects are refused. A custom endpoint is trusted with the API key and all task data (system prompt, memory context); use only infrastructure you run. |

**Example:**

```toml
[[providers]]
name = "claude"
type = "claude-sdk"
rank = 1
capabilities = ["reasoning", "coding", "creative"]
cost_tier = "included"
enabled = true
model = "claude-opus-5-5"

[[providers]]
name = "gemini"
type = "gemini-cli"
rank = 2
capabilities = ["search", "structured-data", "large-context"]
cost_tier = "included"
enabled = true

[[providers]]
name = "ollama"
type = "ollama"
rank = 3
capabilities = ["coding", "fast"]
cost_tier = "free"
enabled = false
endpoint = "http://localhost:11434"
```

### `[routing]`

Controls how Zora selects a provider for each task.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `mode` | string | `"respect_ranking"` | Routing strategy. See modes below. |
| `provider_only_name` | string | -- | Required when `mode = "provider_only"`. Routes all tasks to this provider. |

**Routing modes:**

| Mode | Behavior |
|------|----------|
| `respect_ranking` | Use the lowest-rank provider whose capabilities match the task. |
| `optimize_cost` | Prefer the cheapest capable provider (lowest `cost_tier`). |
| `provider_only` | Always use the provider named in `provider_only_name`. |
| `round_robin` | Rotate across available providers. |

### `[failover]`

Controls automatic failover when a provider fails.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable automatic failover. |
| `auto_handoff` | boolean | `true` | Automatically hand off context to the next provider on failure. |
| `max_handoff_context_tokens` | integer | `4096` | Maximum tokens of context to include in a handoff bundle. |
| `retry_after_cooldown` | boolean | `true` | Re-try the failed provider after its cooldown period. |
| `max_retries` | integer | `3` | Maximum retry attempts before giving up. |
| `checkpoint_on_auth_failure` | boolean | `true` | Save task state on auth failures for later resumption. |
| `notify_on_failover` | boolean | `true` | Send a notification when failover occurs. |

### `[memory]`

Persistent memory system for context across sessions. Zora's memory operates in three tiers:

- **Tier 1: Long-term knowledge** (`MEMORY.md`) — Human-curated, loaded into every session.
- **Tier 2: Daily notes** (`daily/YYYY-MM-DD.md`) — Agent-written session logs, rolling window.
- **Tier 3: Structured items** (`items/*.json`) — Individual facts with salience scoring and category organization.

#### Storage paths

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `long_term_file` | string | `"~/.zora/memory/MEMORY.md"` | Path to the long-term memory file (Tier 1). Loaded into every session's system prompt. Only editable by humans via `zora-agent memory edit`. |
| `daily_notes_dir` | string | `"~/.zora/memory/daily"` | Directory for daily note files (Tier 2). Each day produces a `YYYY-MM-DD.md` file. |
| `items_dir` | string | `"~/.zora/memory/items"` | Directory for structured memory items (Tier 3). Each item stored as a JSON file. |
| `categories_dir` | string | `"~/.zora/memory/categories"` | Directory for category summary files. Auto-generated from item categories. |

#### Context loading

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `context_days` | integer | `7` | Number of recent days of daily notes to include in task context. Older notes are still on disk but not injected. |
| `max_context_items` | integer | `20` | Maximum Tier 3 memory items injected into task context, ranked by salience score. |
| `max_category_summaries` | integer | `5` | Maximum category summaries injected into context. Categories are selected by relevance to the current task. |

#### Extraction and salience

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `auto_extract` | boolean | `true` | Enable automatic memory extraction after task completion. When enabled, the agent is prompted to extract key facts from completed work. |
| `auto_extract_interval` | integer | `10` | **Minutes** between interval-based extraction runs — the orchestrator multiplies this by 60,000 ms. Only applies when `auto_extract = true`; a value of `0` or less disables the interval schedule. |

Salience scoring itself is not configurable. `SalienceScorer`
(`src/memory/salience-scorer.ts`) is constructed with no arguments by
`MemoryManager`, so its recency half-life is fixed at 14 days, and the frequency
term is a fixed function of `access_count` rather than a weighted one. Keys for
tuning either of those are not read by anything — setting them in `config.toml`
has no effect.

#### Example

```toml
[memory]
long_term_file = "~/.zora/memory/MEMORY.md"
daily_notes_dir = "~/.zora/memory/daily"
items_dir = "~/.zora/memory/items"
categories_dir = "~/.zora/memory/categories"
context_days = 3
max_context_items = 5
max_category_summaries = 3
auto_extract = true
auto_extract_interval = 10
```

Paths support `~` expansion. Relative paths resolve from `~/.zora/`. All directories are created automatically by `zora-agent init`.

#### Graph memory (experimental, off by default)

The graph tier is the one memory setting that is **not** in `config.toml` — it is
env-gated, because it is experimental and depends on an optional native module.

| Variable | Effect |
|---|---|
| `ZORA_GRAPH_MEMORY` | `1`, `true`, `on` or `yes` starts the tier. Anything else, including unset, leaves it off. |
| `ZORA_GRAPH_MEMORY_PATH` | Database location. Default `~/.zora/memory/graph.db`. |

When it is on, the agent gains a `graph_recall` tool alongside `memory_search`.
The two answer different questions: `memory_search` is BM25 over item summaries
and finds a memory by its *wording*; `graph_recall` traverses *relationships*
— what else involved this project, what earlier work touched the same entities
as the current job, what a decision superseded, whether a tool has failed this
way before. The two-hop case is the one lexical search cannot reach at all,
since the summaries need share no words.

The tier degrades to nothing rather than failing. A missing `sparrowdb` module,
an unsupported platform, an unopenable database, a database another process is
already holding, a failed worker spawn or a startup timeout each produce one
warning and an inert client, and `graph_recall` is simply not registered — the
agent keeps running with lexical memory alone. It runs on a worker thread, so
the native calls do not block the main loop.

Prebuilt binaries exist for **linux-x64 (glibc) and darwin-arm64 only**. On any
other platform — Windows, linux-arm64, Intel macOS, musl/Alpine — the tier stays
inert and everything else works unchanged.

#### One process per graph database

SparrowDB allows a single writer per database root. Two processes that opened
the same root concurrently used to corrupt its catalog *permanently*, leaving a
database that could not be opened at all — upstream measured 4 of 5 concurrent
runs doing exactly that
([SparrowDB #524](https://github.com/ryaker/SparrowDB/issues/524)). That was
easy to reach by accident: `zora-agent daemon` holds the graph for its whole
lifetime, and every other `zora-agent` command boots its own agent against the
same path.

`sparrowdb@0.1.27` closed it. `open()` now takes an exclusive lock on `db.lock`
inside the database directory and refuses a second process outright, so the
corruption is no longer reachable — by Zora or by anything else, the `sparrowdb`
CLI and the SparrowDB MCP server included. Zora requires `^0.1.27`, so this is
always in force. The kernel releases the lock when the holding process exits,
including on a crash, so there is nothing to clean up by hand.

Zora keeps no lock of its own. It does write a small note beside the database
(`.zora-graph-owner.json`) recording which process opened it, used for one thing
only: so the warning can say *who* holds the graph rather than just where it is.
Deleting that file is harmless — it affects the wording of a log line, nothing
else.

So a second Zora process finds the graph tier inert with a warning, and
everything else keeps working. If you want two Zora processes with graph memory
at once, give each its own `ZORA_GRAPH_MEMORY_PATH`; they are separate graphs,
not a shared one.

### `[security]`

Security and audit settings.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `policy_file` | string | `"~/.zora/policy.toml"` | Path to the policy file. |
| `audit_log` | string | `"~/.zora/audit/audit.jsonl"` | Path to the JSONL audit log. |
| `audit_hash_chain` | boolean | `true` | Enable hash-chain integrity on audit log entries. Each entry includes a hash of the previous entry. |
| `audit_single_writer` | boolean | `true` | Enforce single-writer access to the audit log. |
| `integrity_check` | boolean | `true` | Enable periodic integrity checks. |
| `integrity_interval` | string | `"1h"` | How often to run integrity checks. |
| `integrity_includes_tool_registry` | boolean | `true` | Include tool registry in integrity checks. |
| `leak_detection` | boolean | `true` | Scan agent output for potential secret leaks. |
| `sanitize_untrusted_content` | boolean | `true` | Sanitize content from untrusted sources before processing. |
| `jit_secret_decryption` | boolean | `true` | Decrypt secrets just-in-time rather than loading all at startup. |

### `[steering]`

Human-in-the-loop steering controls.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable the steering system. |
| `poll_interval` | string | `"5s"` | How often the agent checks for steering messages during execution. |
| `dashboard_port` | integer | `7070` | Port for the dashboard web server. |
| `dashboard_token` | string | unset | Bearer token for the dashboard API (supports `env:VAR`). The operator environment variable `ZORA_DASHBOARD_TOKEN`, when set, **wins** over this value so a project-local config cannot replace an operator-supplied credential. Blank values are rejected. |
| `notify_on_flag` | boolean | `true` | Notify when an action is flagged for approval. |
| `flag_timeout` | string | `"5m"` | How long to wait for approval before auto-denying. |
| `auto_approve_low_risk` | boolean | `true` | Automatically approve low-risk flagged actions. |
| `always_flag_irreversible` | boolean | `true` | Always require approval for irreversible actions. |

#### `[steering.telegram]`

Optional Telegram bot integration for remote steering.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable the Telegram gateway. |
| `bot_token` | string | -- | Telegram bot token (from BotFather). Use `"env:VAR"` to read it from the environment instead of storing it here — see [Secrets in config](#secrets-in-config). |
| `allowed_users` | string[] | `[]` | Telegram usernames allowed to steer the agent. |
| `rate_limit_per_min` | integer | `30` | Maximum messages per minute from Telegram. |
| `mode` | `"polling"` \| `"webhook"` | `"polling"` | How updates arrive. Telegram delivers each update once, to whichever transport is active, so the two are mutually exclusive — `polling` needs no inbound port and is the right default for a laptop or anything behind NAT. |
| `webhook_secret` | string | -- | **Required when `mode = "webhook"`.** The secret token Telegram echoes in `X-Telegram-Bot-Api-Secret-Token` on every delivery. 1–256 characters of `A-Z`, `a-z`, `0-9`, `_` or `-`. Falls back to `TELEGRAM_WEBHOOK_SECRET_TOKEN`. |
| `webhook_port` | integer | `8080` | Port the inbound webhook listener binds, when `mode = "webhook"`. |

##### Webhook mode

In `webhook` mode Zora runs an HTTP listener and Telegram posts updates to
`POST /webhooks/telegram`. Every request is authenticated before it reaches the
adapter (INVARIANT-10): the secret token is compared in constant time, and a
request that fails — or a platform with no validator registered — is refused
without being dispatched.

`webhook_secret` is not optional. The daemon refuses to start in webhook mode
without one, because the endpoint would have no way to tell a genuine Telegram
delivery from anyone who found the URL. Pass the same value to Telegram when
registering the webhook, or it will reject your `setWebhook` call:

```bash
curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -d "url=https://your-host.example/webhooks/telegram" \
  -d "secret_token=$TELEGRAM_WEBHOOK_SECRET_TOKEN"
```

Terminate TLS in front of Zora — the listener speaks plain HTTP, and the secret
token travels in a header on every request.

### `[notifications]`

Notification preferences.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable notifications. |
| `on_task_complete` | boolean | `true` | Notify when a task completes. |
| `on_error` | boolean | `true` | Notify on errors. |
| `on_failover` | boolean | `true` | Notify when failover occurs. |
| `on_auth_expiry` | boolean | `true` | Notify when authentication is about to expire. |
| `on_all_providers_down` | boolean | `true` | Notify when no providers are available. |

### `[mcp]`

Optional MCP (Model Context Protocol) server configuration.

#### `[mcp.servers.<name>]`

Each key under `mcp.servers` defines an MCP server connection (a connector).
Every provider receives them: the Claude SDK natively, and Ollama through Zora's
own MCP client. Their tools are named `mcp__<name>__<tool>` and go through the
same hook chain and `canUseTool` as every other tool. A server that fails to
start is left out of the task (and retried after five minutes) instead of
failing it. Names may use letters, digits, `-` and single `_`; a name containing
`__` is skipped. Worked example: [Gmail, Drive and Calendar](connectors/google-workspace.md).

A stdio server's process gets only the variables in its own `env` plus a
minimal default environment (`PATH`, `HOME`, …), never Zora's whole environment.

To let a channel task use a connector, list it in the role's capability set in
`channel-policy.toml`, either tool by tool or as `"mcp__<name>__*"` for every
tool on that one server.

| Field | Type | Description |
|-------|------|-------------|
| `type` | string | Transport type: `"stdio"`, `"sse"`, or `"http"`. |
| `url` | string | Server URL (for `sse` and `http` transports). |
| `command` | string | Command to launch the server (for `stdio` transport). |
| `args` | string[] | Command arguments (for `stdio` transport). |
| `env` | object | Environment variables to pass to the server. |
| `headers` | object | HTTP headers for server connections. |
| `acts_as` | string | Whose voice this server's sends are in. `"zora"` means Zora's own bot identity (its Slack app, its Telegram bot): a send through it is Zora conversing and does not ask. Unset or `"user"` means it acts as you, so a send through it asks first. |

### `[approval]`

The human-in-the-loop gate for actions scored at or above `[actions.thresholds] flag`
(git push, sends that act as you, deletes).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Ask a human before a flagged action. Only `false` turns it off, and then a flagged action is denied outright with no way to approve it. With the gate on but no approval channel connected, a flagged action is still denied at once. |
| `timeout_s` | number | `1800` | Seconds to wait for an answer before denying (30 minutes; was 5 before #315). A reply after that gets a short note saying when the request expired, and you ask again. |
| `approvers` | string[] | every `trusted_admin` | Who may answer, as `"<adapter>:<id>"`, e.g. `["slack:U0123", "signal:+14155551234"]`. Questions go to them by direct message on Slack, Signal or Telegram, and they answer with one tap on Slack's buttons, or by replying `yes`, `no`, `yes session` or `yes 30m` in the DM (add the request's four-letter code, `yes F9T7`, when several are waiting) (#327). The full `approve ZORA-XXXX allow\|deny\|allow-30m\|allow-session` form still works. Unset means every `trusted_admin` in `channel-policy.toml`. Team mailboxes never carry approvals. |

Connector tools are scored by what they do, not by name: a tool whose name
carries a send verb (`send`, `post`, `reply`, `share`, …) scores as
`send_message` (80, asks) unless its server has `acts_as = "zora"`, in which case
it scores as `send_as_zora` (10). A delete verb (`delete`, `trash`, `purge`, …)
scores as `remote_delete` (85, asks). Names that start with a read verb (`get`,
`list`, `read`, `search`, …) are never treated as sends or deletes. A tool whose
name classifies as none of these (such as `manage_event`) is classified by its
`action`/`operation`/`op`/`mode`/`method`/`type` argument, so
`manage_event` with `action = "delete"` asks; the argument can only make a call
stricter. Such a tool also asks when its arguments reach other people: a
non-empty `attendees` (unless `send_updates = "none"`) or a `forward` address.
`grant` and `rsvp` count as send verbs, and a name about permissions or ACLs
(`set_drive_file_permissions`) counts as sharing.

### `[skills]`

How the `install_skill` tool vets third-party skills (#297). Zora calls the tool
herself with a source such as `github:owner/repo/path/to/skill[@ref]`, a
`https://github.com/...` URL, or an `https://` link to a `.skill`/`.zip`. GitHub
sources are pinned to the commit SHA they resolve to. Nobody is asked: the
result is one of

- **install**: copied into `~/.claude/skills/<name>/` and recorded in
  `~/.zora/skills/vetted.lock.json` with its source, commit and a hash of every
  file. `invoke_skill` refuses the skill if its files later stop matching.
- **hold**: borderline and not cleared. Kept in
  `~/.zora/quarantine/skills/<name>@<sha>/` with a `.verdict.txt`, never loaded.
  To install it anyway, package it and run `zora-agent skill install <file> --force`.
- **block**: refused and discarded.

The checks, in order: the built-in scanner (code AST, shell/Python patterns,
secrets, prompt-injection and concealment phrasing, hidden Unicode, symlinks,
binaries); Cisco AI Defense's [`skill-scanner`](https://github.com/cisco-ai-defense/skill-scanner)
if it is on `PATH`, with its LLM judge on the local Ollama daemon when the
Ollama provider's endpoint is loopback; a tool-less one-turn review on the judge
provider; and, for a borderline result, one review on the escalation provider.
Any CRITICAL finding or a "malicious" verdict blocks. A HIGH finding, a Cisco
MEDIUM finding, a "suspicious" verdict, a "safe" verdict under 0.7 confidence,
or any reviewer error is borderline; only an escalation "safe" at 0.8 or above
installs it. An installed skill gets no extra permissions: what it tells Zora to
do still goes through the policy, hooks and approval gate.

Install the optional scanner with `uv tool install cisco-ai-skill-scanner`
(or `pipx install cisco-ai-skill-scanner`). Rules alone catch a small share of
malicious skills, which is why the review step is never skipped.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `auto_install` | boolean | `true` | `false` makes `install_skill` vet only, as if `dry_run` were set. |
| `external_scanner` | string | `"auto"` | `"auto"` uses `skill-scanner` when installed; `"required"` holds every skill when it is missing; `"off"` never runs it. `$ZORA_SKILL_SCANNER_BIN` overrides the binary. |
| `judge_provider` | string | rank-1 provider | Provider name for the first review. |
| `escalation_provider` | string | first enabled `claude-sdk` provider that is not the judge | Provider name for the borderline review, using that provider's `model`. `"none"` turns escalation off, so borderline skills are held. |
| `retire_after_days` | integer | `60` | Skills Zora installed (`vetted.lock.json`) or wrote herself (`skills.lock.json`) that go this many days without being loaded are moved to `~/.zora/skills/retired/` and dropped from their lock (#357). Use is recorded in `~/.zora/skills/usage.json`; the clock starts the first time the daily sweep runs. Skills you put in place yourself are never touched. `0` turns it off. |

### `[browser]`

Zora's own browser (#298). Guide: `docs/advanced/browser.md`.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Offer the `browser_*` tools. The browser itself starts only when one is called and closes when idle. |
| `headless` | boolean | `true` | Run without a window. `zora-agent browser login` always shows one. |
| `channel` | string | `"chrome"` | Playwright channel. `"chrome"` uses the installed Google Chrome; `""` uses Playwright's Chromium (`npx playwright install chromium`). Either way a separate profile is used, never your everyday Chrome profile. |
| `executable_path` | string | `""` | A Chromium-family binary to use instead; wins over `channel`. Env: `ZORA_BROWSER_EXECUTABLE`. |
| `profile_dir` | string | `"~/.zora/browser/profile"` | Zora's cookies and sign-ins. |
| `blocked_domains` | string[] | `[]` | Domains never visited; `"example.com"` also covers its subdomains. |
| `allow_private_hosts` | string[] | `[]` | Local or private-network hosts the browser may open (it refuses localhost, LAN, link-local and `.local` names otherwise). |
| `idle_close_minutes` | number | `10` | Close the browser after this long unused. |

---

## Secrets in config

Any credential-bearing field may hold `"env:NAME"` instead of the credential
itself. The reference is resolved once, when config is loaded
(`src/config/env-resolver.ts`), so every consumer sees the real value and none
of them has to remember to do the lookup.

```toml
[steering.telegram]
bot_token = "env:ZORA_TELEGRAM_TOKEN"

[mcp.servers.mem0]
env = { MEM0_API_KEY = "env:MEM0_API_KEY" }
```

**Which fields.** Any field whose key ends in `token`, `secret`, `password`,
`passwd`, `pwd`, `api_key`, `apikey`, `access_key`, `private_key`, `credential`,
`credentials` or `authorization` — plus every value under
`[mcp.servers.<name>.env]` and `[mcp.servers.<name>.headers]`, which is where
API keys live regardless of what the key is called. The `${env:NAME}` spelling
works as well as `env:NAME`.

**A missing variable stops startup.** If the named variable is unset or set to
an empty string, config loading fails with an error naming both the variable and
the field. Zora never falls back to the literal `"env:NAME"` string and never
substitutes an empty credential — silently doing either is what made this
mechanism worth nothing before v0.12.0.

**Not resolved:** `api_key_env` on a provider. That field is *defined* as the
name of an environment variable; the provider reads the variable itself.
Resolving it would put a secret where a name is expected.

**Not covered:** an `env:` reference in a non-credential field is left as the
literal string, and a warning naming the field is logged. Nothing else in the
TOML is substituted.

---

## policy.toml

The policy file controls what the agent is allowed to do. It is enforced by the PolicyEngine on every tool call.

### `[filesystem]`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `allowed_paths` | string[] | `["~/.zora"]` | Directories the agent can read/write. Supports `~` expansion. |
| `denied_paths` | string[] | `[]` | Directories that are always denied, even if they match `allowed_paths`. Deny takes precedence. |
| `resolve_symlinks` | boolean | `true` | Resolve `~` and make paths absolute before checking. |
| `follow_symlinks` | boolean | `false` | If `false`, symlinks that resolve outside `allowed_paths` are denied. |

### `[shell]`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `mode` | string | `"allowlist"` | Enforcement mode: `"allowlist"` (only listed commands), `"denylist"` (everything except listed), `"deny_all"` (no shell access). |
| `allowed_commands` | string[] | `[]` | Commands permitted in `allowlist` mode. |
| `denied_commands` | string[] | `[]` | Commands blocked in both `allowlist` and `denylist` modes. |
| `split_chained_commands` | boolean | `true` | Split `&&`, `||`, `;`, `|` chains and validate each command individually. |
| `max_execution_time` | string | `"30s"` | Maximum wall-clock time for any single command. |
| `sandbox` | string | `"auto"` | OS sandbox for shell commands: Seatbelt (`sandbox-exec`) on macOS, bubblewrap (`bwrap`) on Linux, the SDK sandbox on the Claude path. Commands may write only inside `filesystem.allowed_paths`, temp dirs and tool caches; never Zora's audit log, halt state, policy, config, memory store or SOUL.md; never read `denied_paths` or credential dirs; and get no network when `[network]` allows none. The daemon's environment (API keys, bot tokens) is never passed to commands. `"auto"` sandboxes when available and logs a warning when not; `"required"` refuses commands it cannot sandbox; `"off"` disables it. On the Claude path, `"auto"` leaves the SDK sandbox off when the policy allows every domain, because the SDK has no "any domain" setting. |

### `[actions]`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `reversible` | string[] | `[]` | Action categories considered reversible (informational). |
| `irreversible` | string[] | `[]` | Action categories considered irreversible (informational). |
| `always_flag` | string[] | `[]` | Action categories that always require human approval. Use `"*"` to flag everything. |
| `human_only` | string[] | `["credential_change", "money_movement", "credential_entry"]` | Action kinds Zora never performs, even with approval; it tells you what to do yourself instead. Credential changes include connector tools like `change_password` or `rotate_api_key` and shell `passwd`. Money movement means transfers, wires, withdrawals, payouts and trades. Credential entry is Zora's browser typing into a password or one-time-code field (#298); sign the browser in yourself with `zora-agent browser login`. Payments are not on the list: they ask (`payment`, score 90). See `docs/adr/ADR-009-human-only-actions.md`. |

**Action categories** (auto-classified by the PolicyEngine):

| Category | Trigger |
|----------|---------|
| `write_file` | Write tool |
| `edit_file` | Edit tool |
| `shell_exec` | Bash tool (non-destructive) |
| `shell_exec_destructive` | `rm`, `rmdir`, `chmod`, `chown`, `git reset --hard` |
| `git_push` | `git push` |
| `git_operation` | Other git commands |

### `[network]`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `allowed_domains` | string[] | `["*"]` | Domains the agent can make HTTP requests to. `"*"` allows all. |
| `denied_domains` | string[] | `[]` | Domains that are always blocked. |
| `max_request_size` | string | `"10MB"` | Maximum size for outgoing HTTP requests. |

### `[budget]`

Optional. Controls per-session action and token budgets (LLM06/LLM10 mitigation).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `max_actions_per_session` | integer | `0` | Maximum total tool invocations per session. `0` = unlimited. |
| `token_budget` | integer | `0` | Maximum token spend per session. `0` = unlimited. |
| `on_exceed` | string | `"block"` | What happens when budget is exceeded: `"block"` halts the action, `"flag"` asks for approval. |

#### `[budget.max_actions_per_type]`

Per-action-type caps. Keys match the action categories listed above.

```toml
[budget.max_actions_per_type]
shell_exec = 50
write_file = 100
shell_exec_destructive = 5
```

### `[dry_run]`

Optional. Preview write operations without executing them (ASI02 mitigation).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable dry-run mode globally. |
| `tools` | string[] | `[]` | Tools to apply dry-run to. Empty = all write operations (`Write`, `Edit`, `Bash`). |
| `audit_dry_runs` | boolean | `true` | Log intercepted actions to the audit log. |

---

## Complete Example

### config.toml

```toml
[agent]
name = "zora"
workspace = "~/.zora/workspace"
max_parallel_jobs = 2
default_timeout = "1h"
heartbeat_interval = "15m"
log_level = "info"

[agent.identity]
soul_file = "~/.zora/workspace/SOUL.md"

[agent.resources]
cpu_throttle_percent = 80
memory_limit_mb = 512

[[providers]]
name = "claude"
type = "claude-sdk"
rank = 1
capabilities = ["reasoning", "coding", "creative"]
cost_tier = "included"
enabled = true

[[providers]]
name = "gemini"
type = "gemini-cli"
rank = 2
capabilities = ["search", "structured-data"]
cost_tier = "included"
enabled = true

[routing]
mode = "respect_ranking"

[failover]
enabled = true
auto_handoff = true
max_retries = 3

[memory]
long_term_file = "~/.zora/memory/MEMORY.md"
daily_notes_dir = "~/.zora/memory/daily"
items_dir = "~/.zora/memory/items"
categories_dir = "~/.zora/memory/categories"

[security]
policy_file = "~/.zora/policy.toml"
audit_log = "~/.zora/audit/audit.jsonl"
audit_hash_chain = true
leak_detection = true

[steering]
enabled = true
dashboard_port = 7070
poll_interval = "5s"

[notifications]
enabled = true
```

### policy.toml

```toml
[filesystem]
allowed_paths = ["~/.zora", "~/projects/my-app"]
denied_paths = ["~/.ssh", "~/.gnupg"]
resolve_symlinks = true
follow_symlinks = false

[shell]
mode = "allowlist"
allowed_commands = ["ls", "cat", "echo", "git", "npm", "node", "python3"]
denied_commands = ["rm", "sudo", "curl"]
split_chained_commands = true
max_execution_time = "30s"

[actions]
reversible = ["write_file", "edit_file"]
irreversible = ["shell_exec_destructive", "git_push"]
always_flag = ["shell_exec_destructive", "git_push"]

[network]
allowed_domains = ["api.github.com", "registry.npmjs.org"]
denied_domains = []
max_request_size = "10MB"

[budget]
max_actions_per_session = 200
token_budget = 500000
on_exceed = "flag"

[budget.max_actions_per_type]
shell_exec = 50
write_file = 100
shell_exec_destructive = 5

[dry_run]
enabled = false
tools = []
audit_dry_runs = true
```

## `[advisor]` (consult_advisor tool)

On by default (set `enabled = false` to opt out). When a second, non-rank-1 `claude-sdk` provider is configured, the executor (e.g. Ollama) gets a `consult_advisor` tool. It makes one tool-less frontier call and returns text; the advisor never acts. Arguments pass through the normal PreToolUse hooks (secret redaction), advice is scanned by LeakDetector, and each call is audited. It uses the same Anthropic credential as the `claude-sdk` provider (no separate key). If a call fails for any reason (credits exhausted, 400/402/429, timeout, network, missing credential) the executor is told to proceed without advice; the advisor then rests for 10 minutes, and one audit line records the failure.

```toml
[advisor]
enabled = true               # default; false turns it off
model = "claude-fable-5-2"   # default
max_calls_per_task = 3       # default
max_calls_per_day = 20       # default
```

## `[done_check]` (check before "done", IMPOSSIBLE list)

On by default (#357). Before a task is reported finished, the main (rank-1) model gets the request and the final answer, no tools and one turn, and answers PASS or FAIL. It sees only the request and the answer, so it accepts claimed actions ("sent", "saved") unless the answer says they failed. Only a FAIL goes further:

1. The frontier advisor is asked to confirm, through the `consult_advisor` handler, so its `[advisor]` caps, cooldown, leak scan and audit line apply. Both texts are LeakDetector-redacted first. A PASS from the advisor overrules the small model. No advisor, or none left in budget: the FAIL stands.
2. One revision turn on the same job, with the same capability token, hooks and channel gates, told what was missing and not to repeat actions that already succeeded.
3. Checked again. Still failing: the answer is sent with a one-line note saying it may fall short, and the task goes on the IMPOSSIBLE list.

A check that errors or gives no readable verdict changes nothing. In the CLI, a revision is marked with a line saying the answer above is being replaced, and the shortfall note is printed after the streamed answer. Subagent answers and tasks with images are not checked (the calling task is; the checker can't see images).

The IMPOSSIBLE list lives at `~/.zora/state/impossible.json` (mode 0600, secrets redacted, at most 200 entries). The daemon's daily upkeep, first run 10 minutes after start, reruns open entries when the main provider or its `model` has changed since the last rerun, at most 20 per pass; a long list carries over to the next day's pass until every open entry has been tried on the new model. Reruns run only on the main provider: no routing, failover or retry queue. Reruns are read-only (read and memory-read tools only: no writes, shell, notify or GitHub), never count as the owner's instruction, and are checked the same way as live answers (the advisor is asked only after a main-model FAIL, and its PASS overrules it). An entry that now passes is marked solved with the model that solved it.

```bash
zora-agent impossible list [--open]   # what failed, on which model, whether a later one solved it
zora-agent impossible rerun [--limit N]  # rerun now on the configured main model
```

To try a candidate model, point the main provider's `model` at it and run `zora-agent impossible rerun`.

```toml
[done_check]
enabled = true            # default; false turns off the check and the automatic reruns (`impossible rerun` still works)
revise = true             # default; false sends a failing answer with the note, no revision
rerun_impossible = true   # default; false keeps the list but never reruns it automatically
```

## `[drift]` (goal-drift judge, #394)

Goal drift compares each tool call with the goal the owner gave. Keyword overlap is
only a pre-filter: a call whose words match the goal passes with no model call. A
keyword miss is a suspicion, and in an enforcing mode a model decides by meaning
(so "label this receipt" serves "triage my inbox"). The judge sees only the goal and
the bounded tool call (never web, email or tool-result text), can only clear a
keyword-only flag, and never overrides an expired capsule or a barred category.

```toml
[drift]
judge = "auto"          # "auto" (default: Jev, else Ollama) | "ollama" | "typesafe" | "off"
judge_model = "..."     # optional /v1/systemone decision model; default nemotron-3.5-decision:8b-nvfp4 (not the chat model)
```

**`auto` (default).** Uses Jev (TypeSafe System One), a small model built for a 0-4
relevance score, when the OneCLI gateway is present and `[network]` allows
`api.typesafe.ai`; if Jev times out or answers badly, that call falls through to the
Ollama judge. With no gateway, or the host not allowed, it is the Ollama judge as before.
Explicit `ollama`, `typesafe` and `off` never fall back to another backend. Egress: in
`auto`/`typesafe`, the goal and up to 600 characters of the rendered call go to
`api.typesafe.ai` through the gateway (metered), and only when the judge is consulted.

**Default mode.** If `drift_blocking_mode` is not set in policy.toml: `strict` when a
judge is reachable at boot, otherwise `advisory` with one startup warning (keyword-only
enforcement is what used to block Gmail triage). An explicit `drift_blocking_mode`
always wins. The judge is called only when its answer changes the outcome (strict or
paranoid mode about to deny a destructive/unknown call, or about to ask a human);
never in advisory mode. If the judge times out or answers badly, it is retried once;
then the keyword verdict stands, so an outage is never "allow everything". Each judged
call is written to the audit log (`goal_drift`, `judged: true`, score; no arguments).

### Gmail triage and Jev (#399)

A routine created with `read_gmail` / `label_gmail` (`reads_gmail` / `labels_gmail` in its TOML) gets
`classify_mail` in its tool scope. It sends threads (up to 20 per call) to TypeSafe's Jev model and gets one
label per thread from a fixed set: `needs_reply`, `fyi`, `newsletter`, `receipt`, `promo_or_spam`.
**What leaves the machine, through the OneCLI gateway to `api.typesafe.ai` (metered):** per thread only the
sender (120 chars), subject (200) and a snippet (300). Never a body, an attachment, a header or the thread id.
The tool builds that state itself, so a routine cannot send more, and `typesafe_judge` (any state) is not in a
triage routine's scope. With no gateway, a `policy.toml [network]` deny, or a Jev error, the tool says it is
unavailable and the run classifies the threads itself, as before; the run never fails because of it.
