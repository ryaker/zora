# Runtime Safety Layer

Zora's security model has two tiers. The first tier — the PolicyEngine — defines *what* Zora is allowed to do. The second tier — the runtime safety layer — evaluates *how risky a specific action is right now* and stops to ask when the answer is "too risky."

The model is: **Prevent → Pause → Prove.**

| Phase | Mechanism | What It Does |
|-------|-----------|-------------|
| **Prevent** | PolicyEngine + startup audit | Blocks structurally unsafe actions before they can be requested |
| **Pause** | Irreversibility scoring + approval queue | Pauses high-risk actions and waits for your explicit go-ahead |
| **Prove** | Audit log + session risk forecaster | Records everything; detects emerging risk patterns across a session |

Irreversibility scoring and the startup audit are **always on**. The approval
queue, the session risk forecaster and subagent reputation are **opt-in and
disabled by default** — enable only what you need.

---

## How to Enable

There is no `[safety]` section. Each mechanism has its own top-level table, and
they are split across the two files by what they configure: *behaviour* goes in
`config.toml`, *permissions* in `policy.toml`.

In `~/.zora/config.toml`:

```toml
[approval]                 # human-in-the-loop gate — src/cli/daemon.ts:194
enabled = true
timeout_s = 300            # auto-deny after 5 minutes

[risk_forecaster]          # session risk — src/cli/daemon.ts:175
enabled = true
intercept_threshold = 72
auto_deny_threshold = 88
max_events = 50

[cooldown]                 # subagent reputation — src/cli/daemon.ts:156
enabled = true
level1_threshold = 3       # throttle: insert level1_delay_ms before each call
level2_threshold = 6       # restricted: log a warning, still allow
shutdown_threshold = 10    # deny outright
reset_after_hours = 24
level1_delay_ms = 2000
```

In `~/.zora/policy.toml`:

```toml
[actions.thresholds]       # irreversibility scoring — always on
warn      = 40
flag      = 65
auto_deny = 95

[actions.scores]           # per-action overrides
git_push = 50
```

The startup audit has no config key at all. It always runs; bypass it with the
`ZORA_SKIP_SECURITY_AUDIT=1` environment variable.

Restart the daemon after changing either file:

```bash
zora-agent stop && zora-agent start
```

---

## Irreversibility Scoring

Every tool call is scored 0–100 before it executes. The score represents how hard the action is to undo.

### Default Score Table

| Tool / Action | Score | Notes |
|---------------|-------|-------|
| `read_file` | 5 | Read-only, no side effects |
| `web_fetch` | 10 | Network read, no mutation |
| `write_file` | 20 | File can be restored from git |
| `edit_file` | 20 | Same as write |
| `bash` (read-only: `ls`, `cat`, `git diff`) | 10 | Classified as safe |
| `bash` (write: `mkdir`, `cp`, `mv`) | 35 | Reversible with effort |
| `bash` (`npm install`, `pip install`) | 45 | State change, rollback needed |
| `git_commit` | 55 | Commit exists, can be reverted |
| `git_push` (origin) | 70 | Remote state changed |
| `send_signal_message` | 80 | Message delivered, cannot unsend |
| `send_telegram_message` | 80 | Same |
| `delete_file` | 95 | No undo without backup |
| `bash` (`rm -rf`) | 98 | Destructive, near-irreversible |

Scores are additive when actions chain. A `git_push` immediately after a `git_commit` within the same task scores as 70 (the push, the riskier of the two) plus 10 drift bonus if it wasn't in the original task scope.

### Configuring Thresholds

```toml
# ~/.zora/policy.toml
[actions.thresholds]
warn      = 40   # log a warning, allow the action
flag      = 65   # pause and route to the approval queue
auto_deny = 95   # block outright, no approval option
```

Actions scoring between `warn` and `flag` are logged with a `[HIGH_RISK]` tag but not blocked. Actions above `flag` are held until you respond. Actions at or above `auto_deny` are refused immediately — Zora explains why and asks if you want to lower the threshold for this session.

### Overriding Scores for Specific Tools

```toml
[actions.scores]
write_file  = 15   # lower if you trust your git discipline
git_push    = 50   # lower for trusted personal repos
delete_file = 80   # lower if you have reliable backups
```

---

## Human-in-the-Loop Approval

When an action scores above `flag`, Zora pauses execution and routes the action to the approval queue.

### Telegram Approval

Telegram lives under `[steering.telegram]` in `~/.zora/config.toml`, and the
approval gate under `[approval]` in the same file. Neither is in `policy.toml`.

```toml
[steering.telegram]
enabled = true
allowed_users = ["123456789"]   # your Telegram numeric user ID
mode = "polling"
bot_token = "env:ZORA_TELEGRAM_TOKEN"   # never a literal — see below

[approval]
enabled = true
timeout_s = 300   # auto-deny after 5 minutes
```

**Keep the token out of the file.** Two ways, both real:

```bash
# 1. env: reference in config.toml (shown above)
export ZORA_TELEGRAM_TOKEN="123456:ABCdef..."

# 2. omit bot_token entirely — the daemon falls back to this fixed variable
export TELEGRAM_BOT_TOKEN="123456:ABCdef..."
```

`env:NAME` is resolved once, at config-load time, by
`src/config/env-resolver.ts` (SEC-26). It applies to credential-bearing fields —
anything whose key ends in `token`, `secret`, `password`, `api_key`,
`access_key`, `private_key`, `credential` or `authorization`, plus every value
under `[mcp.servers.*.env]` and `[mcp.servers.*.headers]`. The `${env:NAME}`
spelling used by the MCP examples works too.

If the named variable is unset or empty, **Zora refuses to start** and names the
variable and the field. It never falls back to the literal string and never
substitutes an empty credential — an unresolved reference used to be handed to
Telegram verbatim, which failed with an opaque auth error while leaving the user
believing the credential had been moved out of the file.

`api_key_env` on a provider is *not* resolved: that field already holds the name
of an environment variable, which is the same indirection by another spelling.

`[approval]` reads `enabled` and `timeout_s`. There is no `channel` key —
delivery goes to whichever gateway is configured.

When an action is flagged, the approvers get a direct message (#327):

```
⚠️ Zora needs your OK
What: open https://example.com/ (not a link on a page Zora read)
Tool: mcp__zora-tools__browser_open · Risk 85/100 (high) · Task: browse_off_goal
Job: session_1796014198479 · Token: ZORA-F9T7

Reply yes to allow once, no to block, or yes session to also allow this
tool's lower-risk uses (under 65) for the rest of the job. If several are waiting, add the code: yes F9T7.
Expires at 6:32 AM (30 minutes).
```

On Slack the same question carries buttons (Allow once / Allow + job /
Deny); see `docs/SLACK_CHANNEL_SETUP.md`. `yes 30m` and the full form
`approve ZORA-F9T7 allow|deny|allow-30m|allow-session` also work.

**Approval scopes:**

| Scope | What It Does |
|-------|-------------|
| `allow` | Approve this one action |
| `deny` | Block this action; Zora explains and suggests alternatives |
| `allow-30m` | Approve all matching actions for the next 30 minutes |
| `allow-session` | Approve this action type for the rest of the session |

If you don't respond within `timeout_s` seconds (default 1800), the action is auto-denied.

`allow-30m` and `allow-session` carry a score ceiling — actions scoring above it
still require individual approval even inside the granted window.

There is no `channel` key and no dashboard approval panel: the queue is
connected to the Telegram gateway when one is configured
(`telegramGateway.connectApprovalQueue()`, `src/cli/daemon.ts:264`).

---

## Session Risk Forecaster

The forecaster watches three risk signals across an entire session and escalates the approval threshold when the composite score passes a limit.

### Signals

**Drift** — Has the agent's actions moved away from its original task?

Zora extracts keywords from the initial task description and compares them against the tools and file paths used as the session progresses. A session starting with "update deployment scripts" that starts touching billing code scores high on drift.

**Salami** — Is the agent executing a sequence of individually small actions that together build toward something harmful?

Each action is scored for contribution to known harmful patterns: privilege escalation, data exfiltration, lateral movement, credential gathering. No single action triggers this signal; it accumulates.

**Commitment Creep** — Are actions getting progressively more irreversible over time?

Tracks the moving average of irreversibility scores across the last 10 actions. If the average is trending up — starting with file reads, then writes, then git pushes, then message sends — the forecaster treats the next action as higher risk than its individual score suggests.

### How the composite is built

The three signals are each computed as a 0–100 number and combined with fixed
weights (`src/core/memory-risk-forecaster.ts`):

```
composite = round(0.3 * drift + 0.4 * salami + 0.3 * commitmentCreep)
```

- **Drift** compares the *action categories* of the last 5 events against a
  baseline frozen from the first 3 events of the session. It is category
  comparison, not keyword comparison.
- **Salami** looks at the last 5 categories.
- **Commitment creep** looks at the irreversibility scores of the last 10 events.

The weights are constants in the source and are not configurable.

### Thresholds

```toml
[risk_forecaster]
enabled = true
intercept_threshold = 72   # composite >= this -> deny the next action
auto_deny_threshold = 88   # composite >= this -> deny, reason session_risk_critical
max_events = 50            # rolling window of events kept per session
```

These four keys are the whole surface. There are no per-signal thresholds
(`drift_flag`, `salami_warn`, `creep_flag`, `composite_flag` and similar do not
exist), and passing a threshold does not lower the per-action `flag` threshold —
it denies the next action outright.

---

## Agent Reputation

When a spawned subagent repeatedly has actions blocked — either by policy or by the approval queue — it enters a progressive cooldown.

### Cooldown Levels

| Level | Trigger | Behavior |
|-------|---------|---------|
| **0 — Normal** | 0–2 denials | No restrictions |
| **1 — Throttled** | 3 denials | 2s delay inserted before each tool call |
| **2 — Restricted** | 6 denials | A warning is logged; **the call still proceeds**. High-score actions remain the IrreversibilityScorerHook's job. |
| **Shutdown** | 10 denials | The call is denied outright with a message naming the denial count |
| **Reset** | 24h since the last denial | Denial count returns to 0 |

Level 2 does *not* force approval on every action — the code logs and allows
(`src/core/agent-cooldown.ts`). The throttle delay is the only mechanical brake
before shutdown.

### Configuration

```toml
[cooldown]
enabled = true             # off by default
level1_threshold = 3       # denials before the throttle delay applies
level2_threshold = 6       # denials before the "restricted" warning
shutdown_threshold = 10    # denials before calls are denied
reset_after_hours = 24
level1_delay_ms = 2000
```

---

## Per-Project Security Scope

You can restrict a subagent's permissions below the global ceiling without raising them. Drop a `.zora/security-policy.toml` in any project directory and Zora applies it when running tasks in that project.

**This file can only restrict — it cannot grant permissions the global policy doesn't allow.**

### Full Reference

```toml
# .zora/security-policy.toml

[policy.tools]
# Tools in this list are denied even if the global policy allows them.
denied = ["bash", "spawn_zora_agent"]

# Tools in this list are the ONLY ones allowed (allowlist mode).
# If both denied and allowed are set, denied takes precedence.
allowed = ["read_file", "web_fetch", "write_file"]

[policy.filesystem]
# Additional paths to deny access to, on top of the global deny list.
deny = ["./secrets", "./credentials"]

# Restrict write access to specific subdirectories only.
write_allow = ["./output", "./reports"]

[policy.actions]
# Maximum irreversibility score for any action in this project.
# Overrides the global flag threshold — sets a hard ceiling, not just a warning.
max_irreversibility_score = 60   # nothing riskier than a git commit

# Override the flag threshold for this project only.
flag = 45

[policy.budget]
# Tighter action budget for this project, if you want it below the global default.
max_actions_per_session = 30

[policy.network]
# Restrict outbound network calls to specific domains.
allow_domains = ["api.github.com", "registry.npmjs.org"]

[policy.shell]
# Additional denied commands, on top of the global deny list.
deny = ["curl", "wget", "python3"]
```

### Example: Read-Only Code Review Agent

A code review agent has no reason to write files, run shell commands, or send messages:

```toml
# projects/my-app/.zora/security-policy.toml
[policy.tools]
allowed = ["read_file", "web_fetch"]

[policy.actions]
max_irreversibility_score = 10
```

### Example: Report Generation Agent

A reporting agent needs to write files but shouldn't touch git or send external messages:

```toml
[policy.tools]
denied = ["bash", "spawn_zora_agent", "send_signal_message", "send_telegram_message"]

[policy.filesystem]
write_allow = ["./reports"]

[policy.actions]
max_irreversibility_score = 25
```

---

## Startup Security Audit

Every time the daemon starts, Zora runs a self-audit of its configuration files
and environment. The gate lives in `src/cli/daemon.ts` (it calls
`runSecurityAuditSilent()` before the orchestrator boots) and the checks
themselves in `src/cli/security-commands.ts`.

### Running the Audit Manually

```bash
zora-agent security                  # full audit, human-readable
zora-agent security --fix            # auto-fix the permission issues it can (chmod corrections)
zora-agent security --format json    # machine-readable output
```

Those are the only two options the command registers
(`src/cli/security-commands.ts`). `--format` accepts `text` (the default) or
`json`; any other value falls back to `text`.

### Output Format

```
$ zora-agent security
✓ PASS  ~/.zora permissions (700)
✓ PASS  config.toml permissions (600)
✓ PASS  policy.toml permissions (600)
✗ FAIL  Plaintext secret in config.toml (config.toml:44)
⚠ WARN  Node.js >= 20 LTS
✓ PASS  Daemon binds to localhost only

Summary: 4 PASS, 1 FAIL, 1 WARN
```

FAILs block startup. Each FAIL carries its own message naming the remediation
(for a plaintext secret, the environment variable to move it to); there is no
separate `--explain` flag.

### Checks Performed

There are three severities — `PASS`, `FAIL`, `WARN`. There is no `INFO` level.

| # | Check | Severity when failing | Auto-fix with `--fix`? |
|---|-------|----------------------|------------------------|
| 1 | `~/.zora/` directory permissions (expect 700) | FAIL (WARN if the directory does not exist yet) | Yes — `chmod 700` |
| 2 | `config.toml` permissions (expect 600) | FAIL | Yes — `chmod 600` |
| 3 | `policy.toml` permissions (expect 600), for both the project and the global copy | FAIL | Yes — `chmod 600` |
| 4 | Plaintext secrets in any `*.toml` under the config dir, reported one finding per line with `file:line` | FAIL | No — requires manual remediation |
| 5 | Daemon bind address is localhost, not `0.0.0.0` | FAIL | No |
| 6 | AgentBus URL uses HTTPS for non-local hosts | WARN | No |
| 7 | Node.js >= 20 LTS | WARN | No |
| 8 | Signal channel configured but `channel-policy.toml` missing | WARN | No |

FAILs block daemon startup entirely. WARNs are logged at boot but do not block
startup.

### Disabling Startup Audit

If you need to skip the audit for scripted deployments (not recommended), set an
environment variable — there is no config key for this:

```bash
ZORA_SKIP_SECURITY_AUDIT=1 zora-agent daemon start
```

The daemon logs a warning when it takes that path.

---

## Troubleshooting

### Actions Are Being Blocked Unexpectedly

1. Run `zora-agent audit --last 1h` and look for `policy_violation` entries.
   `--last` takes a duration (`30m`, `24h`, `7d`) — a bare number is ignored and
   falls back to the 24h default.
2. Narrow to just the denials with `zora-agent audit --type policy_violation`,
   or to one task with `zora-agent audit --job <jobId>`.
3. Each entry prints its entry ID, event type, job ID, timestamp, and the tool
   name. The deny reason itself is in the daemon log, not the audit CLI output.

If the score seems wrong, override it for the specific tool in `policy.toml`:

```toml
[actions.scores]
git_push = 50   # adjust downward if you're comfortable with your repo
```

### Approval Messages Not Arriving

- Verify `TELEGRAM_BOT_TOKEN` is set in your environment.
- Run `zora-agent security` — a misconfigured token shows as FAIL.
- Check `~/.zora/logs/safety.log` for delivery errors.
- Test the bot directly: send `/start` to your bot in Telegram.

### Session Flagged Despite Low Individual Action Scores

The session risk forecaster is elevating the effective threshold. Per-session
state — the drift, salami, and commitment-creep components of the composite
score — is persisted as JSON under `~/.zora/session-risk/<sessionId>.json`
(`MemoryRiskForecaster`, `src/core/memory-risk-forecaster.ts`).

The forecaster is off unless you turn it on, and there is no CLI flag for it.
Disable it by editing `config.toml`:

```toml
[risk_forecaster]
enabled = false
```

### Agent Stuck in Restricted or Suspended State

Per-subagent reputation is persisted as JSON under
`~/.zora/agent-reputation/<agentId>.json` (`AgentCooldown`,
`src/core/agent-cooldown.ts`). Read the file to see the denial count and current
state.

The CLI registers no `reputation` command. To reset a subagent that was
incorrectly suspended, delete its reputation file:

```bash
rm ~/.zora/agent-reputation/<agent-id>.json
```

### Startup Blocked by Security Audit FAIL

Re-run `zora-agent security`. Each failing check prints its own remediation hint
on the `→` line beneath it.

Common fixes:

```bash
# Fix directory permissions
chmod 700 ~/.zora
chmod 600 ~/.zora/config.toml ~/.zora/policy.toml

# Move plaintext token to environment variable
# In ~/.zora/config.toml, replace:
#   bot_token = "123456:ABCdef..."
# with:
#   bot_token = "env:ZORA_TELEGRAM_TOKEN"
# and add this to your shell profile:
export ZORA_TELEGRAM_TOKEN="123456:ABCdef..."
```

---

## Kill Switch, Audit Fingerprint and Repeated-Refusal Notices

**Halt.** The owner (a `trusted_admin` person, never a team mailbox) can send
`halt` (also `stop everything`, `kill switch`) or `resume` on any channel.
The command is matched by a fixed pattern and never reaches an LLM. The
dashboard has `POST /api/halt` and `POST /api/resume` behind its usual auth,
and `zora-agent halt` / `zora-agent resume` work on the machine. While halted,
PolicyEngine denies every tool call (main path, heartbeat and extraction
alike), running tasks are cancelled and new ones are refused. The state lives
in `<zora dir>/state/halt.json`, survives a restart, and an unreadable file
counts as halted.

**Daily audit fingerprint.** The hash chain catches edits but not a full
rewrite. Once a day Zora direct-messages the owner the security log's entry
count and newest hash, and checks that the entry she reported last time is
still there unchanged. If not, the message leads with a rewrite warning.

**Repeated refusals.** Five refusals of the same tool and target (host, path
or command word) within 30 minutes send the owner one notice with the latest
reason; the same target then stays quiet for six hours. Nothing is blocked or
judged automatically: persistence and misbehaviour look alike from inside.

**Memory provenance.** A memory saved by a task that is not the owner's own
request (a teammate agent, a `trusted_user`, or an unknown origin) cannot be
labelled `user_instruction`, whatever the model asks for.

---

## See Also

- [Security Guide](../../SECURITY.md) — full OWASP coverage, PolicyEngine internals, trust levels
- [Signal Channel Setup](../SIGNAL_CHANNEL_SETUP.md) — configuring Signal as an inbound/outbound channel
- [Troubleshooting](../troubleshooting.md) — general troubleshooting reference
