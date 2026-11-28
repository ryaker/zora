/**
 * #284 — a trusted channel sender can run read-only commands. Reading is free;
 * anything else still follows the capability set.
 */
import { describe, it, expect, vi } from 'vitest';
import { isChannelReadCommand } from '../../../src/security/shell-validator.js';
import { buildChannelCanUseTool } from '../../../src/channels/channel-tool-gate.js';
import { channelReadCommandsAllowed } from '../../../src/channels/channel-manager.js';
import type { CapabilitySet } from '../../../src/types/channel.js';

const cap = (role: string, extra: Partial<CapabilitySet> = {}): CapabilitySet => ({
  senderPhone: 'U0RICH', channelId: 'direct', role,
  allowedTools: ['read_file', 'memory_search'], destructiveOpsAllowed: false, actionBudget: 10, ...extra,
});
const opts = { signal: new AbortController().signal };

describe('#284 isChannelReadCommand', () => {
  it.each([
    'ls ~/projects',
    'ls -la /Users/rich/projects',
    'cat README.md',
    'grep -rn "TODO" src',
    'find . -name "*.ts"',
    'tail -n 50 zora.log',
    'ls ~/projects | grep zora',
    'du -sh ~/projects',
  ])('reads: %s', (cmd) => {
    expect(isChannelReadCommand(cmd)).toBe(true);
  });

  it.each([
    ['rm -rf ~/projects', 'not a read command'],
    ['ls; rm -rf ~', 'chained'],
    ['ls && rm x', 'chained'],
    ['ls || rm x', 'chained'],
    ['cat x > y', 'redirect'],
    ['cat < /etc/passwd', 'redirect'],
    ['ls $(rm x)', 'substitution'],
    ['ls `rm x`', 'substitution'],
    ['cat $HOME/.env', 'variable'],
    ['find . -delete', 'find deletes'],
    ['find . -exec rm {} ;', 'find runs a program'],
    ['rg --pre sh x', 'rg runs a preprocessor'],
    ['rg --pre=sh x', 'rg runs a preprocessor'],
    ['rg --hostname-bin=sh x', 'rg runs a program'],
    // #285 review: sort writes through -ofile, -uo, --out=, --outp.
    ['sort -o out.txt in.txt', 'sort writes'],
    ['sort -oout.txt in.txt', 'sort writes, attached value'],
    ['sort -uo out.txt in.txt', 'sort writes, flag cluster'],
    ['sort --out=out.txt in.txt', 'sort writes, abbreviated'],
    ['sort --outp out.txt in.txt', 'sort writes, abbreviated'],
    ['tree -R -H . .', 'tree re-runs itself with -o'],
    ['file -C -m x', 'file compiles a magic file'],
    ['date -s 2020-01-01', 'date sets the clock'],
    // #285 review: git runs commands from a repo's own config, even for status.
    ['git status', 'git runs repo-config commands'],
    ['git log --oneline -5', 'git runs repo-config commands'],
    ['git push origin main', 'git writes'],
    ['git -c core.fsmonitor=sh status', 'git config runs a program'],
    ['tail -f zora.log', 'never exits'],
    ['tail -nF 5 zora.log', 'never exits, cluster'],
    ['tail --follow zora.log', 'never exits'],
    ['tail --fo zora.log', 'never exits, abbreviated'],
    ['/tmp/ls', 'path-qualified binary'],
    ['env', 'prints secrets'],
    ['printenv', 'prints secrets'],
    ['ls | sh', 'pipe into a shell'],
    ['ls &', 'background'],
    ['', 'empty'],
  ])('not a read: %s (%s)', (cmd) => {
    expect(isChannelReadCommand(cmd)).toBe(false);
  });
});

describe('#284 channel tool gate', () => {
  it('lets a trusted user run a read-only command without bash in their set', async () => {
    const existing = vi.fn().mockResolvedValue({ behavior: 'allow' });
    const gate = buildChannelCanUseTool(cap('trusted_user'), existing);
    expect((await gate('Bash', { command: 'ls ~/projects' }, opts)).behavior).toBe('allow');
    // It still goes through PolicyEngine.
    expect(existing).toHaveBeenCalledWith('Bash', { command: 'ls ~/projects' }, opts);
  });

  it('keeps PolicyEngine\'s verdict on a read command', async () => {
    const existing = vi.fn().mockResolvedValue({ behavior: 'deny', message: 'path denied' });
    const gate = buildChannelCanUseTool(cap('trusted_user'), existing);
    expect(await gate('Bash', { command: 'cat ~/.ssh/id_rsa' }, opts)).toEqual({ behavior: 'deny', message: 'path denied' });
  });

  it('still denies a command that is not a read', async () => {
    const existing = vi.fn().mockResolvedValue({ behavior: 'allow' });
    const gate = buildChannelCanUseTool(cap('trusted_user'), existing);
    const res = await gate('Bash', { command: 'rm -rf ~/projects' }, opts);
    expect(res.behavior).toBe('deny');
    expect(existing).not.toHaveBeenCalled();
  });

  it('gives read_only senders no shell, unless their set opts in', async () => {
    const existing = vi.fn().mockResolvedValue({ behavior: 'allow' });
    expect((await buildChannelCanUseTool(cap('read_only'), existing)('Bash', { command: 'ls' }, opts)).behavior).toBe('deny');
    expect((await buildChannelCanUseTool(cap('read_only', { readCommands: true }), existing)('Bash', { command: 'ls' }, opts)).behavior).toBe('allow');
    expect((await buildChannelCanUseTool(cap('trusted_admin', { readCommands: false }), existing)('Bash', { command: 'ls' }, opts)).behavior).toBe('deny');
  });

  it('leaves the allowlist and destructive gate unchanged for other tools', async () => {
    const existing = vi.fn().mockResolvedValue({ behavior: 'allow' });
    const gate = buildChannelCanUseTool(cap('trusted_user'), existing);
    expect((await gate('Write', { file_path: '/tmp/x', content: 'y' }, opts)).behavior).toBe('deny');
    expect((await gate('mcp__zora-tools__memory_search', { query: 'x' }, opts)).behavior).toBe('allow');
  });

  it('defaults on only for trusted roles', () => {
    expect(channelReadCommandsAllowed(cap('trusted_admin'))).toBe(true);
    expect(channelReadCommandsAllowed(cap('trusted_user'))).toBe(true);
    expect(channelReadCommandsAllowed(cap('read_only'))).toBe(false);
  });
});

describe('#284 a read still meets PolicyEngine\'s denied paths', () => {
  it('denies cat ~/.ssh/id_rsa from a channel', async () => {
    const { PolicyEngine } = await import('../../../src/security/policy-engine.js');
    const os = await import('node:os');
    const engine = new PolicyEngine({
      filesystem: { allowed_paths: [os.homedir()], denied_paths: ['~/.ssh'], resolve_symlinks: true, follow_symlinks: false },
      shell: { mode: 'allowlist', allowed_commands: ['ls', 'cat'], denied_commands: [], split_chained_commands: true, max_execution_time: '1m' },
      actions: { reversible: [], irreversible: [], always_flag: [] },
      network: { allowed_domains: [], denied_domains: [], max_request_size: '1mb' },
    });
    const gate = buildChannelCanUseTool(cap('trusted_user'), engine.createCanUseTool());
    expect(isChannelReadCommand('cat ~/.ssh/id_rsa')).toBe(true);
    expect((await gate('Bash', { command: 'cat ~/.ssh/id_rsa' }, opts)).behavior).toBe('deny');
    expect((await gate('Bash', { command: 'ls ~' }, opts)).behavior).toBe('allow');
  });
});

describe('#284 team mailboxes', () => {
  it('get no read commands unless their set says so', async () => {
    const { ChannelManager } = await import('../../../src/channels/channel-manager.js');
    const orchestrator = { submitTask: vi.fn().mockResolvedValue('ok') };
    const resolver = { resolve: vi.fn().mockResolvedValue(cap('trusted_user')) };
    const manager = new ChannelManager(
      orchestrator,
      { canIntake: vi.fn().mockResolvedValue(true) } as never,
      resolver as never,
      { process: vi.fn().mockResolvedValue({ goal: 'g', params: {}, taintLevel: 'channel_sourced', suspicious: false }) } as never,
      null,
    );
    const team = { name: 'team:ops:zora', start: vi.fn(), stop: vi.fn(), onMessage: vi.fn(), send: vi.fn().mockResolvedValue(undefined) };
    await manager.handleMessage(team as never, {
      id: '1', from: { type: 'team', phoneNumber: 'coordinator', isLinkedDevice: false },
      channelId: 'direct', channelType: 'direct', content: 'ls', timestamp: new Date(),
    });
    const capability = orchestrator.submitTask.mock.calls[0]![0].channelContext.capability as CapabilitySet;
    expect(capability.readCommands).toBe(false);
    expect(channelReadCommandsAllowed(capability)).toBe(false);
  });
});
