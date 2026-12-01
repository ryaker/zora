import { describe, it, expect, vi } from 'vitest';
import { ProviderPromptRunner, ProviderMismatchError } from '../../../src/orchestrator/provider-prompt-runner.js';
import type { LLMProvider } from '../../../src/types.js';

const provider = (name: string, rank: number, text: string) => {
  const execute = vi.fn(async function* () { yield { type: 'done', content: { text } }; });
  return { name, rank, isAvailable: async () => true, abort: async () => {}, execute } as unknown as LLMProvider & { execute: typeof execute };
};

describe('ProviderPromptRunner requireProvider (#341)', () => {
  it('throws ProviderMismatchError without calling any provider when the router picks another', async () => {
    const claude = provider('claude', 2, 'advice');
    const ollama = provider('ollama', 1, 'wrong model');
    const runner = new ProviderPromptRunner({
      selectProvider: async () => ollama,
      fallbackProviders: () => [claude],
      requireProvider: 'claude',
      systemPrompt: 's',
      jobLabel: 'advisor',
    });
    await expect(runner.run('q')).rejects.toBeInstanceOf(ProviderMismatchError);
    expect(ollama.execute).not.toHaveBeenCalled();
    expect(claude.execute).not.toHaveBeenCalled();
  });

  it('runs normally on the required provider and does not fall back from it', async () => {
    const claude = provider('claude', 2, 'advice');
    const runner = new ProviderPromptRunner({ selectProvider: async () => claude, requireProvider: 'claude', systemPrompt: 's', jobLabel: 'advisor' });
    expect(await runner.run('q')).toBe('advice');
  });
});
