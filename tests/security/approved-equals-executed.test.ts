/**
 * #365 — the shell command that was approved is the command that runs.
 *
 * The chain (PreToolUse hooks incl. SecretRedact rewrites, then canUseTool)
 * judges one string; the sandbox must launch exactly that string. If any step
 * between authorisation and `bash -c` re-derived or re-encoded the command, a
 * policy decision would cover a different command than the one executed.
 * Like tool-enforcement.test.ts, this must not be weakened.
 */
import { describe, it, expect } from 'vitest';
import { authorizeToolCall, type ToolChain } from '../../src/tools/enforced-tool-call.js';
import { buildSdkHooks } from '../../src/hooks/sdk-hook-bridge.js';
import { ToolHookRunner } from '../../src/hooks/tool-hook-runner.js';
import { SecretRedactHook } from '../../src/hooks/built-in/secret-redact.js';
import { ShellSafetyHook } from '../../src/hooks/built-in/shell-safety.js';
import { LOCAL_BUILTIN_TOOLS } from '../../src/tools/local-builtin-tools.js';
import { wrapShellCommand, buildShellSandboxSpec } from '../../src/security/shell-sandbox.js';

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

/** Authorise, then run the Bash tool with a spying launcher; returns what each stage saw. */
async function approveAndLaunch(command: string) {
  const approved: string[] = [];
  const auth = await authorizeToolCall(chain(approved), 'Bash', { command }, 'tu-1');
  if (!auth.allowed) return { auth, approved, launched: [] as string[], bashC: [] as string[] };
  const launched: string[] = [];
  const bashC: string[] = [];
  const spec = buildShellSandboxSpec(undefined);
  const wrapShell = (cmd: string) => {
    launched.push(cmd);
    // Use the real wrapper (mode off, so it works on any host) and capture its argv.
    const w = wrapShellCommand(cmd, spec, 'off');
    bashC.push(w.args[w.args.indexOf('-c') + 1]!);
    return { file: 'true', args: [], env: w.env };
  };
  await bash.run(auth.input, { cwd: process.cwd(), allowPath: () => true, wrapShell } as never);
  return { auth, approved, launched, bashC };
}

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
  for (const cmd of cases) {
    it(`byte-identical through hooks, canUseTool and the launcher: ${JSON.stringify(cmd)}`, async () => {
      const r = await approveAndLaunch(cmd);
      expect(r.auth.allowed).toBe(true);
      expect(r.approved).toEqual([cmd]);
      expect(r.launched).toEqual([cmd]);
      expect(r.bashC).toEqual([cmd]);
      expect(Buffer.from(r.bashC[0]!).equals(Buffer.from(cmd))).toBe(true);
    });
  }

  it('a command whose leading value SecretRedact rewrites runs exactly as approved', async () => {
    // SecretRedact anchors on a leading token, so a bare-token command is rewritten.
    // (A secret embedded mid-command is not matched today — redaction coverage, not identity.)
    const r = await approveAndLaunch('sk-abcdefghijklmnopqrstuvwxyz0123');
    expect(r.launched).toEqual(r.approved);
    expect(r.bashC).toEqual(r.approved);
  });

  it('a hook-rewritten command is judged after rewriting and launched unchanged', async () => {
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
    const launched: string[] = [];
    await bash.run((auth as { input: Record<string, unknown> }).input, {
      cwd: process.cwd(), allowPath: () => true,
      wrapShell: (cmd: string) => { launched.push(cmd); return { file: 'true', args: [], env: {} }; },
    } as never);
    expect(approved).toEqual(['echo hi --safe']);
    expect(launched).toEqual(approved);
  });

  it('canUseTool updatedInput is what runs (the verdict, not the request)', async () => {
    const c = {
      hooks: {},
      canUseTool: async () => ({ behavior: 'allow' as const, updatedInput: { command: 'echo narrowed' } }),
    } as unknown as ToolChain;
    const auth = await authorizeToolCall(c, 'Bash', { command: 'echo wide' }, 'tu-3');
    expect(auth.allowed && auth.input['command']).toBe('echo narrowed');
  });
});
