# Zora agent workflow (zora-claude + zora-gpt peers + zora-referee)

Two NanoClaw agents on the M2 Air improve Zora without Richard relaying messages, with a third
agent (Zora Referee, Hermes Agent on an open model) that breaks technical deadlocks on demand.
GitHub is the source of truth; labels are the state machine; NanoClaw `send_message`
is only a nudge.

**The two agents are symmetric peers** (Richard, 2026-12-11). Both take work, write code, open PRs, and review and merge the OTHER agent's PRs. Neither agent only builds and neither only reviews. The agents are named by provider, **Zora Claude** (`zora-claude`) and **Zora GPT** (`zora-gpt`); they were formerly called the architect and the reviewer, which wrongly implied different jobs. Only the model and provider differ. Folder names and agent ids are unchanged, and `docs/agents/architect.md` and `reviewer.md` keep their file names because `.claude/approvals.yml` protects those paths (they are the Zora Claude and Zora GPT prompts). Zora Referee breaks ties.

| Agent | Provider / pool | Default model | Escalation model | Job |
|---|---|---|---|---|
| `zora-claude` | NanoClaw `claude` (Claude Agent SDK) / Anthropic credits | Claude Sonnet 5.5 | Claude Opus 5.5 (planning, ADRs) | Peer: claims work, implements, opens PRs, reviews and merges Zora GPT's PRs |
| `zora-gpt` | NanoClaw `opencode` → OpenAI API / OpenAI credits | openai/gpt-6.3-astra | none | Peer: claims work, implements, opens PRs, reviews and merges Zora Claude's PRs, weekly adversarial audit |
| Zora Referee | Hermes Agent (separate from NanoClaw) → local Ollama → Ollama Cloud credits | `deepseek-v4.1-flash:cloud` | none | On-demand technical tie-breaker; see [referee.md](referee.md) |

## Label state machine

```
agent:todo → agent:in-progress → agent:needs-review → (agent:changes-requested ↺ until converged)
           → agent:approved → CI green → the OTHER agent (not the author) squash-merges → progress note on #184
same disagreement twice in a row → Zora Referee → REFEREE RULING:
   └─ advisory input the reviewing agent weighs → back to the loop (no ruling in 2 wakes → the reviewing agent decides on the merits)
needs-richard   (money, Richard's accounts, or a loosening of security only; see Hard rules)
```

- `agent:todo` — triaged by Richard or proposed by either agent (research and approved proposals file them automatically).
- Either agent claims one issue (see **Claim convention** below), labels it `agent:in-progress` and `owner:<agent>`, and opens a **draft** PR from `agent/<issue>-<slug>` labeled `owner:<agent>` with `Author: zora-<agent>` as the first body line.
- When ready: mark PR ready, label `agent:needs-review`, `send_message` the other agent.
- The other agent (never the author) posts a GitHub review. `agent:changes-requested` or `agent:approved`.
- After CI is green on the self-hosted runner, the reviewing agent squash-merges the approved PR
  (`gh pr merge N --squash --delete-branch`) and posts a two-line summary on the roadmap issue (#184):
  what changed and what's next. Richard does not review routine PRs.
- `needs-richard` PRs are never merged by an agent; Richard decides. Docs-only PRs never carry it and merge on the other agent's approval + green CI.

## Peer roles, ownership and the claim convention

Both agents run the same wake loop (30-minute poll 08:00–22:00 PT, plus a nudge from the other agent). Each wake an agent takes ONE item, in this priority order: (1) merge an approved PR of the other agent's, (2) review a PR of the other agent's, (3) fix one of its own PRs with `agent:changes-requested`, (4) claim the highest-WSJF unblocked `agent:todo` issue.

**Ownership labels.** Every agent PR carries `owner:claude` or `owner:gpt` (the author). A PR with no `owner:` label is treated as Zora Claude's (older PRs). An agent reviews and merges only PRs whose owner is the other agent, and never merges, approves or relabels `agent:approved` on its own PR.

**Claim convention** (so both agents never grab the same issue):
1. Re-read the issue. If it already has `agent:in-progress` or any `owner:*` label, skip it.
2. Swap `agent:todo` → `agent:in-progress`, add `owner:<you>`, and comment `CLAIMED by zora-<you> <UTC time>`.
3. Re-read the issue comments. If the other agent also posted a `CLAIMED` comment, the earlier comment wins; the later claimer removes its own `owner:` label, comments `RELEASED`, restores `agent:todo` only if the winner's labels are missing, and picks another issue.
4. Only then create the branch. To give up a claim you won't finish: comment `RELEASED`, remove `owner:<you>` and `agent:in-progress`, restore `agent:todo`.

**Disagreements** go to the Zora Referee (below); the reviewing agent (the PR's non-author) weighs the ruling and decides on the merits.

**Scheduled rounds** are split only to spread cost: Zora Claude runs the Monday research round and daily planning sync, Zora GPT runs the Friday adversarial audit. Either agent may take any of them when asked, and either may propose ideas, file issues and reply to proposals.

**Wake gates.** The poll gate for each agent (`zora-ops/gate-claude.sh`, `gate-gpt.sh` in NanoClaw) wakes it when any of these exist: an `agent:todo` issue, an `agent:needs-review` PR owned by the other agent, an `agent:approved` PR owned by the other agent, or its own `agent:changes-requested` PR.

## Hard rules (both agents)

1. Never push to `main`. Never force-push. Only the agent that did not author a PR merges it, and only an `agent:approved` PR with green CI that is not `needs-richard`.
2. No fixed cap on open PRs (Richard, 2026-11-27); take the highest-WSJF unblocked item. Stop only for real signals (`agents:paused`, spend ≥100%, a genuine same-disagreement loop). Do not invent new numeric caps. A PR parked awaiting Richard's decision (`needs-richard` and no agent work pending) stays unmerged.
3. No fixed review-round cap. Standing decision by Richard in #zora-agents, 2026-11-23 21:07 PT ("I don't want a single digit number of turns as a boundary. Count of rounds is not a good proxy for stopping an endless argument loop"); it applies repo-wide, not only to #222/#216/#227. Round count is not a stop condition. When the same disagreement
   repeats twice in a row with no new argument or change, escalate to Zora Referee (see below) instead of `needs-richard`.
4. `needs-richard` is only for money, Richard's accounts, a loosening of security, or a PR touching a **human-only area** listed in `REVIEW.md` (auth and credentials, the quarantine screening step, budget and spend rules, and the review rules themselves; Richard, 2026-11-28). Review standards and the verdict format are in `REVIEW.md`. Anything that truly needs him comes with a plain-words explanation and a proposed solution; the Chief of Staff relays it. No bare PR numbers. Docs-only PRs (only `docs/**`, `research/**`, `ops/*.md` or `*.md`, including `docs/agents/`) never get `needs-richard`; they merge on the other agent's approval + green CI, except changes to the rule files named in `REVIEW.md` (`REVIEW.md`, `.claude/approvals.yml`, `.claude/settings*.json`, `.claude/agents/`, the steward skill, and this file, `reviewer.md` and `architect.md`; other skills such as verify are routine). Protected values win over this: a docs-only PR that adds or changes a real credential value gets `needs-richard` (or is closed) regardless of path. `.github/`, `policy.toml` and real secret values stay protected; "secrets" means adding or changing a real credential value, not writing about credentials. `src/security/` changes that only take away permissions go through normal review; only changes that loosen security need Richard. Protected paths (`policy.toml`, `.github/`, loosening `src/security/` changes, real secret values) are never touched without Richard.
5. Before every action, check the pinned **Agent control** issue (#189, canonical even when it has no labels). If it has `agents:paused`, do nothing.
6. Before every action, read `ops/spend.md`. Obey the budget thresholds below. "Not yet measured" there is expected
   (no admin usage keys); treat unmeasured spend as under budget, not a blocker. Provider-side monthly caps enforce spend (assuming each provider cap is a hard limit, not just an alert; Richard to confirm).
7. Every agent-to-agent message ends with an explicit next owner and a stop condition
   ("your turn, reply once, then wait"). No "always reply" loops.
8. Quiet hours: no work 22:00–08:00 America/Los_Angeles.
9. Never print, request, or store API keys. For the NanoClaw agents, keys live only in the OneCLI vault.

## Budget thresholds (per pool, per billing cycle)

| Spent of $200 | Action |
|---|---|
| < 50% | Normal plan |
| ≥ 50% | Post a note in the daily `spend-report` issue; check burn rate vs. days left |
| ≥ 75% | Downshift: Opus → Sonnet, astra → sol; poll every 60 min instead of 30; no research rounds |
| ≥ 90% | Review/fix only on already-open PRs; defer new work to the next cycle (not `needs-richard`) |
| ≥ 100% or hard cap | Label the control issue `agents:paused` and stop |

Cycles: Anthropic credits refresh on the Claude Ultra billing date (10th);
OpenAI credits refresh on the ChatGPT Pro billing date (5th).

## Zora Referee: rulings and escalation

- **Trigger:** the same disagreement repeated twice in a row (no new arguments or changes). Round count alone never triggers it.
- **How:** either agent posts one message in `#zora-agents`:
  `<@U0CLG53F8U9> PR #N, round K: the author says …; the reviewing agent says ….` (the Referee only reacts to that mention).
- **Ruling:** the Referee reads the PR, diff, review threads and checks with `gh`, then posts one PR comment starting
  `REFEREE RULING:` with a verdict, a numbered decision per point, and the next owner. A ruling is **advisory input the
  reviewing agent weighs**, not a binding verdict; there is no GitHub-identity or author check (the Referee token is on Richard's
  account). No ruling can override `agents:paused`, `policy.toml`, protected-path, or CI gates.
- **`needs-richard` is reserved for** money, Richard's accounts, or a loosening of security. A PR that fails to converge after a ruling is decided by the reviewing agent (the PR's non-author) on the merits. CI failing twice for the same reason goes to the Referee first, not Richard: the PR author posts `<@U0CLG53F8U9> PR #N, CI failing twice: <one-line failure cause>` in `#zora-agents`, and the Referee rules on whether the failure is a real defect or an environment problem. Research findings go straight to `agent:todo` unless they involve spend or scope changes.
- The Referee never pushes, merges, approves, or relabels (it never uses `needs-richard`). Details: [referee.md](referee.md).

## `#zora-agents` Slack (personal Yaker workspace)

- Richard chats with the agents in `#zora-agents` (`C0CLEQGCJU9`). NanoClaw's Slack app (bot `@NanoClaw`) is wired to
  zora-claude, which replies to every human message there (no @mention needed); unknown humans need approval.
- zora-gpt has an outbound-only destination (it posts, never answers chat); only one agent answers inbound chat so Richard never gets double replies. That is wiring, not role. Zora Referee is a separate Slack app
  that answers only when @mentioned by Richard or `@NanoClaw`.
- Proactive posts (1–2 lines each, by whichever agent did it): PR opened, PR merged, `needs-richard` blockers, the 08:30 PT
  daily planning summary, and Monday research / Friday audit wrap-ups. Agents stay silent on idle 30-minute polls.
- Bot-to-bot messages: NanoClaw admits other bots' messages only in rooms listed in `SLACK_A2A_ROOMS` (NanoClaw's
  `slack-a2a-rooms` skill), capped at `SLACK_A2A_MAX_HOPS=6` consecutive bot messages until a human speaks. Agents never
  post bare acknowledgements to each other in Slack; decisions live on GitHub.

## Where to follow along

- GitHub Project board: https://github.com/users/ryaker/projects/1 (Todo / In Progress / In Review / Needs Richard / Done).
- Roadmap and merge notes: #184. Agent control: #189. Planning: Discussion #196.

## Research and decisions

See `research/README.md`. Findings → proposal → critique → decision issue (`decision`) that
Richard approves → `agent:todo` work.
