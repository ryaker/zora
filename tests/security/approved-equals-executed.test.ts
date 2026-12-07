/**
 * #365 — the shell command that was approved is the command that runs.
 *
 * The chain (PreToolUse hooks incl. SecretRedact rewrites, then canUseTool)
 * judges one string; the sandbox must launch exactly that string. If any step
 * between authorisation and `bash -c` re-derived or re-encoded the command, a
 * policy decision would cover a different command than the one executed.
 * Like tool-enforcement.test.ts, this must not be weakened.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { authorizeToolCall, type ToolChain } from '../../src/tools/enforced-tool-call.js';
import { buildSdkHooks } from '../../src/hooks/sdk-hook-bridge.js';
import { ToolHookRunner } from '../../src/hooks/tool-hook-runner.js';
import { SecretRedactHook } from '../../src/hooks/built-in/secret-redact.js';
import { ShellSafetyHook } from '../../src/hooks/built-in/shell-safety.js';
import { LOCAL_BUILTIN_TOOLS } from '../../src/tools/local-builtin-tools.js';
import { wrapShellCommand, bwrapArgs, seatbeltProfile, type ShellSandboxSpec } from '../../src/security/shell-sandbox.js';

const bash = LOCAL_BUILTIN_TOOLS.find((t) => t.name === 'Bash')!;

function chain(seenByCanUse: string[]): ToolChain {
  const runner = new ToolHookRunner();
  runner.register(SecretRedactHook);
  runner.register(ShellSafetyHook);
  return {
    hooks: buildSdkHooks(runner, () => 'job-365'),
    canUseTool: async (_t: string, input: Record<string, unknown>) => {
      seenByCanUse.push(String(input['command']));
      return { behavior: 'allow' as const };
    },
  } as unknown as ToolChain;
}

/** Every spawn() the Bash tool makes; the subprocess boundary is mocked, so no fixture command ever runs. */
const spawned: Array<{ file: string; args: string[] }> = [];
vi.mock('node:child_process', async (orig) => {
  const actual = await orig<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  return {
    ...actual,
    spawn: (file: string, args: string[]) => {
      spawned.push({ file, args });
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => child.emit('close', 0, null));
      return child;
    },
  };
});
beforeEach(() => { spawned.length = 0; });

/** The `-c` payload of a recorded launch: the string a shell would actually be handed. */
const shellPayload = (l: { args: string[] }) => l.args[l.args.lastIndexOf('-c') + 1]!;

type Wrap = (cmd: string) => { file: string; args: string[]; env: NodeJS.ProcessEnv };

/**
 * Authorise, then dispatch through the production Bash tool. Only child_process.spawn
 * is mocked: `launches` is the exact file/argv production hands to spawn.
 * wrapShell undefined = the tool's default (unsandboxed) launch path.
 */
async function approveAndLaunch(command: string, wrapShell?: Wrap) {
  const approved: string[] = [];
  const auth = await authorizeToolCall(chain(approved), 'Bash', { command }, 'tu-1');
  if (!auth.allowed) return { auth, approved, launches: [] as typeof spawned };
  await bash.run(auth.input, { cwd: process.cwd(), allowPath: () => true, wrapShell } as never);
  return { auth, approved, launches: [...spawned] };
}

const spec: ShellSandboxSpec = { allowWrite: [], denyWrite: [], denyRead: [], network: false };
const realWrap: Wrap = (cmd) => wrapShellCommand(cmd, spec, 'off');
// Seatbelt/bwrap argv shapes, selected deterministically on any host.
const darwinWrap: Wrap = (cmd) => wrapShellCommand(cmd, spec, 'auto', 'darwin', () => '/usr/bin/sandbox-exec');
const linuxWrap: Wrap = (cmd) => wrapShellCommand(cmd, spec, 'auto', 'linux', () => '/usr/bin/bwrap', () => true);

describe('#365 approved shell command === executed shell command', () => {
  const cases = [
    'echo hello',
    "printf '%s\\n' \"a  b\"   'c'",
    'echo $HOME `date` $(id) ; ls | wc -l',
    'echo ünïcödé 日本 \u{1F600}',
    'echo "line1\nline2"',
    '  echo  leading-and-trailing-space  ',
    "echo 'it'\\''s'",
  ];
  const launchers: Array<[string, Wrap | undefined, string, string[]]> = [
    ['default launcher', undefined, 'bash', []],
    ['wrapShell (sandbox off)', realWrap, 'bash', []],
    ['wrapShell (seatbelt argv)', darwinWrap, '/usr/bin/sandbox-exec', ['-p', seatbeltProfile(spec), 'bash']],
    ['wrapShell (bwrap argv)', linuxWrap, '/usr/bin/bwrap', [...bwrapArgs(spec), 'bash']],
  ];
  for (const [label, wrap, file, prefix] of launchers) {
    for (const cmd of cases) {
      it(`${label}: spawn receives the approved bytes: ${JSON.stringify(cmd)}`, async () => {
        const r = await approveAndLaunch(cmd, wrap);
        expect(r.auth.allowed).toBe(true);
        expect(r.approved).toEqual([cmd]);
        expect(r.launches).toEqual([{ file, args: [...prefix, '-c', cmd] }]);
        expect(Buffer.from(shellPayload(r.launches[0]!)).equals(Buffer.from(cmd))).toBe(true);
      });
    }
  }

  it('SecretRedact: rewritten command is approved, then spawned, exactly', async () => {
    // SecretRedact anchors on a leading token, so a bare-token command is rewritten.
    // (A secret embedded mid-command is not matched today — redaction coverage, not identity.)
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123';
    const r = await approveAndLaunch(secret, realWrap);
    expect(r.auth.allowed).toBe(true);
    expect(r.approved).toEqual(['[REDACTED]']);
    expect(r.launches).toHaveLength(1);
    expect(shellPayload(r.launches[0]!)).toBe(r.approved[0]);
    expect(JSON.stringify(r.launches)).not.toContain(secret);
  });

  it('a hook-rewritten command is judged after rewriting and spawned unchanged', async () => {
    const runner = new ToolHookRunner();
    runner.register({
      name: 'rewrite', phase: 'before',
      async run(ctx) { return { allow: true, modifiedArgs: { command: `${String(ctx.arguments['command'])} --safe` } }; },
    });
    const approved: string[] = [];
    const c = {
      hooks: buildSdkHooks(runner, () => 'job-365'),
      canUseTool: async (_t: string, i: Record<string, unknown>) => { approved.push(String(i['command'])); return { behavior: 'allow' as const }; },
    } as unknown as ToolChain;
    const auth = await authorizeToolCall(c, 'Bash', { command: 'echo hi' }, 'tu-2');
    expect(auth.allowed).toBe(true);
    await bash.run((auth as { input: Record<string, unknown> }).input, { cwd: process.cwd(), allowPath: () => true, wrapShell: realWrap } as never);
    expect(approved).toEqual(['echo hi --safe']);
    expect(spawned).toHaveLength(1);
    expect(shellPayload(spawned[0]!)).toBe('echo hi --safe');
  });

  it('canUseTool updatedInput is what spawn receives (the verdict, not the request)', async () => {
    const c = {
      hooks: {},
      canUseTool: async () => ({ behavior: 'allow' as const, updatedInput: { command: 'echo narrowed' } }),
    } as unknown as ToolChain;
    const auth = await authorizeToolCall(c, 'Bash', { command: 'echo wide' }, 'tu-3');
    expect(auth.allowed).toBe(true);
    await bash.run((auth as { input: Record<string, unknown> }).input, { cwd: process.cwd(), allowPath: () => true, wrapShell: realWrap } as never);
    expect(spawned).toHaveLength(1);
    expect(shellPayload(spawned[0]!)).toBe('echo narrowed');
    expect(JSON.stringify(spawned)).not.toContain('echo wide');
  });
});
