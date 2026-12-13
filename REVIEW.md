# Zora review standards

How pull requests in ryaker/zora are reviewed and who may merge them. It applies to every
reviewer: Claude (the hourly PR check and `/code-review`), zora-claude and zora-gpt (each reviewing the other's PRs, never its own), and Richard.
`CLAUDE.md` says what the code must be; this file says how a change gets judged and landed.

Rules here come from feedback that repeated on real PRs. Add a rule when the same comment
comes up on two PRs; delete a rule when it stops earning its place. A change to this file is
human-only (see below).

## Verdict format

All agents push and comment as Richard's GitHub account, so GitHub refuses formal
Approve / Request changes reviews. Post the verdict as a PR comment whose first word is the
verdict:

- `APPROVED:` the PR may merge once CI is green and it touches no human-only area.
- `CHANGES REQUESTED:` followed by numbered findings, each with a `file:line` citation.

Label each finding with one severity, matching the Claude Code Review markers:

- **Important**: a bug, a security regression, a broken invariant from `CLAUDE.md`, or a
  claim in the PR description that the code does not back up. Blocks merge.
- **Nit**: worth fixing, does not block. Report at most five per review.
- **Pre-existing**: a real bug the PR did not introduce. File an issue, do not block.

A review with no findings still says what was checked (which tests, which paths read), not
just "LGTM".

## What Important means here

Block the merge for any of these:

1. **The security chain is weakened.** `permissionMode` other than `'default'`,
   `bypassPermissions` anywhere in `src/`, enforcement moved back out of the `PreToolUse`
   bridge, a hook that fails open, a second tool-registration path, or a `customTools` SDK
   option. `grep -rn "bypassPermissions" src/` must stay empty.
2. **A security test is weakened** to make a change pass: `tests/security/**`, especially
   `tool-enforcement.test.ts`, or `scripts/security-audit.sh`. Skipped, `.only`, loosened
   assertions and deleted cases all count.
3. **A flag or config value is silently ignored.** If an option cannot take effect (for
   example `--primary ollama` with Ollama not running), the code must say so, not fall back
   quietly. (Repeated on #252.)
4. **A provider capability is assumed, not checked.** `OllamaProvider` sends no tools, so an
   Ollama primary is chat-only. Code or docs that assume tool use on a provider must show
   where that provider passes tools.
5. **The PR description says something the diff does not do,** or repeats a stale
   status ("tokens need provisioning" on #240 when they were in OneCLI). Descriptions are
   read by every later agent; a wrong one propagates.
6. **No test for a behavior change or bug fix.** A bug fix needs a test that fails without
   the fix.

## Always check

- `npm run lint` and `npm run test:unit` pass on the PR head (CI runs both, plus
  `scripts/security-audit.sh` and the E2E scenarios).
- For a change to runtime behavior (CLI, daemon, providers, channels, orchestrator), the
  author or reviewer ran it, following `.claude/skills/verify/SKILL.md`, and says what was run.
- New code comments explain *why* and cite a gap or issue ID, matching the existing style.
- Conventional commit title with the gap or issue ID, e.g. `fix(security): … (SEC-21)`.
- The PR is rebased on current `main` with no conflicts before it is approved.

## Finder, then verifier

Lesson from Anthropic's Code Review (finders propose, verifiers confirm; under 1% of kept
findings were marked wrong). A reviewer's first pass is only a list of candidates.

- Before posting `CHANGES REQUESTED:`, verify each **Important** candidate: reproduce it
  (failing test, command output) or cite the exact code path that makes it true. Drop what
  you cannot verify, or downgrade it to a Nit saying it is unverified.
- For a large or security-sensitive diff, hand the candidates to a fresh subagent (or the
  other agent) to check, without telling it your conclusion. Keep a finding only if it holds.
- Classify each as new (the PR introduced it) or **Pre-existing**. Only new findings block.
- When one finding is a bug, search the rest of the PR (and the files it touches) for the
  same pattern and list every instance in the same review, so the author fixes them in one
  round.

## Later rounds review the change, not the whole PR again

Review loops in Anthropic's data ran to dozens of rounds and drifted from the PR's intent,
mostly re-flagging code that had been there since round 1.

- Round 2 and later: review the commits since your last review, plus whether each earlier
  Important finding is actually fixed. Do not raise new Important findings on code that
  did not change since the round you first read it, unless the fix made it newly reachable.
  Put those in a Pre-existing issue instead.
- Re-read the PR description against the diff each round. If the diff has drifted from the
  stated intent, say so; that is an Important finding (item 5 above).
- This is not a round cap. It only keeps each round about what changed.

## Measure the review loop

Tune these rules one change at a time and keep a change only if the numbers improve.
`scripts/agents/review-stats.sh [N]` prints, for the last N merged PRs: share that passed in
one round, mean rounds to pass, and the longest loops (a baseline of 40 PRs on 2026-12-13:
87% one-round, 1.27 mean rounds, two PRs at 5 rounds).

- **Acted-on share.** For each finding, did the author fix it, reply that it was wrong, or
  let it go? Findings answered "wrong" are the cost of a bad rule; reword or delete it.
- **Incident eval.** When a merged PR is reverted or needs a hotfix, add one line to
  `docs/agents/review-misses.md`: the PR, the bug, and which rule here would have caught it
  (or the new rule to add). Re-check the last few entries when changing this file.

## Do not report

- Formatting and style that `tsc` accepts and nothing else enforces.
- `package-lock.json` diffs that match a `package.json` change.
- `docs/reviews/`, `docs/research/` and `docs/archive/` content (historical record).

## Who may merge

A PR merges when the review verdict is `APPROVED:`, CI is green on the head commit, no
review comment is still waiting on the author, and the PR touches no human-only area.
Claude, zora-claude and zora-gpt may squash-merge such a PR (an agent never merges its own PR) without waiting for Richard
(Richard, 2026-11-28: "I prefer you merge when it's ready to merge and not need me").
When in doubt, leave it unmerged with a comment saying what is unresolved.

## Human-only areas

A PR that touches any of these needs Richard's merge, whatever its review says. Label it
`needs-richard`, explain in plain words what changes and why, and do not merge it.
The same list is in `.claude/approvals.yml` in machine-readable form; keep the two in step.

**Auth and credentials** (decided by Richard, 2026-11-28)
- `src/security/secrets-manager.ts`, `src/security/capability-tokens.ts`
- `src/hooks/built-in/secret-redact.ts`
- `src/cli/secret-commands.ts`
- `src/config/env-resolver.ts`, `src/config/dashboard-token.ts`
- `src/dashboard/auth-middleware.ts`
- `src/orchestrator/auth-monitor.ts`
- `src/channels/webhook-signatures.ts`, `src/channels/channel-identity-registry.ts`
- Any change that adds or changes a real credential value, anywhere. Writing *about*
  credentials in docs is not a credential change.

**The quarantine screening step** (decided by Richard, 2026-11-28)
- `src/channels/quarantine-processor.ts`
- `src/security/patterns.ts` (the injection patterns quarantine and prompt defense share)
- Tests that cover them: `tests/**/quarantine*`

**Budget and spend rules** (decided by Richard, 2026-11-28)
- `src/dashboard/cost-tracker.ts`, `src/hooks/built-in/rate-limit.ts`
- The action and token budget in `src/security/policy-engine.ts` (the budget methods and
  `BudgetPolicy` in `src/types.ts`). This is a review rule, not a path gate: the rest of
  `policy-engine.ts` is routine enforcement code that many PRs touch.
- `scripts/agents/usage-check.sh`
- The budget table in `ops/spend.md` and the "Budget thresholds" section of
  `docs/agents/WORKFLOW.md`. zora-gpt's daily usage rows in `ops/spend.md` are routine.

**Already protected before this file** (`docs/agents/WORKFLOW.md`, hard rule 4)
- `.github/**`, every `policy.toml` and `src/templates/security-policy.toml.template`
- Any `src/security/` change that loosens security. Changes that only take permissions away
  go through normal review.

**The rules themselves**
- `REVIEW.md`; under `.claude/`, the approvals policy and any classifiers, `settings*.json`
  permissions, agent definitions in `.claude/agents/`, and the steward skill; and `docs/agents/WORKFLOW.md`, `reviewer.md` and
  `architect.md`, which hold the merge and `needs-richard` rules. An agent must not be able
  to rewrite its own gate. This narrows WORKFLOW.md's "docs-only PRs never get
  `needs-richard`" for these files only.

## Escalation

- Same disagreement twice in a row with nothing new: Zora Referee, per
  `docs/agents/WORKFLOW.md`. Its ruling is advisory and cannot lift a human-only gate.
- `needs-richard` is for the human-only areas above, money, and Richard's accounts. It comes
  with a plain-words explanation and a proposed answer, never a bare PR number.
