import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ChannelManager } from '../../../src/channels/channel-manager.js';
import type { IChannelAdapter } from '../../../src/channels/channel-adapter.js';
import type { ChannelMessage } from '../../../src/types/channel.js';

// #340: ChannelManager is the only Signal intake. The orchestrator used to boot
// its own SignalIntakeAdapter that submitted tasks directly (bypassing
// quarantine, INVARIANT-4/9) and double-answered every message.
describe('single Signal intake (#340)', () => {
  it('one inbound message yields exactly one task submission, via quarantine', async () => {
    const orchestrator: any = { submitTask: vi.fn().mockResolvedValue('ok') };
    const gate: any = { canIntake: vi.fn().mockResolvedValue(true) };
    const resolver: any = {
      resolve: vi.fn().mockResolvedValue({ role: 'trusted_user', allowedTools: ['read_file'], actionBudget: 10 }),
    };
    const quarantine: any = {
      process: vi.fn().mockResolvedValue({ goal: 'say hi', params: {}, suspicious: false }),
    };
    const audit: any = { append: vi.fn().mockResolvedValue(undefined) };
    const manager = new ChannelManager(orchestrator, gate, resolver, quarantine, audit);

    const adapter: IChannelAdapter = {
      name: 'signal',
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      onMessage: vi.fn(),
      send: vi.fn().mockResolvedValue(undefined),
    };
    await manager.registerAdapter(adapter);
    const handler = (adapter.onMessage as any).mock.calls[0][0];

    const msg: ChannelMessage = {
      id: '1',
      from: { type: 'signal', phoneNumber: '+15550001111', isLinkedDevice: false },
      channelId: 'direct',
      channelType: 'direct',
      content: 'hello',
      timestamp: new Date(),
    };
    await handler(msg);

    expect(quarantine.process).toHaveBeenCalledTimes(1);
    expect(orchestrator.submitTask).toHaveBeenCalledTimes(1);
  });

  it('the orchestrator no longer starts its own Signal intake', () => {
    const src = fs.readFileSync(path.resolve('src/orchestrator/orchestrator.ts'), 'utf8');
    expect(src).not.toMatch(/SignalIntakeAdapter/);
    expect(src).not.toMatch(/_bootSignalChannel/);
    expect(src).not.toMatch(/_handleChannelMessage/);
  });
});
