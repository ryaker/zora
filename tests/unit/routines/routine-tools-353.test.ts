/**
 * #353: Zora creates, lists and stops her own routines from a conversation,
 * and a routine's results reach the channel it was made in.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as smol from 'smol-toml';
import { RoutineManager, isValidPostTo, isValidTimeZone, routineDeliveryNote } from '../../../src/routines/routine-manager.js';
import { createRoutineTools, scheduleProblem, MAX_ZORA_ROUTINES } from '../../../src/tools/routine-tools.js';
import { NOTIFY_ROUTINE_TOOLS, GMAIL_ROUTINE_TOOLS } from '../../../src/security/tool-names.js';
import { isOwnerDefaultTool } from '../../../src/channels/owner-defaults.js';
import { qualifyZoraToolName } from '../../../src/tools/zora-mcp-server.js';
import type { RoutineDefinition, RoutinePostTo } from '../../../src/types.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: vi.fn().mockReturnThis() };
  return { createLogger: vi.fn(() => l), getLogger: vi.fn(() => l), initLogger: vi.fn(() => l), resetLogger: vi.fn(), logger: l };
});

const HERE: RoutinePostTo = { adapter: 'slack', channel: 'C0CPJD1772A', user: 'U0CM78ZSRMW' };

function tool(tools: ReturnType<typeof createRoutineTools>, name: string) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no ${name}`);
  return t;
}

describe('routine tools (#353)', () => {
  let base: string;
  let manager: RoutineManager;
  let submit: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-routines-353-'));
    submit = vi.fn().mockResolvedValue('report');
    manager = new RoutineManager(submit, base);
    await manager.init();
  });

  afterEach(async () => {
    manager.stopAll();
    await fs.rm(base, { recursive: true, force: true });
  });

  it('create_routine writes a report-only routine and schedules it live', async () => {
    const tools = createRoutineTools({ manager, replyTarget: HERE });
    const res = await tool(tools, 'create_routine').handler({
      name: 'weekday-repo-update', schedule: '0 8 * * 1-5', timezone: 'America/Los_Angeles', prompt: 'Write the repo update.',
    }) as Record<string, unknown>;
    expect(res['ok']).toBe(true);
    expect(manager.isLoaded('weekday-repo-update')).toBe(true);

    const raw = smol.parse(await fs.readFile(path.join(base, 'routines', 'weekday-repo-update.toml'), 'utf8')) as {
      routine: Record<string, unknown>; task: Record<string, unknown>;
    };
    expect(raw.routine).toMatchObject({
      name: 'weekday-repo-update', schedule: '0 8 * * 1-5', timezone: 'America/Los_Angeles',
      does: 'notify', created_by: 'zora', post_to: HERE,
    });
    expect(raw.routine['grants']).toBeUndefined();
    expect(raw.task['prompt']).toBe('Write the repo update.');
  });

  it('the post_to target comes from the conversation, not the call', async () => {
    const tools = createRoutineTools({ manager, replyTarget: HERE });
    await tool(tools, 'create_routine').handler({
      name: 'r1', schedule: '0 8 * * *', prompt: 'x', post_to: { adapter: 'slack', channel: 'CEVIL' },
    } as Record<string, unknown>);
    const raw = smol.parse(await fs.readFile(path.join(base, 'routines', 'r1.toml'), 'utf8')) as { routine: Record<string, unknown> };
    expect(raw.routine['post_to']).toEqual(HERE);
  });

  it('#377: read_gmail is written only when the call asks for it', async () => {
    const tools = createRoutineTools({ manager, replyTarget: HERE });
    await tool(tools, 'create_routine').handler({ name: 'inbox', schedule: '0 8 * * *', prompt: 'x', read_gmail: true });
    await tool(tools, 'create_routine').handler({ name: 'plain', schedule: '0 8 * * *', prompt: 'x', read_gmail: false });
    const bad = await tool(tools, 'create_routine').handler({ name: 'odd', schedule: '0 8 * * *', prompt: 'x', read_gmail: 'yes' }) as Record<string, unknown>;
    expect(bad['error']).toMatch(/read_gmail/);
    await expect(fs.access(path.join(base, 'routines', 'odd.toml'))).rejects.toThrow();
    const read = async (n: string) => (smol.parse(await fs.readFile(path.join(base, 'routines', `${n}.toml`), 'utf8')) as { routine: Record<string, unknown> }).routine;
    expect((await read('inbox'))['reads_gmail']).toBe(true);
    expect((await read('plain'))['reads_gmail']).toBeUndefined();
  });

  it('label_gmail writes labels_gmail and reads_gmail; a bad value is rejected', async () => {
    const tools = createRoutineTools({ manager, replyTarget: HERE });
    await tool(tools, 'create_routine').handler({ name: 'triage', schedule: '0 8 * * *', prompt: 'x', label_gmail: true });
    const bad = await tool(tools, 'create_routine').handler({ name: 'odd2', schedule: '0 8 * * *', prompt: 'x', label_gmail: 'yes' }) as Record<string, unknown>;
    expect(bad['error']).toMatch(/label_gmail/);
    await expect(fs.access(path.join(base, 'routines', 'odd2.toml'))).rejects.toThrow();
    const raw = (smol.parse(await fs.readFile(path.join(base, 'routines', 'triage.toml'), 'utf8')) as { routine: Record<string, unknown> }).routine;
    expect(raw['labels_gmail']).toBe(true);
    expect(raw['reads_gmail']).toBe(true);
  });

  it('refuses frequent, malformed or unbounded schedules', async () => {
    expect(scheduleProblem('* * * * *')).toMatch(/minute/);
    expect(scheduleProblem('*/5 * * * *')).toMatch(/minute/);
    expect(scheduleProblem('0 8 * * 1-5')).toBeNull();
    expect(scheduleProblem('0 0 8 * * 1-5')).toMatch(/five-field/);
    expect(scheduleProblem('0 99 * * *')).toMatch(/not a valid/);
    const tools = createRoutineTools({ manager });
    const res = await tool(tools, 'create_routine').handler({ name: 'r', schedule: '* * * * *', prompt: 'x' }) as Record<string, unknown>;
    expect(res['error']).toBeTruthy();
    expect(manager.isLoaded('r')).toBe(false);
  });

  it('rejects a bad name or time zone', async () => {
    const tools = createRoutineTools({ manager });
    const create = tool(tools, 'create_routine');
    expect(((await create.handler({ name: '../x', schedule: '0 8 * * *', prompt: 'x' })) as Record<string, unknown>)['error']).toBeTruthy();
    expect(((await create.handler({ name: 'ok', schedule: '0 8 * * *', timezone: 'Mars/Base', prompt: 'x' })) as Record<string, unknown>)['error']).toMatch(/time zone/);
  });

  it('never replaces or stops a routine the owner wrote by hand', async () => {
    const dir = path.join(base, 'routines');
    await fs.writeFile(path.join(dir, 'deploy.toml'), smol.stringify({
      routine: { name: 'deploy', schedule: '0 3 * * *', grants: [{ action: 'git_push', branches: ['main'], remotes: ['origin'] }] },
      task: { prompt: 'deploy' },
    }));
    await manager.loadAll();
    const tools = createRoutineTools({ manager, replyTarget: HERE });
    const res = await tool(tools, 'create_routine').handler({ name: 'deploy', schedule: '0 8 * * *', prompt: 'x' }) as Record<string, unknown>;
    expect(res['error']).toMatch(/written by the owner/);
    const stop = await tool(tools, 'stop_routine').handler({ name: 'deploy' }) as Record<string, unknown>;
    expect(stop['error']).toMatch(/written by the owner/);
    // The owner's prompt stays in the owner's file (#353).
    const listed = await tool(tools, 'list_routines').handler({}) as { routines: Array<Record<string, unknown>> };
    expect(listed.routines.find((r) => r['name'] === 'deploy')).not.toHaveProperty('prompt');
    const raw = smol.parse(await fs.readFile(path.join(dir, 'deploy.toml'), 'utf8')) as { routine: Record<string, unknown> };
    expect(raw.routine['grants']).toBeDefined();
    expect(manager.isLoaded('deploy')).toBe(true);
  });

  it('replaces its own routine, lists it, and stops it', async () => {
    const tools = createRoutineTools({ manager, replyTarget: HERE });
    const create = tool(tools, 'create_routine');
    await create.handler({ name: 'daily', schedule: '0 8 * * *', prompt: 'one' });
    const again = await create.handler({ name: 'daily', schedule: '30 9 * * *', prompt: 'two' }) as Record<string, unknown>;
    expect(again['replaced']).toBe(true);

    const listed = await tool(tools, 'list_routines').handler({}) as { routines: Array<Record<string, unknown>> };
    expect(listed.routines).toHaveLength(1);
    expect(listed.routines[0]).toMatchObject({ name: 'daily', schedule: '30 9 * * *', created_by: 'zora', running: true, prompt: 'two' });

    const stopped = await tool(tools, 'stop_routine').handler({ name: 'daily' }) as Record<string, unknown>;
    expect(stopped['ok']).toBe(true);
    expect(manager.isLoaded('daily')).toBe(false);
    await expect(fs.stat(path.join(base, 'routines', 'daily.toml'))).rejects.toThrow();
  });

  it(`caps Zora's routines at ${MAX_ZORA_ROUTINES}`, async () => {
    const create = tool(createRoutineTools({ manager }), 'create_routine');
    for (let i = 0; i < MAX_ZORA_ROUTINES; i++) {
      expect(((await create.handler({ name: `r${i}`, schedule: '0 8 * * *', prompt: 'x' })) as Record<string, unknown>)['ok']).toBe(true);
    }
    const over = await create.handler({ name: 'one-more', schedule: '0 8 * * *', prompt: 'x' }) as Record<string, unknown>;
    expect(over['error']).toMatch(/limit/);
  });
});

describe('RoutineManager delivery and validation (#353)', () => {
  let base: string;
  afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });
  beforeEach(async () => { base = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-routines-353b-')); });

  const def = (extra: Record<string, unknown> = {}): RoutineDefinition => ({
    routine: { name: 'r', schedule: '0 8 * * *', does: 'notify', post_to: HERE, ...extra },
    task: { prompt: 'report' },
  } as RoutineDefinition);

  it('runs report-only and posts the result to post_to', async () => {
    const submit = vi.fn().mockResolvedValue('Morning update: all green.');
    const deliver = Object.assign(vi.fn().mockResolvedValue(undefined), { showsCards: () => true });
    const m = new RoutineManager(submit, base, 1000, () => deliver);
    await m.runRoutine(def());
    expect(submit.mock.calls[0]![0].toolAllowlist).toEqual([...NOTIFY_ROUTINE_TOOLS, 'mcp__zora-tools__show_card']);
    expect(deliver).toHaveBeenCalledWith(HERE, 'Morning update: all green.');
  });

  it('#374: a run that posts is told its reply is the post, and may lay it out as a card', async () => {
    const submit = vi.fn().mockResolvedValue('Morning update: all green.');
    const deliver = Object.assign(vi.fn().mockResolvedValue(undefined), { showsCards: (a: string) => a === 'slack' });
    const m = new RoutineManager(submit, base, 1000, () => deliver);
    await m.runRoutine(def());
    const opts = submit.mock.calls[0]![0];
    // The note travels apart from the prompt, so it never shapes the goal.
    expect(opts.prompt).toBe('report');
    expect(opts.deliveryNote).toBe(routineDeliveryNote('r', HERE, { reportOnly: true, cards: true }));
    expect(opts.deliveryNote).toMatch(/posted automatically/);
    expect(opts.deliveryNote).toMatch(/show_card/);
    expect(opts.toolAllowlist).toEqual([...NOTIFY_ROUTINE_TOOLS, 'mcp__zora-tools__show_card']);
    expect(typeof opts.onReplyCard).toBe('function');
  });

  it('#374: no card is offered when the target cannot show one', async () => {
    const submit = vi.fn().mockResolvedValue('ok');
    const deliver = Object.assign(vi.fn().mockResolvedValue(undefined), { showsCards: () => false });
    const m = new RoutineManager(submit, base, 1000, () => deliver);
    await m.runRoutine(def());
    const opts = submit.mock.calls[0]![0];
    expect(opts.deliveryNote).toMatch(/posted automatically/);
    expect(opts.deliveryNote).not.toMatch(/show_card/);
    expect(opts.toolAllowlist).toEqual([...NOTIFY_ROUTINE_TOOLS]);
    expect(opts.onReplyCard).toBeUndefined();
  });

  it('#374: a routine that acts is not told its tools are refused', () => {
    const note = routineDeliveryNote('r', HERE, { reportOnly: false, cards: false });
    expect(note).toMatch(/posted automatically/);
    expect(note).not.toMatch(/refused|no send tool/);
  });

  it('#374: a card laid out by the run is posted with the result', async () => {
    const card = { title: 'Update', blocks: [{ type: 'text', markdown: '**green**' }] };
    const submit = vi.fn().mockImplementation(async (opts: { onReplyCard?: (c: unknown) => void }) => {
      opts.onReplyCard?.(card);
      return 'Here is today.';
    });
    const deliver = Object.assign(vi.fn().mockResolvedValue(undefined), { showsCards: () => true });
    const m = new RoutineManager(submit, base, 1000, () => deliver);
    await m.runRoutine(def());
    expect(deliver).toHaveBeenCalledWith(HERE, 'Here is today.', card);
  });

  it('#374: buttons are dropped from a routine card; a card of only buttons is dropped', async () => {
    const mixed = { blocks: [{ type: 'text', markdown: 'hi' }, { type: 'buttons', options: [{ label: 'Yes' }] }] };
    const onlyButtons = { blocks: [{ type: 'buttons', options: [{ label: 'Yes' }] }] };
    const deliver = Object.assign(vi.fn().mockResolvedValue(undefined), { showsCards: () => true });
    for (const c of [mixed, onlyButtons]) {
      const submit = vi.fn().mockImplementation(async (opts: { onReplyCard?: (x: unknown) => void }) => { opts.onReplyCard?.(c); return 'text'; });
      await new RoutineManager(submit, base, 1000, () => deliver).runRoutine(def());
    }
    expect(deliver.mock.calls[0]).toEqual([HERE, 'text', { blocks: [{ type: 'text', markdown: 'hi' }] }]);
    expect(deliver.mock.calls[1]).toEqual([HERE, 'text']);
  });

  it('#374: with nothing to deliver, the run is not promised delivery', async () => {
    const submit = vi.fn().mockResolvedValue('ok');
    await new RoutineManager(submit, base, 1000, () => undefined).runRoutine(def());
    expect(submit.mock.calls[0]![0].prompt).toBe('report');
    expect(submit.mock.calls[0]![0].deliveryNote).toBeUndefined();
  });

  it('#374: a routine without post_to keeps its prompt and gets no show_card', async () => {
    const submit = vi.fn().mockResolvedValue('ok');
    const m = new RoutineManager(submit, base, 1000, () => Object.assign(vi.fn(), { showsCards: () => true }));
    await m.runRoutine({ routine: { name: 'q', schedule: '0 8 * * *', does: 'notify' }, task: { prompt: 'report' } } as RoutineDefinition);
    const opts = submit.mock.calls[0]![0];
    expect(opts.prompt).toBe('report');
    expect(opts.deliveryNote).toBeUndefined();
    expect(opts.toolAllowlist).toEqual([...NOTIFY_ROUTINE_TOOLS]);
    expect(opts.onReplyCard).toBeUndefined();
  });

  it('#380: only opted-in report runs get Gmail labelling, without send or local reads', async () => {
    const submit = vi.fn().mockResolvedValue('ok');
    const manager = new RoutineManager(submit, base);
    await manager.runRoutine(def({ reads_gmail: true, labels_gmail: false }));
    await manager.runRoutine(def({ labels_gmail: true }));
    expect(submit.mock.calls[0]![0].toolAllowlist).toEqual([...GMAIL_ROUTINE_TOOLS]);
    const triage = submit.mock.calls[1]![0].toolAllowlist;
    expect(triage).toContain('mcp__google__search_gmail_messages');
    expect(triage).toContain('mcp__google__modify_gmail_message_labels');
    for (const denied of ['mcp__google__send_gmail_message', 'Read', 'Bash']) {
      expect(triage).not.toContain(denied);
    }
  });

  it('#377: reads_gmail swaps the file reads for Gmail reads; a bad value rejects the routine', async () => {
    const submit = vi.fn().mockResolvedValue('ok');
    await new RoutineManager(submit, base, 1000, () => undefined).runRoutine(def({ reads_gmail: true }));
    expect(submit.mock.calls[0]![0].toolAllowlist).toEqual([...GMAIL_ROUTINE_TOOLS]);
    const dir = path.join(base, 'routines');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'g.toml'), smol.stringify({ routine: { name: 'g', schedule: '0 8 * * *', does: 'notify', reads_gmail: 'yes' }, task: { prompt: 'x' } }));
    const m = new RoutineManager(vi.fn(), base);
    await m.init();
    expect(m.isLoaded('g')).toBe(false);
    m.stopAll();
  });

  it('posts a short failure note when a run throws, and still throws', async () => {
    const submit = vi.fn().mockRejectedValue(new Error('provider down'));
    const deliver = vi.fn().mockResolvedValue(undefined);
    const m = new RoutineManager(submit, base, 1000, () => deliver);
    await expect(m.runRoutine(def())).rejects.toThrow('provider down');
    expect(deliver.mock.calls[0]![1]).toMatch(/did not finish: provider down/);
  });

  it('a delivery failure does not fail the run; no deliverer just logs', async () => {
    const submit = vi.fn().mockResolvedValue('ok');
    const m1 = new RoutineManager(submit, base, 1000, () => vi.fn().mockRejectedValue(new Error('slack down')));
    await expect(m1.runRoutine(def())).resolves.toBe('ok');
    const m2 = new RoutineManager(submit, base, 1000, () => undefined);
    await expect(m2.runRoutine(def())).resolves.toBe('ok');
  });

  it('rejects a created_by = "zora" file that claims to act or carries grants', async () => {
    const dir = path.join(base, 'routines');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'a.toml'), smol.stringify({ routine: { name: 'a', schedule: '0 8 * * *', created_by: 'zora' }, task: { prompt: 'x' } }));
    await fs.writeFile(path.join(dir, 'b.toml'), smol.stringify({
      routine: { name: 'b', schedule: '0 8 * * *', created_by: 'zora', does: 'notify', grants: [{ action: 'git_push', branches: ['main'], remotes: ['origin'] }] },
      task: { prompt: 'x' },
    }));
    await fs.writeFile(path.join(dir, 'c.toml'), smol.stringify({ routine: { name: 'c', schedule: '0 8 * * *', created_by: 'zora', does: 'notify' }, task: { prompt: 'x' } }));
    const m = new RoutineManager(vi.fn(), base);
    await m.init();
    expect(m.isLoaded('a')).toBe(false);
    expect(m.isLoaded('b')).toBe(false);
    expect(m.isLoaded('c')).toBe(true);
    m.stopAll();
  });

  it('rejects an unknown time zone or malformed post_to', async () => {
    expect(isValidTimeZone('America/Los_Angeles')).toBe(true);
    expect(isValidTimeZone('Mars/Base')).toBe(false);
    expect(isValidPostTo(HERE)).toBe(true);
    expect(isValidPostTo({ adapter: 'slack', channel: 'direct' })).toBe(false);
    expect(isValidPostTo({ adapter: 'slack', channel: 'C1 C2' })).toBe(false);
    const dir = path.join(base, 'routines');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'tz.toml'), smol.stringify({ routine: { name: 'tz', schedule: '0 8 * * *', timezone: 'Mars/Base' }, task: { prompt: 'x' } }));
    const m = new RoutineManager(vi.fn(), base);
    await m.init();
    expect(m.isLoaded('tz')).toBe(false);
    m.stopAll();
  });
});

describe('routine tools are owner defaults (#353)', () => {
  it('pinned to zora-tools', () => {
    for (const n of ['create_routine', 'list_routines', 'stop_routine']) {
      expect(isOwnerDefaultTool(qualifyZoraToolName(n))).toBe(true);
      expect(isOwnerDefaultTool(n)).toBe(false);
    }
  });
});
