import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SensitiveFileGuardHook, createSensitiveFileGuardHook } from '../../src/hooks/built-in/sensitive-file-guard.js';

const HOME = os.homedir();
const run = (tool: string, args: Record<string, unknown>) =>
  SensitiveFileGuardHook.run({ jobId: 't', tool, arguments: args });

describe('#368 file tools cannot write routine definitions', () => {
  const targets = [
    `${HOME}/.zora/routines/evil.toml`,
    '~/.zora/routines/evil.toml',
    `${HOME}/.zora/routines/../routines/evil.toml`,
  ];
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'mcp__zora-tools__write_file', 'create_file']) {
    for (const t of targets) {
      it(`${tool} -> ${t}`, async () => {
        expect((await run(tool, { file_path: t })).allow).toBe(false);
      });
    }
  }
  it('reading routines stays allowed', async () => {
    expect((await run('Read', { file_path: `${HOME}/.zora/routines/a.toml` })).allow).toBe(true);
  });
  it('writes elsewhere in ~/.zora are unaffected by this guard', async () => {
    expect((await run('Write', { file_path: `${HOME}/.zora/notes/a.md` })).allow).toBe(true);
  });

  describe('custom base dir (the root RoutineManager uses)', () => {
    const hook = createSensitiveFileGuardHook({ routinesDir: path.join('/srv/zdata', 'routines') });
    const go = (tool: string, file_path: string) => hook.run({ jobId: 't', tool, arguments: { file_path } });
    it('denies writes under it, allows reads and other paths', async () => {
      expect((await go('Write', '/srv/zdata/routines/evil.toml')).allow).toBe(false);
      expect((await go('Write', '/srv/zdata/routines/../routines/x.toml')).allow).toBe(false);
      expect((await go('Read', '/srv/zdata/routines/a.toml')).allow).toBe(true);
      expect((await go('Write', '/srv/zdata/notes/a.md')).allow).toBe(true);
      expect((await go('Write', '/srv/zdata/routines-extra/a.md')).allow).toBe(true);
    });
    it('orchestrator wires the guard to the same root it gives RoutineManager', () => {
      const src = fs.readFileSync('src/orchestrator/orchestrator.ts', 'utf8');
      expect(src).toContain("createSensitiveFileGuardHook({ routinesDir: path.join(this._baseDir, 'routines') })");
      expect(src).toMatch(/new RoutineManager\([\s\S]*?this\._baseDir,/);
    });
  });
});
