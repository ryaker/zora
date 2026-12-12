# Weekday morning repo update

Scheduled task `weekday-repo-update` (zora-claude), cron `0 8 * * 1-5` PT. Requested by Rich via Chief of Staff, 2026-12-04. Chief of Staff runs a parallel version for about a week, then retires it.

## Repos (priority order)
1. TengoCorp/winflex-app (Tengo first; reviews go to ryaker-tengo)
2. BlockCopy26/bc26-backend, BlockCopy26/bc26-web
3. ryaker/zora

## Report
- Merged since last update
- Red CI on main, with root cause if found
- PRs waiting on Rich's review; new or stuck PRs
- Delivered to Slack #zora-dev-agents: plain words, every PR/run linked, no bare numbers, no "waiting on you". Only real judgment calls, each with a yes/no recommendation.

## CI rule
Find the real root cause. Never delete assertions or bump tolerances/baselines. Report cause, fix, owner, ETA.

## Constraints
Self-hosted runners on Rich's Macs only, no new paid services, protect the M4 Mini's memory.
Zora Claude never merges its own PR and never pushes to main; for repos outside ryaker/zora, fixes go on a branch as a PR for review.
