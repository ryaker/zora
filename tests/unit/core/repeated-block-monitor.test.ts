/**
 * #PRNUM: one notice to the owner when Zora is refused on the same thing
 * repeatedly. It never judges and never blocks; it only tells him.
 */
import { describe, it, expect, vi } from 'vitest';
import { RepeatedBlockMonitor, blockTarget } from '../../../src/core/repeated-block-monitor.js';

describe('blockTarget', () => {
  it('groups by host, then path, then command word', () => {
    expect(blockTarget({ command: 'curl -s https://Evil.example.com/x?a=1' })).toBe('evil.example.com');
    expect(blockTarget({ file_path: '/Users/r/.ssh/id_rsa' })).toBe('/Users/r/.ssh/id_rsa');
    expect(blockTarget({ command: '  rm -rf /tmp/x' })).toBe('rm');
    expect(blockTarget({})).toBe('');
  });
});

describe('RepeatedBlockMonitor', () => {
  function make() {
    let now = 0;
    const notify = vi.fn().mockResolvedValue(1);
    const m = new RepeatedBlockMonitor({ notify, threshold: 3, windowMs: 10 * 60_000, cooldownMs: 60 * 60_000, now: () => now });
    return { m, notify, advance: (ms: number) => { now += ms; } };
  }

  it('notifies once when the same kind of refusal crosses the threshold', () => {
    const { m, notify, advance } = make();
    for (let i = 0; i < 2; i++) { expect(m.record('Bash', { command: `curl https://x.io/${i}` }, 'domain not allowed')).toBeNull(); advance(60_000); }
    const text = m.record('mcp__zora-tools__Bash', { command: 'wget https://x.io/z' }, 'domain not allowed');
    expect(text).toMatch(/refused 3 times/);
    expect(text).toMatch(/bash on x\.io/);
    expect(text).toMatch(/"halt"/);
    expect(notify).toHaveBeenCalledTimes(1);
    // Further refusals inside the cooldown stay quiet.
    m.record('Bash', { command: 'curl https://x.io' }, 'domain not allowed');
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('spread-out refusals outside the window do not add up', () => {
    const { m, notify, advance } = make();
    for (let i = 0; i < 5; i++) { m.record('Read', { file_path: '/a' }, 'denied'); advance(6 * 60_000); }
    expect(notify).not.toHaveBeenCalled();
  });

  it('different targets are counted separately', () => {
    const { m, notify } = make();
    m.record('Read', { file_path: '/a' }, 'denied');
    m.record('Read', { file_path: '/b' }, 'denied');
    m.record('Read', { file_path: '/c' }, 'denied');
    expect(notify).not.toHaveBeenCalled();
  });

  it('notifies again after the cooldown', () => {
    const { m, notify, advance } = make();
    for (let i = 0; i < 3; i++) m.record('Read', { file_path: '/a' }, 'denied');
    advance(2 * 60 * 60_000);
    for (let i = 0; i < 3; i++) m.record('Read', { file_path: '/a' }, 'denied');
    expect(notify).toHaveBeenCalledTimes(2);
  });
});
