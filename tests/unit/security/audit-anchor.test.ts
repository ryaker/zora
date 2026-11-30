/**
 * #PRNUM: the daily audit fingerprint. A hash chain alone cannot catch a full
 * rewrite; comparing against the last fingerprint sent to the owner can.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLogger } from '../../../src/security/audit-logger.js';
import { AuditAnchor } from '../../../src/security/audit-anchor.js';
import { OwnerNotifier } from '../../../src/channels/owner-notifier.js';
import type { IChannelAdapter } from '../../../src/channels/channel-adapter.js';

let dir: string;
let logPath: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zora-anchor-'));
  logPath = path.join(dir, 'audit', 'audit-security.jsonl');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

async function write(logger: AuditLogger, n: number, tool = 'Bash'): Promise<void> {
  for (let i = 0; i < n; i++) {
    await logger.log({ jobId: 'j', eventType: 'tool_invocation', timestamp: new Date().toISOString(), provider: 'p', toolName: tool, parameters: { i }, result: {} });
  }
}

/** What an attacker with write access does: rebuild the whole chain from genesis. */
async function rewriteWholeLog(): Promise<void> {
  fs.rmSync(logPath);
  const forged = new AuditLogger(logPath);
  await write(forged, 3, 'Read');
}

describe('AuditAnchor', () => {
  it('sends the entry count and latest fingerprint, and records it', async () => {
    const logger = new AuditLogger(logPath);
    await write(logger, 3);
    const notify = vi.fn().mockResolvedValue(1);
    const anchor = new AuditAnchor({ logger, stateDir: path.join(dir, 'state'), notify });
    const r = (await anchor.run())!;
    expect(r.rewritten).toBe(false);
    expect(r.record?.entries).toBe(3);
    expect(notify.mock.calls[0]![0]).toMatch(/3 entries, chain verified/);
    expect(anchor.lastRecord()?.headHash).toBe(r.record?.headHash);
  });

  it('catches a full rewrite that verifies cleanly on its own', async () => {
    const logger = new AuditLogger(logPath);
    await write(logger, 3);
    const notify = vi.fn().mockResolvedValue(1);
    const anchor = new AuditAnchor({ logger, stateDir: path.join(dir, 'state'), notify });
    await anchor.run();

    await rewriteWholeLog();
    const fresh = new AuditLogger(logPath);
    expect((await fresh.verifyChain()).status).toBe('verified'); // the chain alone is fooled
    const r = (await new AuditAnchor({ logger: fresh, stateDir: path.join(dir, 'state'), notify }).run())!;
    expect(r.rewritten).toBe(true);
    expect(notify.mock.calls[1]![0]).toMatch(/rewritten/);
  });

  it('appending is not a rewrite', async () => {
    const logger = new AuditLogger(logPath);
    await write(logger, 2);
    const notify = vi.fn().mockResolvedValue(1);
    const anchor = new AuditAnchor({ logger, stateDir: path.join(dir, 'state'), notify });
    await anchor.run();
    await write(logger, 5);
    expect((await anchor.run())!.rewritten).toBe(false);
  });

  it('runs once a day, and retries when nothing was delivered', async () => {
    const logger = new AuditLogger(logPath);
    await write(logger, 1);
    let now = new Date('2026-12-01T09:00:00Z');
    const notify = vi.fn().mockResolvedValueOnce(0).mockResolvedValue(1);
    const anchor = new AuditAnchor({ logger, stateDir: path.join(dir, 'state'), notify, now: () => now });
    await anchor.runIfDue(); // undelivered → not recorded
    expect(anchor.lastRecord()).toBeNull();
    await anchor.runIfDue();
    expect(anchor.lastRecord()).not.toBeNull();
    now = new Date('2026-12-01T20:00:00Z');
    expect(await anchor.runIfDue()).toBeNull();
    now = new Date('2026-12-02T09:30:00Z');
    expect(await anchor.runIfDue()).not.toBeNull();
    expect(notify).toHaveBeenCalledTimes(3);
  });
});

describe('OwnerNotifier', () => {
  it('direct-messages owners on human adapters only', async () => {
    const slack = { name: 'slack', send: vi.fn().mockResolvedValue(undefined) } as unknown as IChannelAdapter;
    const team = { name: 'team:zora:main', send: vi.fn().mockResolvedValue(undefined) } as unknown as IChannelAdapter;
    const n = new OwnerNotifier([{ adapter: 'slack', id: 'U1' }, { adapter: 'team:zora:main', id: 'U1' }], () => [slack, team]);
    expect(await n.notify('hi')).toBe(1);
    expect(slack.send).toHaveBeenCalledWith({ type: 'slack', phoneNumber: 'U1', isLinkedDevice: false }, 'direct', 'hi');
    expect(team.send).not.toHaveBeenCalled();
  });
});
