import { describe, it, expect, afterEach } from 'vitest';
import os from 'node:os';
import { SensitiveFileGuardHook } from '../../src/hooks/built-in/sensitive-file-guard.js';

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

  describe('custom ZORA_CONFIG_DIR', () => {
    const prev = process.env['ZORA_CONFIG_DIR'];
    afterEach(() => { if (prev === undefined) delete process.env['ZORA_CONFIG_DIR']; else process.env['ZORA_CONFIG_DIR'] = prev; });
    it('denies writes under <custom dir>/routines, allows reads and other paths', async () => {
      process.env['ZORA_CONFIG_DIR'] = '/srv/zdata';
      expect((await run('Write', { file_path: '/srv/zdata/routines/evil.toml' })).allow).toBe(false);
      expect((await run('Write', { file_path: '/srv/zdata/routines/../routines/x.toml' })).allow).toBe(false);
      expect((await run('Read', { file_path: '/srv/zdata/routines/a.toml' })).allow).toBe(true);
      expect((await run('Write', { file_path: '/srv/zdata/notes/a.md' })).allow).toBe(true);
      expect((await run('Write', { file_path: '/srv/zdata/routines-extra/a.md' })).allow).toBe(true);
    });
  });
});
