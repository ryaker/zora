/**
 * Shell sandbox (#325) — OS-level isolation for the commands Zora runs.
 *
 * PolicyEngine judges a command line before it runs: is `node` on the
 * allowlist, does the path argument fall inside `allowed_paths`. It cannot see
 * what the command then does. The balanced and power presets allow `node` and
 * `python3`, so `node -e "…"` could write anywhere the user can, read any
 * file, reach any host, rewrite the hash-chained audit log, or clear the halt
 * switch's state file. Policy-level checks are only as strong as the weakest
 * interpreter on the allowlist.
 *
 * This module turns the same policy into kernel-enforced limits on the shell
 * process and everything it spawns:
 *
 *   - writes only inside `allowed_paths` plus temp dirs;
 *   - never to Zora's own control files (audit log, halt state, policy.toml,
 *     config.toml, channel policy, memory store, SOUL.md), even when they sit
 *     inside an allowed path — memory goes through `memory_save`, whose
 *     provenance rules a shell write would skip;
 *   - no reads of `denied_paths` or the credential directories
 *     SensitiveFileGuard already names;
 *   - no network at all when the policy says no network;
 *   - a scrubbed environment, so API keys and bot tokens in the daemon's env
 *     are not one `printenv` away.
 *
 * Mechanisms: `sandbox-exec` (Seatbelt) on macOS, `bwrap` on Linux. The Claude
 * SDK path gets the equivalent through the SDK's own `sandbox` option, built
 * from the same spec by `toSdkSandboxSettings()`.
 *
 * Mode comes from `[shell] sandbox` in policy.toml: "auto" (default) sandboxes
 * when the platform supports it and warns once when it cannot; "required"
 * refuses to run a command it cannot sandbox; "off" disables it.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ZoraPolicy } from '../types.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('shell-sandbox');

export type SandboxMode = 'auto' | 'required' | 'off';

export interface ShellSandboxSpec {
  /** Directories the shell may write (absolute, realpath'd where they exist). */
  allowWrite: string[];
  /** Paths never writable, even inside allowWrite. */
  denyWrite: string[];
  /** Paths never readable. */
  denyRead: string[];
  /** False when the policy forbids all network access. */
  network: boolean;
}

/** Environment variables passed to sandboxed commands. Everything else is dropped. */
export const PASSED_ENV = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TMPDIR', 'TZ',
  'PWD', 'EDITOR', 'PAGER', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR',
  // The ssh-agent socket lets `git push` sign with a key without exposing it.
  'SSH_AUTH_SOCK',
] as const;

/** Credential locations, matching SensitiveFileGuard's directory list. */
const CREDENTIAL_DIRS = ['.gnupg', '.aws', '.azure', '.config/gcloud', '.password-store', 'Library/Keychains', '.docker', '.kube', '.netrc'];

/** Zora's own files a command must never write, relative to a Zora dir. `routines` (#368): a routine TOML carries `grants`, which skip approvals, so a shell write there would mint privilege. */
const CONTROL_ENTRIES = ['audit', 'state', 'policy.toml', 'config.toml', 'config', 'memory', 'agent-reputation', 'routines', 'secrets.enc', 'workspace/SOUL.md'];

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Resolve symlinks for paths that exist (macOS `/tmp` → `/private/tmp`, and a
 * symlinked allowed dir must be named by its target for Seatbelt to match).
 * A path that does not exist yet is resolved through its deepest existing
 * ancestor, so a missing control entry under a symlinked dir gets the same
 * canonical form as the (canonicalized) writable bind that contains it (#368).
 */
function real(p: string): string {
  const abs = path.resolve(p);
  const rest: string[] = [];
  for (let cur = abs; ; cur = path.dirname(cur)) {
    try {
      return path.join(fs.realpathSync(cur), ...rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.unshift(path.basename(cur));
    }
  }
}

function uniq(list: string[]): string[] {
  return [...new Set(list)];
}

export function sandboxModeOf(policy: ZoraPolicy | undefined): SandboxMode {
  const raw: unknown = policy?.shell?.sandbox;
  return raw === 'required' || raw === 'off' ? raw : 'auto';
}

/**
 * Build the sandbox spec from the policy.
 *
 * @param zoraDirs Zora config dirs whose control files must be protected (the
 *   daemon's own, plus `~/.zora` always).
 */
export function buildShellSandboxSpec(policy: ZoraPolicy | undefined, zoraDirs: string[] = []): ShellSandboxSpec {
  const home = os.homedir();
  // #325: ZORA_CONFIG_DIR moves the global config (config-loader.ts), so its
  // control files are protected too, whichever entry point built the spec.
  const envDir = process.env['ZORA_CONFIG_DIR'];
  const dirs = uniq([...zoraDirs, path.join(home, '.zora'), ...(envDir ? [envDir] : [])]
    .map((d) => path.resolve(expandHome(d))));

  const allowed = (policy?.filesystem?.allowed_paths ?? []).map(expandHome);
  const tmp = uniq([os.tmpdir(), '/tmp', '/var/tmp', ...(process.platform === 'darwin' ? ['/private/var/folders'] : [])]);
  // Package-manager and tool caches: npm, pip, pnpm and friends fail outright
  // when they cannot write their cache, and nothing in them is Zora's.
  const caches = ['.npm', '.cache', '.pnpm-store', '.local/share/pnpm', 'Library/Caches'].map((d) => path.join(home, d));
  const allowWrite = uniq([...allowed, ...tmp, ...caches].map(real));

  const denyWrite = uniq(dirs.flatMap((d) => CONTROL_ENTRIES.map((e) => real(path.join(d, e)))));

  // `/` and `~` in denied_paths mean "nothing outside allowed_paths by default"
  // in the presets. As a read ban they would stop every binary from loading;
  // the write allowlist above is what expresses that intent for the shell.
  const deniedPaths = (policy?.filesystem?.denied_paths ?? [])
    .map(expandHome)
    .map((p) => path.resolve(p))
    .filter((p) => p !== '/' && p !== home);
  // ~/.ssh is in every preset's denied_paths, but ssh (and so `git push` over
  // ssh) must read config and known_hosts there. The secret part is the
  // private keys, so the shell is denied those files, not the directory.
  const sshDir = path.join(home, '.ssh');
  const denyRead = uniq([
    ...deniedPaths.filter((p) => p !== sshDir),
    ...sshPrivateKeys(sshDir),
    ...CREDENTIAL_DIRS.map((d) => path.join(home, d)),
    ...dirs.map((d) => path.join(d, 'secrets.enc')),
  ].map(real));

  const net = policy?.network;
  const network = !(net?.denied_domains?.includes('*') && (net.allowed_domains?.length ?? 0) === 0);

  return { allowWrite, denyWrite, denyRead, network };
}

/** Private key files in ~/.ssh: id_* without .pub, and *.pem / *.key. */
function sshPrivateKeys(sshDir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(sshDir);
  } catch {
    return [];
  }
  return names
    .filter((n) => (n.startsWith('id_') && !n.endsWith('.pub')) || n.endsWith('.pem') || n.endsWith('.key'))
    .map((n) => path.join(sshDir, n));
}

/** Escape a path for a Seatbelt string literal. */
function sbString(p: string): string {
  return `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    // Not there yet: treat entries without an extension as directories so a
    // later-created dir is still covered.
    return path.extname(p) === '';
  }
}

function sbFilter(p: string): string {
  return isDir(p) ? `(subpath ${sbString(p)})` : `(literal ${sbString(p)})`;
}

/**
 * Seatbelt profile. In SBPL the last matching rule wins, so the order is:
 * allow everything, deny all writes, re-allow writes to allowed dirs, then
 * deny the control files and secret reads on top.
 */
export function seatbeltProfile(spec: ShellSandboxSpec): string {
  const lines = ['(version 1)', '(allow default)', '(deny file-write*)'];
  // /dev/null, /dev/tty and friends must stay writable or most tools fail.
  lines.push('(allow file-write* (subpath "/dev"))');
  if (spec.allowWrite.length) lines.push(`(allow file-write* ${spec.allowWrite.map(sbFilter).join(' ')})`);
  if (spec.denyWrite.length) lines.push(`(deny file-write* ${spec.denyWrite.map(sbFilter).join(' ')})`);
  if (spec.denyRead.length) lines.push(`(deny file-read* ${spec.denyRead.map(sbFilter).join(' ')})`);
  if (!spec.network) lines.push('(deny network*)', '(allow network* (local unix-socket))');
  return lines.join('\n');
}

/**
 * bubblewrap arguments. Mounts are applied in order, so later ones overlay
 * earlier ones: read-only root, writable allowed dirs, then read-only control
 * files and empty overlays on secret locations. Only existing paths can be
 * mounted, so a control entry that does not exist yet is not protected here
 * if it would sit inside an allowed dir, so directory-like entries inside a
 * writable bind are created here first (see below).
 */
export function bwrapArgs(spec: ShellSandboxSpec): string[] {
  const exists = (p: string) => fs.existsSync(p);
  // --unshare-pid: the fresh /proc then shows only the sandbox's own
  // processes, so a command cannot read the daemon's /proc/<pid>/environ
  // (API keys) or open its files through /proc/<pid>/root.
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent'];
  // Only binds actually emitted count as writable (a missing allowWrite path is skipped).
  const writableBinds = spec.allowWrite.filter(exists);
  for (const p of writableBinds) args.push('--bind', p, p);
  // #368: a missing control directory inside a writable bind cannot be mounted
  // read-only, so a command could create it (e.g. routines/) with content the
  // daemon later trusts. Create it first so the ro-bind below applies, and fail
  // closed if that is impossible. One-shot boot does not create these itself.
  for (const p of spec.denyWrite) {
    if (exists(p) || path.extname(p) !== '') continue;
    // path.relative also handles a root ('/') bind, which a `w + sep` prefix test misses.
    if (!writableBinds.some((w) => { const r = path.relative(w, p); return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r)); })) continue;
    try {
      fs.mkdirSync(p, { recursive: true });
    } catch (err) {
      throw new Error(`Cannot protect ${p} in the shell sandbox (could not create it): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const p of spec.denyWrite.filter(exists)) args.push('--ro-bind', p, p);
  for (const p of spec.denyRead.filter(exists)) {
    if (isDir(p)) args.push('--tmpfs', p);
    else args.push('--ro-bind', '/dev/null', p);
  }
  if (!spec.network) args.push('--unshare-net');
  return args;
}

function onPath(bin: string): string | null {
  for (const dir of (process.env['PATH'] ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* keep looking */ }
  }
  return null;
}

export interface SandboxedCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** False when the command will run without an OS sandbox (mode auto, no mechanism). */
  sandboxed: boolean;
}

let warnedUnavailable = false;

const bwrapProbe = new Map<string, boolean>();

/**
 * bwrap is installed on many hosts where it cannot start: Ubuntu 24.04's
 * AppArmor rule and most containers forbid unprivileged user namespaces. Try
 * it once per binary so "auto" falls back with a warning instead of every
 * command failing, and "required" says why. Cached for the process lifetime.
 */
export function bwrapUsable(bin: string): boolean {
  const cached = bwrapProbe.get(bin);
  if (cached !== undefined) return cached;
  let ok = false;
  try {
    const r = spawnSync(bin, ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', 'true'], {
      stdio: 'ignore',
      timeout: 5000,
    });
    ok = r.status === 0;
  } catch { /* not runnable */ }
  if (!ok) log.warn({ bin }, 'bubblewrap is installed but cannot create a sandbox here (user namespaces disabled?)');
  bwrapProbe.set(bin, ok);
  return ok;
}

/** The scrubbed environment every shell command gets, sandbox or not. */
export function scrubbedEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of PASSED_ENV) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  for (const [k, v] of Object.entries(source)) {
    if (k.startsWith('LC_') && v !== undefined) env[k] = v;
  }
  return env;
}

/**
 * Wrap `bash -c <command>` for the current platform.
 *
 * @throws when mode is "required" and no sandbox is available.
 */
export function wrapShellCommand(
  command: string,
  spec: ShellSandboxSpec,
  mode: SandboxMode,
  platform: NodeJS.Platform = process.platform,
  find: (bin: string) => string | null = onPath,
  usable: (bin: string) => boolean = bwrapUsable,
): SandboxedCommand {
  const env = scrubbedEnv();
  if (mode === 'off') return { file: 'bash', args: ['-c', command], env, sandboxed: false };

  if (platform === 'darwin') {
    const sb = find('sandbox-exec') ?? (fs.existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : null);
    if (sb) return { file: sb, args: ['-p', seatbeltProfile(spec), 'bash', '-c', command], env, sandboxed: true };
  } else if (platform === 'linux') {
    const bw = find('bwrap');
    if (bw && usable(bw)) return { file: bw, args: [...bwrapArgs(spec), 'bash', '-c', command], env, sandboxed: true };
  }

  if (mode === 'required') {
    throw new Error(
      'Shell sandbox is required by policy ([shell] sandbox = "required") but none is available on this machine ' +
      `(${platform === 'linux'
        ? 'bubblewrap is not installed, or is installed but cannot start because unprivileged user namespaces are disabled'
        : 'sandbox-exec not found'}).`,
    );
  }
  if (!warnedUnavailable) {
    warnedUnavailable = true;
    log.warn({ platform }, 'No OS sandbox available; shell commands run with policy checks and a scrubbed environment only');
  }
  return { file: 'bash', args: ['-c', command], env, sandboxed: false };
}

/**
 * The same limits for the Claude SDK's built-in Bash tool, in the SDK's
 * `sandbox` option shape. `allowUnsandboxedCommands: false` stops the model
 * from escaping with `dangerouslyDisableSandbox`. In "auto" mode the SDK is
 * told not to fail when its sandbox dependencies are missing; in "required"
 * it fails the query instead.
 */
let warnedSdkOff = false;

export function toSdkSandboxSettings(spec: ShellSandboxSpec, mode: SandboxMode, policy?: ZoraPolicy): Record<string, unknown> | undefined {
  if (mode === 'off') return undefined;
  const allowedDomains = (policy?.network?.allowed_domains ?? [])
    .map((d) => d.replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter((d) => d.length > 0);
  const wildcard = allowedDomains.some((d) => d === '*');
  // The SDK sandbox has no documented "any domain" setting: with no
  // allowedDomains it asks before each new host, which on a daemon nobody is
  // watching means shell network breaks. A policy that allows every domain
  // (the presets' `https://*`) therefore keeps the SDK sandbox off in "auto"
  // mode rather than silently breaking git and npm on the Claude path. The
  // Ollama path (Zora's primary) is unaffected: Seatbelt/bwrap there only
  // cut the network when the policy says none. "required" turns it on anyway.
  if (spec.network && (wildcard || allowedDomains.length === 0) && mode === 'auto') {
    if (!warnedSdkOff) {
      warnedSdkOff = true;
      log.warn(
        'Claude SDK shell sandbox is off: the policy allows every domain, which the SDK sandbox cannot express. ' +
        'Set [shell] sandbox = "required" or list allowed_domains to turn it on.',
      );
    }
    return undefined;
  }
  return {
    enabled: true,
    failIfUnavailable: mode === 'required',
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: false,
    filesystem: {
      allowWrite: spec.allowWrite,
      denyWrite: spec.denyWrite,
      denyRead: spec.denyRead,
    },
    // Domain filtering is enforced by the SDK's proxy. No network → an empty
    // strict allowlist. A wildcard (the presets' `https://*`) leaves the
    // network open, which is what the policy says.
    ...(!spec.network
      ? { network: { allowedDomains: [], strictAllowlist: true } }
      : !wildcard && allowedDomains.length > 0
        ? { network: { allowedDomains, strictAllowlist: true } }
        : {}),
  };
}
