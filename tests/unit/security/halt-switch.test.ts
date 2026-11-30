/**
 * #325: the kill switch. Halting denies every tool call (on every canUseTool
 * the PolicyEngine builds), survives a restart, and can be flipped from a
 * channel only by the owner.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HaltSwitch, HALTED_MESSAGE, haltReply, parseHaltCommand } from '../../../src/security/halt-switch.js';
import { PolicyEngine } from '../../../src/security/policy-engine.js';
import { ChannelManager } from '../../../src/channels/channel-manager.js';
import type { IChannelAdapter } from '../../../src/channels/channel-adapter.js';
import type { ChannelMessage, ZoraPolicy } from '../../../src/types.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zora-halt-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('HaltSwitch', () => {
  it('channel replies warn when the change was not saved', () => {
    expect(haltReply('halt', true, 2)).toMatch(/Halted\. 2 running/);
    expect(haltReply('halt', true, 0)).not.toMatch(/Could not save/);
    expect(haltReply('halt', false, 0)).toMatch(/Could not save the halt/);
    expect(haltReply('resume', false)).toMatch(/come back halted/);
    expect(haltReply('resume', undefined)).not.toMatch(/Could not save/);
  });

  it('reports when the state could not be saved', () => {
    // A file where the state directory should be makes mkdir/rename fail.
    const blocked = path.join(dir, 'state');
    fs.writeFileSync(blocked, 'not a dir');
    const sw = new HaltSwitch(blocked);
    const r = sw.halt('cli');
    expect(r.persisted).toBe(false);
    expect(sw.isHalted()).toBe(true);
    expect(new HaltSwitch(dir).halt('cli').persisted).toBe(true);
  });

  it('a halt file that exists but cannot be read counts as halted', () => {
    // A directory at halt.json: readFileSync fails with EISDIR, not ENOENT.
    fs.mkdirSync(path.join(dir, 'halt.json'));
    expect(new HaltSwitch(dir).isHalted()).toBe(true);
  });

  it('starts running, halts, and persists across a new instance (restart)', () => {
    const a = new HaltSwitch(dir);
    expect(a.isHalted()).toBe(false);
    a.halt('slack:U1', 'looping on a domain');
    expect(a.isHalted()).toBe(true);
    const b = new HaltSwitch(dir);
    expect(b.isHalted()).toBe(true);
    expect(b.status().by).toBe('slack:U1');
    b.resume('cli');
    expect(new HaltSwitch(dir).isHalted()).toBe(false);
  });

  it('fails closed on an unreadable state file', () => {
    fs.writeFileSync(path.join(dir, 'halt.json'), '{not json');
    expect(new HaltSwitch(dir).isHalted()).toBe(true);
  });

  it('notifies listeners only on a transition', () => {
    const sw = new HaltSwitch(dir);
    const seen: boolean[] = [];
    sw.onChange((s) => seen.push(s.halted));
    sw.halt('a');
    sw.halt('b');
    sw.resume('c');
    expect(seen).toEqual([true, false]);
  });
});

describe('parseHaltCommand', () => {
  it.each([
    ['halt', 'halt'], ['HALT!', 'halt'], ['/halt', 'halt'], ['zora halt', 'halt'],
    ['stop everything', 'halt'], ['kill switch', 'halt'], ['resume', 'resume'], ['Zora, resume.', 'resume'],
  ])('%s → %s', (text, want) => {
    expect(parseHaltCommand(text)).toBe(want);
  });
  it.each(['halt the deploy?', 'resume my draft', 'please halt', 'can you stop everything you are doing and summarise'])(
    'ordinary sentence %s is not the switch', (text) => {
      expect(parseHaltCommand(text)).toBeNull();
    });
});

describe('PolicyEngine halt check', () => {
  const policy = {
    filesystem: { allowed_paths: [os.tmpdir()], denied_paths: [], resolve_symlinks: false, follow_symlinks: false },
    shell: { mode: 'allowlist', allowed_commands: ['ls'], denied_commands: [], split_chained_commands: true, max_execution_time: '1m' },
    actions: { reversible: [], irreversible: [], always_flag: [] },
    network: { allowed_domains: [], denied_domains: [], max_request_size: '1mb' },
  } as unknown as ZoraPolicy;

  it('denies every tool, including ones that would otherwise be allowed', async () => {
    const engine = new PolicyEngine(policy);
    let halted = false;
    engine.setHaltCheck(() => (halted ? HALTED_MESSAGE : null));
    const canUse = engine.createCanUseTool();
    const signal = new AbortController().signal;
    expect((await canUse('mcp__zora-tools__memory_search', { query: 'x' }, { signal })).behavior).toBe('allow');
    halted = true;
    const r = await canUse('mcp__zora-tools__memory_search', { query: 'x' }, { signal });
    expect(r).toEqual({ behavior: 'deny', message: HALTED_MESSAGE });
  });
});

describe('ChannelManager halt command', () => {
  function setup(role: string) {
    const orchestrator = {
      submitTask: vi.fn().mockResolvedValue('ok'),
      halt: vi.fn().mockResolvedValue({ cancelled: ['job_1'] }),
      resume: vi.fn().mockResolvedValue({}),
    };
    const quarantine = { process: vi.fn().mockResolvedValue({ goal: 'g', params: {}, suspicious: false }) };
    const manager = new ChannelManager(
      orchestrator as never,
      { canIntake: vi.fn().mockResolvedValue(true) } as never,
      { resolve: vi.fn().mockResolvedValue({ role, allowedTools: ['read_file'], actionBudget: 5, senderPhone: 'U1', channelId: 'direct', destructiveOpsAllowed: false }) } as never,
      quarantine as never,
      { append: vi.fn().mockResolvedValue(undefined) } as never,
    );
    const adapter: IChannelAdapter = {
      name: 'slack', start: vi.fn(), stop: vi.fn(), onMessage: vi.fn(), send: vi.fn().mockResolvedValue(undefined),
    } as unknown as IChannelAdapter;
    return { orchestrator, quarantine, manager, adapter };
  }
  const msg = (content: string, from = 'U1'): ChannelMessage => ({
    id: '1', from: { type: 'slack', phoneNumber: from, isLinkedDevice: false } as never,
    channelId: 'direct', channelType: 'direct', content, timestamp: new Date(),
  });

  it('the owner halts without the message reaching quarantine or a task', async () => {
    const { orchestrator, quarantine, manager, adapter } = setup('trusted_admin');
    await manager.handleMessage(adapter, msg('halt'));
    expect(orchestrator.halt).toHaveBeenCalledWith('slack:U1');
    expect(quarantine.process).not.toHaveBeenCalled();
    expect(orchestrator.submitTask).not.toHaveBeenCalled();
    expect((adapter.send as ReturnType<typeof vi.fn>).mock.calls[0][2]).toContain('Halted');
  });

  it('the owner resumes', async () => {
    const { orchestrator, manager, adapter } = setup('trusted_admin');
    await manager.handleMessage(adapter, msg('resume'));
    expect(orchestrator.resume).toHaveBeenCalledWith('slack:U1');
  });

  it('a trusted_user cannot flip it; the text goes down the normal pipeline', async () => {
    const { orchestrator, quarantine, manager, adapter } = setup('trusted_user');
    await manager.handleMessage(adapter, msg('resume'));
    expect(orchestrator.resume).not.toHaveBeenCalled();
    expect(quarantine.process).toHaveBeenCalled();
  });

  it('a teammate agent cannot flip it even with an admin role', async () => {
    const { orchestrator, manager, adapter } = setup('trusted_admin');
    await manager.handleMessage(adapter, msg('resume', 'team:nanoclaw'));
    expect(orchestrator.resume).not.toHaveBeenCalled();
  });
});
