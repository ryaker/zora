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
    it('resolves new files under a symlinked parent', async () => {
      const real = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-'));
      fs.mkdirSync(path.join(real, 'data', 'routines'), { recursive: true });
      fs.symlinkSync(path.join(real, 'data'), path.join(real, 'link'));
      const h = createSensitiveFileGuardHook({ routinesDir: path.join(real, 'data', 'routines') });
      const r = await h.run({ jobId: 't', tool: 'Write', arguments: { file_path: path.join(real, 'link', 'routines', 'new', 'x.toml') } });
      expect(r.allow).toBe(false);
    });
    it('denies on the lexical path even when canonical resolution diverges', async () => {
      // A symlink that points the routines dir elsewhere: the lexical path is still the routines root.
      const real = fs.mkdtempSync(path.join(os.tmpdir(), 'zl-'));
      fs.mkdirSync(path.join(real, 'elsewhere'));
      fs.symlinkSync(path.join(real, 'elsewhere'), path.join(real, 'routines'));
      const h = createSensitiveFileGuardHook({ routinesDir: path.join(real, 'routines') });
      const r = await h.run({ jobId: 't', tool: 'Write', arguments: { file_path: path.join(real, 'routines', 'x.toml') } });
      expect(r.allow).toBe(false);
    });
    it('denies when resolution fails for a reason other than a missing file (ELOOP)', async () => {
      const real = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-'));
      fs.symlinkSync(path.join(real, 'b'), path.join(real, 'a'));
      fs.symlinkSync(path.join(real, 'a'), path.join(real, 'b'));
      const r = await go('Write', path.join(real, 'a', 'x.md'));
      expect(r.allow).toBe(false);
      expect(r.reason).toContain('could not be resolved');
    });
    it('denies a dangling symlink target and a file used as a directory (not "missing")', async () => {
      const real = fs.mkdtempSync(path.join(os.tmpdir(), 'zd-'));
      fs.symlinkSync(path.join(real, 'nowhere'), path.join(real, 'dangling'));
      fs.writeFileSync(path.join(real, 'file'), 'x');
      for (const t of [path.join(real, 'dangling'), path.join(real, 'dangling', 'x.md'), path.join(real, 'file', 'x.md')]) {
        const r = await go('Write', t);
        expect(r.allow, t).toBe(false);
        expect(r.reason).toContain('could not be resolved');
      }
    });
    it('still allows a genuinely missing file in an existing dir', async () => {
      const real = fs.mkdtempSync(path.join(os.tmpdir(), 'zm-'));
      expect((await go('Write', path.join(real, 'new', 'deep', 'x.md'))).allow).toBe(true);
    });
    it('denies a relative write target (no cwd to place it)', async () => {
      expect((await go('Write', 'routines/x.toml')).allow).toBe(false);
      expect((await go('Write', './notes.md')).allow).toBe(false);
    });
    it('orchestrator wires the guard to the same root it gives RoutineManager', () => {
      const src = fs.readFileSync('src/orchestrator/orchestrator.ts', 'utf8');
      expect(src).toContain("createSensitiveFileGuardHook({ routinesDir: path.join(this._baseDir, 'routines') })");
      expect(src).toMatch(/new RoutineManager\([\s\S]*?this\._baseDir,/);
    });
  });
});

describe('#368 round 3: ambiguity and boundary failures fail closed', () => {
  const root = path.join(fs.realpathSync(os.tmpdir()), `zora-368r3-${process.pid}`);
  const hook = createSensitiveFileGuardHook({ routinesDir: path.join(root, 'routines') });
  const go = (file_path: string) => hook.run({ jobId: 't', tool: 'Write', arguments: { file_path } });

  it("rejects any '..' segment, even one that would land outside the root", async () => {
    expect((await go(`${root}/other/../notes/a.md`)).allow).toBe(false);
  });

  it('denies a lexical hit even when the canonical target is elsewhere (symlinked routines dir)', async () => {
    fs.mkdirSync(path.join(root, 'elsewhere'), { recursive: true });
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'routines'));
    try {
      const r = await go(path.join(root, 'routines', 'evil.toml'));
      expect(r.allow).toBe(false);
      // and the canonical side: the symlink target IS the routines dir
      expect((await go(path.join(root, 'elsewhere', 'evil.toml'))).allow).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('denies when the protected root cannot be resolved (non-ENOENT error), not "treated as missing"', async () => {
    fs.mkdirSync(path.join(root, 'loop'), { recursive: true });
    fs.symlinkSync(path.join(root, 'loop', 'b'), path.join(root, 'loop', 'a'));
    fs.symlinkSync(path.join(root, 'loop', 'a'), path.join(root, 'loop', 'b')); // ELOOP
    try {
      const h = createSensitiveFileGuardHook({ routinesDir: path.join(root, 'loop', 'a', 'routines') });
      const r = await h.run({ jobId: 't', tool: 'Write', arguments: { file_path: path.join(root, 'notes', 'a.md') } });
      expect(r.allow).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('a normal sibling write still works', async () => {
    expect((await go(path.join(root, 'notes', 'a.md'))).allow).toBe(true);
  });
});
