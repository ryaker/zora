import { describe, it, expect } from 'vitest';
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
});
