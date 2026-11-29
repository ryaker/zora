import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SessionManager } from '../../../src/orchestrator/session-manager.js';
import { renderReplay } from '../../../src/cli/session-commands.js';
import type { AgentEvent } from '../../../src/types.js';

const ev = (type: AgentEvent['type'], content: unknown, t: string): AgentEvent =>
  ({ type, content, timestamp: new Date(t) });

describe('session replay (#288)', () => {
  it('renders events in recorded order with redaction', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-'));
    const sm = new SessionManager(dir);
    await sm.appendEvents('job_1', [
      ev('text', { text: 'hello' }, '2026-11-28T10:00:00Z'),
      ev('tool_call', { tool: 'Bash', arguments: { command: 'ls', api_key: 'abc123' } }, '2026-11-28T10:00:01Z'),
      ev('tool_result', { result: 'token=ghp_' + 'a'.repeat(36) }, '2026-11-28T10:00:02Z'),
    ]);
    const lines = renderReplay(await sm.getHistory('job_1'));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('text');
    expect(lines[1]).toContain('tool_call');
    expect(lines[2]).toContain('tool_result');
    const all = lines.join('\n');
    expect(all).not.toContain('abc123');
    expect(all).not.toContain('a'.repeat(36));
  });

  it('caps long content and unknown job yields no events', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-'));
    const sm = new SessionManager(dir);
    expect(await sm.getHistory('missing')).toEqual([]);
    const lines = renderReplay([ev('text', { text: 'hello world '.repeat(400) }, '2026-11-28T10:00:00Z')], { maxChars: 50 });
    expect(lines[0]).toContain('(+');
    expect(lines[0].length).toBeLessThan(200);
  });

  it('does not write to the session file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-'));
    const sm = new SessionManager(dir);
    await sm.appendEvent('j', ev('done', {}, '2026-11-28T10:00:00Z'));
    const before = fs.readFileSync(sm.getSessionPath('j'), 'utf8');
    renderReplay(await sm.getHistory('j'));
    expect(fs.readFileSync(sm.getSessionPath('j'), 'utf8')).toBe(before);
  });
});
