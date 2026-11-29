import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildRuntimeFacts, readZoraBuild, withRuntimeFacts, defaultModelFor, reportedModel } from '../../../src/orchestrator/runtime-facts.js';
import { DEFAULT_OLLAMA_MODEL } from '../../../src/providers/model-defaults.js';

const SHA = '4a45bbb40e8a2ecd30e7c24af350035316967f0b';

function install(head: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'zora-build-'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.12.0' }));
  mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(path.join(dir, '.git', 'HEAD'), head);
  for (const [f, c] of Object.entries(files)) writeFileSync(path.join(dir, '.git', f), c);
  return dir;
}

describe('runtime facts', () => {
  it('states time, provider, model and version without any tool', () => {
    const facts = buildRuntimeFacts({
      now: new Date('2026-11-29T05:12:00Z'),
      timeZone: 'America/Los_Angeles',
      providerName: 'ollama-cloud',
      providerType: 'ollama',
      build: { version: '0.12.0', commit: '4a45bbb', branch: 'main' },
    });
    expect(facts).toContain('Sat, Nov 28, 2026');
    expect(facts).toContain('9:12');
    expect(facts).toContain('PST');
    expect(facts).toContain('2026-11-29T05:12:00.000Z');
    expect(facts).toContain(`provider "ollama-cloud" (ollama), model ${DEFAULT_OLLAMA_MODEL}`);
    expect(facts).toContain('Zora 0.12.0, commit 4a45bbb on main');
  });

  it('uses the configured model over the default, and says when things are unknown', () => {
    const facts = buildRuntimeFacts({ now: new Date(), providerName: 'x', model: 'm1', build: {} });
    expect(facts).toContain('model m1');
    expect(facts).toContain('version unknown');
    expect(facts).toContain('commit unknown');
    expect(defaultModelFor('echo')).toBeUndefined();
  });

  it('reports the model an OpenAI-compatible provider actually requests', () => {
    expect(reportedModel('openai', 'openai', 'm1', 'm2')).toBe('m2');
    expect(reportedModel('openai', 'openai', 'm1', 'openai')).toBe('m1'); // a provider name, not a model
    expect(reportedModel('openai', 'openai', 'm1', undefined)).toBe('m1');
    expect(reportedModel('ollama', 'ollama', 'glm', 'm2')).toBe('glm'); // only openai honours it
  });

  it('replaces the block on a failover hop instead of stacking a second one', () => {
    const a = withRuntimeFacts('You are Zora.', buildRuntimeFacts({ now: new Date(), providerName: 'ollama', build: {} }));
    const b = withRuntimeFacts(a, buildRuntimeFacts({ now: new Date(), providerName: 'claude', build: {} }));
    expect(b.match(/\[RUNTIME FACTS\]/g)).toHaveLength(1);
    expect(b).toContain('provider "claude"');
    expect(b).not.toContain('provider "ollama"');
    expect(b.startsWith('You are Zora.')).toBe(true);
  });

  it('leaves an earlier marker in SOUL or memory, and everything after it, alone', () => {
    const prompt = 'SOUL mentions [RUNTIME FACTS] here.\n\n[SECURITY] rules\n\nmemory';
    const a = withRuntimeFacts(prompt, buildRuntimeFacts({ now: new Date(), providerName: 'ollama', build: {} }));
    const b = withRuntimeFacts(a, buildRuntimeFacts({ now: new Date(), providerName: 'claude', build: {} }));
    expect(b.startsWith(prompt)).toBe(true);
    expect(b).toContain('provider "claude"');
    expect(b).not.toContain('provider "ollama"');
  });

  it('reads a linked worktree through its .git pointer and commondir', () => {
    const main = install('ref: refs/heads/main\n', { 'refs/heads/feature': `${SHA}\n` });
    const wtGit = path.join(main, '.git', 'worktrees', 'wt');
    mkdirSync(wtGit, { recursive: true });
    writeFileSync(path.join(wtGit, 'HEAD'), 'ref: refs/heads/feature\n');
    writeFileSync(path.join(wtGit, 'commondir'), '../..\n');
    const wt = mkdtempSync(path.join(tmpdir(), 'zora-wt-'));
    writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ version: '0.12.0' }));
    writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGit}\n`);
    expect(readZoraBuild(wt)).toEqual({ version: '0.12.0', commit: '4a45bbb', branch: 'feature' });
  });

  it('reads version and commit from a checkout: branch ref, packed ref, detached head', () => {
    expect(readZoraBuild(install('ref: refs/heads/main\n', { 'refs/heads/main': `${SHA}\n` })))
      .toEqual({ version: '0.12.0', commit: '4a45bbb', branch: 'main' });
    expect(readZoraBuild(install('ref: refs/heads/main\n', { 'packed-refs': `# pack-refs\n${SHA} refs/heads/main\n` })))
      .toEqual({ version: '0.12.0', commit: '4a45bbb', branch: 'main' });
    expect(readZoraBuild(install(`${SHA}\n`))).toEqual({ version: '0.12.0', commit: '4a45bbb' });
  });

  it('leaves fields unset rather than failing when there is no checkout', () => {
    expect(readZoraBuild(mkdtempSync(path.join(tmpdir(), 'zora-none-')))).toEqual({});
  });
});
