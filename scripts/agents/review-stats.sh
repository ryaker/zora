#!/usr/bin/env bash
# Review-loop health numbers for REVIEW.md "Measure the review loop".
# Usage: scripts/agents/review-stats.sh [N]   (last N merged PRs, default 40)
# Rounds = number of "CHANGES REQUESTED:" verdict comments + 1. Read-only (gh).
set -euo pipefail
N="${1:-40}"
GH_TOKEN="${GH_TOKEN:-onecli-managed}" gh pr list --state merged --limit "$N" \
  --json number,comments,reviews --jq '
  map({n: .number,
       cr: ([(.comments[]?.body), (.reviews[]?.body)]
            | map(select(. != null and startswith("CHANGES REQUESTED:"))) | length)})
  | . as $p
  | ($p | length) as $t
  | ($p | map(select(.cr == 0)) | length) as $one
  | ($p | map(.cr + 1) | add) as $rounds
  | "PRs: \($t)",
    "Passed in one round: \($one) (\(if $t>0 then ($one*100/$t|floor) else 0 end)%)",
    "Mean rounds to pass: \(if $t>0 then ($rounds/$t*100|floor/100) else 0 end)",
    "Longest loops: \($p | sort_by(-.cr) | .[0:5] | map("#\(.n)=\(.cr+1)") | join(" "))"'
