/**
 * #368 — a routine definition carries `grants` (approval-skipping) and a prompt
 * that later runs as the owner. A shell command must not be able to write one,
 * or a hijacked task could mint privilege for a future run. Must not be weakened.
 */
import { describe, it, expect } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { buildShellSandboxSpec, seatbeltProfile } from '../../src/security/shell-sandbox.js';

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
