/**
 * #357: kill dates. Routines Zora makes expire; any routine may set `expires`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as smol from 'smol-toml';
import { RoutineManager, parseExpires, ZORA_ROUTINE_DEFAULT_TTL_DAYS } from '../../../src/routines/routine-manager.js';
import { createRoutineTools, DEFAULT_ROUTINE_LIFETIME_DAYS } from '../../../src/tools/routine-tools.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: vi.fn().mockReturnThis() };
  return { createLogger: vi.fn(() => l), getLogger: vi.fn(() => l), initLogger: vi.fn(() => l), resetLogger: vi.fn(), logger: l };
});

const DAY = 24 * 60 * 60 * 1000;

describe('parseExpires', () => {
  it('reads dates and ISO times, rejects the rest', () => {
    expect(parseExpires('2027-03-05')).toBe(Date.parse('2027-03-05T23:59:59.999Z'));
    expect(parseExpires('2027-03-05T10:00:00Z')).toBe(Date.parse('2027-03-05T10:00:00Z'));
    // a bare TOML date arrives as a Date
    const bare = (smol.parse('e = 2027-03-05') as { e: Date }).e;
    expect(parseExpires(bare)).toBe(Date.parse('2027-03-05T23:59:59.999Z'));
    for (const bad of ['next week', '2027-13-45', '2027-02-30', '2027-02-29T10:00:00Z', '', 5, null, '05/03/2027']) expect(parseExpires(bad)).toBeNull();
    expect(parseExpires('2028-02-29')).toBe(Date.parse('2028-02-29T23:59:59.999Z'));
  });
});

describe('routine kill dates (#357)', () => {
  let base: string;
  let dir: string;
  let now: Date;
  let manager: RoutineManager;
  let submit: ReturnType<typeof vi.fn>;

  const write = async (name: string, routine: Record<string, unknown>) => {
    const file = path.join(dir, `${name}.toml`);
    await fs.writeFile(file, smol.stringify({ routine: { name, schedule: '0 8 * * *', ...routine }, task: { prompt: 'p' } }));
    return file;
  };

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-expiry-'));
    dir = path.join(base, 'routines');
    await fs.mkdir(dir, { recursive: true });
    now = new Date('2027-01-10T12:00:00Z');
    submit = vi.fn().mockResolvedValue('ok');
    manager = new RoutineManager(submit, base, undefined, undefined, () => now);
  });
  afterEach(async () => {
    manager.stopAll();
    await fs.rm(base, { recursive: true, force: true });
  });

  it('an expired routine Zora made is not loaded and is moved to routines/expired/', async () => {
    await write('old', { does: 'notify', created_by: 'zora', expires: '2027-01-01' });
    await manager.init();
    expect(manager.isLoaded('old')).toBe(false);
    await expect(fs.stat(path.join(dir, 'old.toml'))).rejects.toThrow();
    const moved = await fs.readdir(path.join(dir, 'expired'));
    expect(moved).toEqual(['old.2027-01-10.toml.expired']);
  });

  it('an expired routine the owner wrote is not loaded, and its file is left alone', async () => {
    await write('mine', { expires: '2027-01-01' });
    await manager.init();
    expect(manager.isLoaded('mine')).toBe(false);
    await expect(fs.stat(path.join(dir, 'mine.toml'))).resolves.toBeDefined();
  });

  it('a routine with a kill date ahead runs until it passes, then stops', async () => {
    await write('soon', { does: 'notify', created_by: 'zora', expires: '2027-01-12' });
    await manager.init();
    expect(manager.isLoaded('soon')).toBe(true);
    expect(manager.expiresAt('soon')?.toISOString()).toBe('2027-01-12T23:59:59.999Z');

    now = new Date('2027-01-13T00:00:00Z');
    const def = { routine: { name: 'soon', schedule: '0 8 * * *', does: 'notify' as const, created_by: 'zora' as const }, task: { prompt: 'p' } };
    expect(await manager.runRoutine(def)).toBe('');
    expect(submit).not.toHaveBeenCalled();
    expect(manager.isLoaded('soon')).toBe(false);
  });

  it('the daily sweep retires routines whose trigger never fires again', async () => {
    await write('a', { does: 'notify', created_by: 'zora', expires: '2027-01-11' });
    await write('b', { does: 'notify', created_by: 'zora', expires: '2027-06-01' });
    await manager.init();
    now = new Date('2027-02-01T00:00:00Z');
    expect(await manager.retireExpired()).toEqual(['a']);
    expect(manager.isLoaded('a')).toBe(false);
    expect(manager.isLoaded('b')).toBe(true);
  });

  it('a Zora routine from before #357 (no expires) lives 90 days from its file write', async () => {
    const file = await write('legacy', { does: 'notify', created_by: 'zora' });
    const written = new Date(now.getTime() - (ZORA_ROUTINE_DEFAULT_TTL_DAYS + 1) * DAY);
    await fs.utimes(file, written, written);
    await manager.init();
    expect(manager.isLoaded('legacy')).toBe(false);

    const fresh = await write('legacy2', { does: 'notify', created_by: 'zora' });
    await fs.utimes(fresh, now, now);
    await manager.loadRoutine(fresh);
    expect(manager.isLoaded('legacy2')).toBe(true);
  });

  it('an owner routine without expires never expires', async () => {
    await write('forever', {});
    await manager.init();
    expect(manager.expiresAt('forever')).toBeUndefined();
    expect(manager.isLoaded('forever')).toBe(true);
  });

  it('a routine renewed while the sweep waits keeps its file and stays loaded', async () => {
    await write('r', { does: 'notify', created_by: 'zora', expires: '2027-01-11' });
    await manager.init();
    now = new Date('2027-02-01T00:00:00Z');
    // renew: a new file (new inode) loaded before the sweep runs
    await fs.rm(path.join(dir, 'r.toml'));
    const renewed = await write('r', { does: 'notify', created_by: 'zora', expires: '2027-06-01' });
    await manager.loadRoutine(renewed);
    expect(await manager.retireExpired()).toEqual([]);
    expect(manager.isLoaded('r')).toBe(true);
    await expect(fs.stat(renewed)).resolves.toBeDefined();
  });

  it('an unreadable expires rejects the routine', async () => {
    await write('typo', { expires: 'someday' });
    await manager.init();
    expect(manager.isLoaded('typo')).toBe(false);
  });

  it('create_routine always sets a kill date, and creating again renews it', async () => {
    const real = new RoutineManager(submit, base);
    await real.init();
    const create = createRoutineTools({ manager: real }).find((t) => t.name === 'create_routine')!;
    const res = await create.handler({ name: 'r', schedule: '0 8 * * *', prompt: 'x' }) as Record<string, unknown>;
    const expected = new Date(Date.now() + DEFAULT_ROUTINE_LIFETIME_DAYS * DAY).toISOString().slice(0, 10);
    expect(res['expires']).toBe(expected);
    const raw = smol.parse(await fs.readFile(path.join(dir, 'r.toml'), 'utf8')) as { routine: Record<string, unknown> };
    expect(raw.routine['expires']).toBe(expected);

    const short = await create.handler({ name: 'r', schedule: '0 8 * * *', prompt: 'x', expires_in_days: 7 }) as Record<string, unknown>;
    expect(short['expires']).toBe(new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10));
    for (const bad of [0, 366, 1.5, '30']) {
      expect(await create.handler({ name: 'r', schedule: '0 8 * * *', prompt: 'x', expires_in_days: bad })).toHaveProperty('error');
    }
    const list = await createRoutineTools({ manager: real }).find((t) => t.name === 'list_routines')!.handler({}) as { routines: Array<Record<string, unknown>> };
    expect(String(list.routines[0]!['expires'])).toMatch(new RegExp(`^${String(short['expires'])}T23:59:59`));
    real.stopAll();
  });
});
