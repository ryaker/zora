# Shell confinement today (spike, #290)

Status as of Nov 28, 2026. Read from source on `main`; nothing here was run
against a live daemon. Origin: research entry "DeepSeek Harness" in
`research/LOG.md` (#193), which treats the sandbox as a swappable slot that
wraps argv before spawn.

## Finding

**Zora does not confine shell commands at the OS level.** `grep -rni sandbox src`
matches one comment (`src/orchestrator/orchestrator.ts`, #219, about SDK
settings being silently dropped). There is no bubblewrap, `sandbox-exec`,
container, seccomp, chroot or user-namespace use anywhere in `src/`.

What stands between a model's `Bash` call and the shell is policy, not isolation:

1. PreToolUse hooks (`ShellSafetyHook`, `SensitiveFileGuardHook`, `RateLimitHook`:
   60 shell calls per minute) and `canUseTool` (PolicyEngine path/command checks
   via `src/security/shell-validator.ts`, capability tokens, channel allowlists).
2. For the Ollama provider, the tool itself: `Bash` in
   `src/tools/local-builtin-tools.ts` runs `spawn('bash', ['-c', command], { cwd, signal, timeout })`.
   It passes no `env` option, so the child inherits the daemon's full environment.
   `cwd` is only a starting directory; the command can `cd` or use absolute paths.
3. For the `claude-sdk` provider, the SDK's own Bash tool runs the command. Zora
   passes `cwd` and hooks; I found no SDK sandbox option set in `src/providers/claude-provider.ts`.
   Whether the SDK offers one and what it covers was not verified here.

So a command that passes validation runs with the daemon user's full file, network
and process access. Validation is string parsing (`shellTokenize`, command
splitting); it can be wrong for forms it does not model. A confinement layer
would make a validator miss non-fatal.

## What a wrapper would add

A wrapper rewrites `bash -c <cmd>` into `<sandbox> … bash -c <cmd>` before spawn.

| Option | Platform | Adds | Costs |
|---|---|---|---|
| `bubblewrap` (`bwrap`) | Linux | read-only root, writable workspace only, optional no-network, PID/IPC namespaces | extra dependency; needs unprivileged user namespaces |
| `sandbox-exec` (Seatbelt) | macOS | file and network deny profiles | deprecated by Apple but still shipped; profile maintenance |
| Container per job | both | strongest isolation | Docker/Podman requirement; slower start; heavy for a local personal agent |
| Env scrub only | both | child no longer inherits secrets-bearing env vars | no file or network confinement |

The target machine for the agent setup is macOS, so Seatbelt is the relevant
local option, with `bwrap` for Linux hosts.

## Smallest useful steps (each separable)

1. **Env allowlist for the Ollama `Bash` child** (S). Pass an explicit `env`
   containing `PATH`, `HOME`, `LANG`, `TERM` and nothing else. This only removes
   access. Test: a child run with a canary variable set in the daemon cannot read it.
2. **Workspace-bound file profile behind a config flag, default off** (M). One
   wrapper function used by `local-builtin-tools.ts`, and by the SDK path if the
   SDK exposes a hook for it. Needs a decision on which paths stay writable.
3. **Network-deny by default for shell, with explicit grant** (M). Overlaps the
   per-job grants in #233; design it there.

Every step restricts. None loosens authorization, so none needs Richard on that
ground alone; step 3 changes what shell jobs can do, so confirm scope in review.

## Not covered

- Whether the SDK's own sandbox settings can be driven from Zora (needs a read of
  the SDK docs per the API Documentation Rule).
- Windows.
- File tools (`Read`/`Write`/`Edit`): they are path-checked by the policy and run
  inside the daemon process, so a wrapper around spawn does not confine them.
