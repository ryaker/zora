/**
 * #368 — a routine definition carries `grants` (approval-skipping) and a prompt
 * that later runs as the owner. A shell command must not be able to write one,
 * or a hijacked task could mint privilege for a future run. Must not be weakened.
 */
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildShellSandboxSpec, seatbeltProfile, bwrapArgs } from '../../src/security/shell-sandbox.js';

describe('#368 shell sandbox protects routine definitions', () => {
  const dir = path.join(os.tmpdir(), 'zora-368-home');
  const spec = buildShellSandboxSpec(undefined, [dir]);

  it('denies writes to <zora dir>/routines even if the dir is allowed', () => {
    const allowed = buildShellSandboxSpec(
      { filesystem: { allowed_paths: [dir], denied_paths: [], resolve_symlinks: false, follow_symlinks: false } } as never,
      [dir],
    );
    expect(allowed.denyWrite.some((p) => p.endsWith(path.join('zora-368-home', 'routines')))).toBe(true);
    expect(allowed.denyWrite.some((p) => p.endsWith(path.join('.zora', 'routines')))).toBe(true);
  });

  it('the generated Seatbelt profile carries the routines deny', () => {
    expect(seatbeltProfile(spec)).toContain('routines');
  });
});

describe('#368 Linux (bwrap) mounts routines read-only even when absent', () => {
  const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zora-368-bwrap-'));
  const roBinds = (a: string[]) => a.flatMap((x, i) => (x === '--ro-bind' ? [[a[i + 1], a[i + 2]]] : []));

  it('creates the missing routines dir and ro-binds exactly that path', () => {
    const dir = mk();
    const routines = fs.realpathSync(dir) + path.sep + 'routines';
    expect(fs.existsSync(routines)).toBe(false);
    const spec = buildShellSandboxSpec(
      { filesystem: { allowed_paths: [dir], denied_paths: [], resolve_symlinks: false, follow_symlinks: false } } as never,
      [dir],
    );
    const args = bwrapArgs(spec);
    expect(fs.statSync(routines).isDirectory()).toBe(true);
    expect(roBinds(args)).toContainEqual([routines, routines]);
    // The ro-bind must come after the writable bind of its parent to overlay it.
    const bindIdx = args.findIndex((x, i) => x === '--bind' && args[i + 1] === fs.realpathSync(dir));
    const roIdx = args.findIndex((x, i) => x === '--ro-bind' && args[i + 1] === routines);
    expect(bindIdx).toBeGreaterThanOrEqual(0);
    expect(roIdx).toBeGreaterThan(bindIdx);
  });

  it('fails closed when the directory cannot be created', () => {
    const dir = mk();
    const real = fs.realpathSync(dir);
    const spec = { allowWrite: [real], denyWrite: [path.join(real, 'routines')], denyRead: [], network: true };
    const spy = vi.spyOn(fs, 'mkdirSync').mockImplementation(() => { throw new Error('EACCES'); });
    try {
      expect(() => bwrapArgs(spec)).toThrow(/Cannot protect/);
    } finally {
      spy.mockRestore();
    }
  });

  it('treats a root writable bind as containing the control dir', () => {
    const dir = mk();
    const routines = path.join(fs.realpathSync(dir), 'routines');
    const args = bwrapArgs({ allowWrite: ['/'], denyWrite: [routines], denyRead: [], network: true });
    expect(fs.statSync(routines).isDirectory()).toBe(true);
    expect(roBinds(args)).toContainEqual([routines, routines]);
    expect(args.indexOf('--ro-bind', args.indexOf('--bind'))).toBeGreaterThan(args.indexOf('--bind'));
  });

  it('a writable path that does not exist is not a bind, so it does not trigger creation', () => {
    const dir = mk();
    const real = fs.realpathSync(dir);
    const missing = path.join(real, 'nope');
    bwrapArgs({ allowWrite: [missing], denyWrite: [path.join(missing, 'routines')], denyRead: [], network: true });
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('a bind whose child is literally named "..project" still contains it', () => {
    const dir = mk();
    const bind = path.join(fs.realpathSync(dir), 'writable');
    fs.mkdirSync(bind);
    const routines = path.join(bind, '..project', 'routines');
    const args = bwrapArgs({ allowWrite: [bind], denyWrite: [routines], denyRead: [], network: true });
    expect(roBinds(args)).toContainEqual([routines, routines]);
    // And a sibling outside the bind is still not contained.
    const outside = path.join(fs.realpathSync(dir), 'other', 'routines');
    bwrapArgs({ allowWrite: [bind], denyWrite: [outside], denyRead: [], network: true });
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('missing routines dir under a symlinked ancestor is canonicalized, created and ro-bound', () => {
    const base = fs.realpathSync(mk());
    const target = path.join(base, 'target');
    const link = path.join(base, 'link');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link); // explicit symlink: no reliance on the runner's /tmp layout
    const spec = buildShellSandboxSpec(
      { filesystem: { allowed_paths: [link], denied_paths: [], resolve_symlinks: false, follow_symlinks: false } } as never,
      [link],
    );
    const routines = path.join(target, 'routines');
    expect(spec.denyWrite).toContain(routines);
    expect(spec.denyWrite).not.toContain(path.join(link, 'routines'));
    const args = bwrapArgs(spec);
    expect(fs.statSync(routines).isDirectory()).toBe(true);
    expect(roBinds(args)).toContainEqual([routines, routines]);
  });

  it('does not create control dirs outside any writable bind', () => {
    const dir = mk();
    const spec = { allowWrite: [], denyWrite: [path.join(fs.realpathSync(dir), 'routines')], denyRead: [], network: true };
    bwrapArgs(spec);
    expect(fs.existsSync(path.join(dir, 'routines'))).toBe(false);
  });
});
