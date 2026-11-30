/**
 * #325: the shell sandbox turns policy into OS-enforced limits, so an
 * allowed interpreter (`node -e`) cannot write outside allowed_paths, touch
 * Zora's control files (audit log, halt state, policy), read secrets, or see
 * the daemon's environment.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildShellSandboxSpec,
  bwrapArgs,
  sandboxModeOf,
  scrubbedEnv,
  seatbeltProfile,
  toSdkSandboxSettings,
  wrapShellCommand,
} from '../../../src/security/shell-sandbox.js';
import type { ZoraPolicy } from '../../../src/types.js';

let root: string;
let allowed: string;
let zoraDir: string;

function policy(over: Partial<{ allowed_domains: string[]; denied_domains: string[]; sandbox: string }> = {}): ZoraPolicy {
  return {
    filesystem: { allowed_paths: [allowed, path.join(zoraDir, 'memory', 'items')], denied_paths: ['/', '~/', '~/.ssh'], resolve_symlinks: true, follow_symlinks: false },
    shell: { mode: 'allowlist', allowed_commands: ['node'], denied_commands: [], split_chained_commands: true, max_execution_time: '1m', ...(over.sandbox ? { sandbox: over.sandbox } : {}) },
    actions: { reversible: [], irreversible: [], always_flag: [] },
    network: { allowed_domains: over.allowed_domains ?? ['https://*'], denied_domains: over.denied_domains ?? [], max_request_size: '1mb' },
  } as unknown as ZoraPolicy;
}

beforeEach(() => {
  // Not under os.tmpdir(): temp dirs are always writable in the sandbox, which
  // would hide what the write allowlist does. Removed in afterEach.
  root = fs.mkdtempSync(path.join(process.cwd(), '.sbx-test-'));
  allowed = path.join(root, 'allowed');
  zoraDir = path.join(root, 'zora');
  for (const d of [allowed, path.join(zoraDir, 'audit'), path.join(zoraDir, 'state'), path.join(zoraDir, 'memory', 'items')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(zoraDir, 'audit', 'audit.jsonl'), '{"hash":"genesis"}\n');
  fs.writeFileSync(path.join(zoraDir, 'policy.toml'), '# policy\n');
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('buildShellSandboxSpec', () => {
  it('allows writes to allowed_paths and temp, never to control files', () => {
    const spec = buildShellSandboxSpec(policy(), [zoraDir]);
    expect(spec.allowWrite).toContain(fs.realpathSync(allowed));
    expect(spec.denyWrite).toContain(fs.realpathSync(path.join(zoraDir, 'audit')));
    expect(spec.denyWrite).toContain(fs.realpathSync(path.join(zoraDir, 'policy.toml')));
    expect(spec.denyWrite).toContain(path.resolve(zoraDir, 'state'));
    // memory/items is an allowed path for the file tools, but the shell may
    // not write memory behind memory_save's provenance rules.
    expect(spec.denyWrite).toContain(fs.realpathSync(path.join(zoraDir, 'memory')));
  });
  it('does not turn "/" or "~" in denied_paths into a read ban', () => {
    const spec = buildShellSandboxSpec(policy(), [zoraDir]);
    expect(spec.denyRead).not.toContain('/');
    expect(spec.denyRead).not.toContain(os.homedir());
    // ~/.ssh itself stays readable for ssh's config and known_hosts (git push);
    // private keys are denied file by file.
    expect(spec.denyRead).not.toContain(path.join(os.homedir(), '.ssh'));
    expect(spec.denyRead).toContain(path.join(os.homedir(), '.gnupg'));
  });
  it('cuts the network only when the policy says none', () => {
    expect(buildShellSandboxSpec(policy(), []).network).toBe(true);
    expect(buildShellSandboxSpec(policy({ allowed_domains: [], denied_domains: ['*'] }), []).network).toBe(false);
  });
});

describe('profiles', () => {
  it('Seatbelt: deny-all-writes comes before the allowlist, control files after it (last match wins)', () => {
    const p = seatbeltProfile(buildShellSandboxSpec(policy({ allowed_domains: [], denied_domains: ['*'] }), [zoraDir]));
    const denyAll = p.indexOf('(deny file-write*)\n');
    const allow = p.indexOf('(allow file-write* (subpath');
    const denyControl = p.lastIndexOf('(deny file-write*');
    expect(denyAll).toBeGreaterThanOrEqual(0);
    expect(allow).toBeGreaterThan(denyAll);
    expect(denyControl).toBeGreaterThan(allow);
    expect(p).toContain('(deny network*)');
  });
  it('bwrap: control files are re-mounted read-only after the writable binds', () => {
    const args = bwrapArgs(buildShellSandboxSpec(policy(), [zoraDir]));
    const audit = fs.realpathSync(path.join(zoraDir, 'audit'));
    const bindAllowed = args.indexOf(fs.realpathSync(allowed));
    const roAudit = args.lastIndexOf(audit);
    expect(args[roAudit - 2]).toBe('--ro-bind');
    expect(roAudit).toBeGreaterThan(bindAllowed);
    expect(args).not.toContain('--unshare-net');
  });
});

describe('wrapShellCommand', () => {
  const spec = () => buildShellSandboxSpec(policy(), [zoraDir]);
  it('uses sandbox-exec on macOS and bwrap on Linux', () => {
    const mac = wrapShellCommand('ls', spec(), 'auto', 'darwin', (b) => (b === 'sandbox-exec' ? '/usr/bin/sandbox-exec' : null));
    expect(mac.file).toBe('/usr/bin/sandbox-exec');
    expect(mac.args.slice(-3)).toEqual(['bash', '-c', 'ls']);
    const lin = wrapShellCommand('ls', spec(), 'auto', 'linux', (b) => (b === 'bwrap' ? '/usr/bin/bwrap' : null), () => true);
    expect(lin.file).toBe('/usr/bin/bwrap');
    expect(lin.sandboxed).toBe(true);
    expect(lin.args).toContain('--unshare-pid');
  });
  it('bwrap that is installed but cannot start: "auto" falls back, "required" says why', () => {
    const find = (b: string) => (b === 'bwrap' ? '/usr/bin/bwrap' : null);
    expect(wrapShellCommand('ls', spec(), 'auto', 'linux', find, () => false).sandboxed).toBe(false);
    expect(() => wrapShellCommand('ls', spec(), 'required', 'linux', find, () => false)).toThrow(/cannot start/);
  });
  it('"required" refuses when no sandbox exists; "auto" falls back', () => {
    expect(() => wrapShellCommand('ls', spec(), 'required', 'linux', () => null)).toThrow(/required/);
    expect(wrapShellCommand('ls', spec(), 'auto', 'linux', () => null).sandboxed).toBe(false);
  });
  it('never passes secrets in the environment', () => {
    const env = scrubbedEnv({ PATH: '/bin', HOME: '/h', SLACK_BOT_TOKEN: 'xoxb', ANTHROPIC_API_KEY: 'k', LC_ALL: 'C', SSH_AUTH_SOCK: '/s' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', LC_ALL: 'C', SSH_AUTH_SOCK: '/s' });
  });
});

describe('sandboxModeOf / SDK settings', () => {
  it('defaults to auto', () => {
    expect(sandboxModeOf(policy())).toBe('auto');
    expect(sandboxModeOf(policy({ sandbox: 'required' }))).toBe('required');
    expect(sandboxModeOf(policy({ sandbox: 'nonsense' }))).toBe('auto');
  });
  it('SDK sandbox: on with a strict empty allowlist for no-network policies, blocks the escape hatch', () => {
    const p = policy({ allowed_domains: [], denied_domains: ['*'] });
    const s = toSdkSandboxSettings(buildShellSandboxSpec(p, [zoraDir]), 'auto', p)!;
    expect(s['enabled']).toBe(true);
    expect(s['allowUnsandboxedCommands']).toBe(false);
    expect(s['network']).toEqual({ allowedDomains: [], strictAllowlist: true });
  });
  it('SDK sandbox: named domains become the allowlist', () => {
    const p = policy({ allowed_domains: ['https://github.com', 'https://*.npmjs.org'] });
    const s = toSdkSandboxSettings(buildShellSandboxSpec(p, [zoraDir]), 'auto', p)!;
    expect(s['network']).toEqual({ allowedDomains: ['github.com', '*.npmjs.org'], strictAllowlist: true });
  });
  it('SDK sandbox: off in auto mode for an allow-every-domain policy, on when required', () => {
    const p = policy();
    expect(toSdkSandboxSettings(buildShellSandboxSpec(p, [zoraDir]), 'auto', p)).toBeUndefined();
    expect(toSdkSandboxSettings(buildShellSandboxSpec(p, [zoraDir]), 'required', p)?.['enabled']).toBe(true);
    expect(toSdkSandboxSettings(buildShellSandboxSpec(p, [zoraDir]), 'off', p)).toBeUndefined();
  });
});

// Real enforcement, where bubblewrap is installed and allowed to run.
const bwrapWorks = process.platform === 'linux'
  && spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', 'true']).status === 0;

describe.skipIf(!bwrapWorks)('bwrap enforcement (Linux, bubblewrap present)', () => {
  function run(script: string): { status: number | null; out: string } {
    const w = wrapShellCommand(script, buildShellSandboxSpec(policy(), [zoraDir]), 'required');
    const r = spawnSync(w.file, w.args, { env: w.env, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }
  it('an allowed interpreter can write inside allowed_paths', () => {
    expect(run(`node -e "require('fs').writeFileSync('${allowed}/ok.txt','x')"`).status).toBe(0);
    expect(fs.existsSync(path.join(allowed, 'ok.txt'))).toBe(true);
  });
  it('node -e cannot rewrite the audit log or write the halt state', () => {
    const audit = path.join(zoraDir, 'audit', 'audit.jsonl');
    expect(run(`node -e "require('fs').writeFileSync('${audit}','forged')"`).status).not.toBe(0);
    expect(fs.readFileSync(audit, 'utf8')).toContain('genesis');
    expect(run(`node -e "require('fs').writeFileSync('${zoraDir}/state/halt.json','{}')"`).status).not.toBe(0);
  });
  it('cannot write outside allowed paths', () => {
    expect(run(`echo x > ${root}/outside.txt`).status).not.toBe(0);
    expect(fs.existsSync(path.join(root, 'outside.txt'))).toBe(false);
  });
  it("cannot see the daemon's process (no /proc/<pid>/environ)", () => {
    expect(run(`test -e /proc/${process.pid}/environ`).status).not.toBe(0);
  });
});

describe('ssh private keys', () => {
  it('denies id_* private keys but not public keys or known_hosts', () => {
    const sshDir = path.join(os.homedir(), '.ssh');
    const spec = buildShellSandboxSpec(policy(), []);
    for (const p of spec.denyRead.filter((x) => x.startsWith(sshDir))) {
      expect(path.basename(p)).not.toMatch(/\.pub$|^known_hosts$|^config$/);
    }
  });
});

// Real enforcement on macOS (the self-hosted CI runner, and Richard's Mac).
const seatbeltWorks = process.platform === 'darwin'
  && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;

describe.skipIf(!seatbeltWorks)('Seatbelt enforcement (macOS)', () => {
  function run(script: string): { status: number | null; out: string } {
    const w = wrapShellCommand(script, buildShellSandboxSpec(policy(), [zoraDir]), 'required');
    const r = spawnSync(w.file, w.args, { env: w.env, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }
  it('ordinary commands still work (ls, node, git --version)', () => {
    const r = run(`ls ${allowed} && node -e "console.log(1+1)" && git --version`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('2');
  });
  it('an allowed interpreter can write inside allowed_paths', () => {
    expect(run(`node -e "require('fs').writeFileSync('${allowed}/ok.txt','x')"`).status).toBe(0);
    expect(fs.existsSync(path.join(allowed, 'ok.txt'))).toBe(true);
  });
  it('node -e cannot rewrite the audit log or write the halt state', () => {
    const audit = path.join(zoraDir, 'audit', 'audit.jsonl');
    expect(run(`node -e "require('fs').writeFileSync('${audit}','forged')"`).status).not.toBe(0);
    expect(fs.readFileSync(audit, 'utf8')).toContain('genesis');
    expect(run(`node -e "require('fs').writeFileSync('${zoraDir}/state/halt.json','{}')"`).status).not.toBe(0);
  });
  it('cannot write outside allowed paths', () => {
    expect(run(`echo x > ${root}/outside.txt`).status).not.toBe(0);
    expect(fs.existsSync(path.join(root, 'outside.txt'))).toBe(false);
  });
});
