/**
 * Single source of truth for default model IDs (#255).
 *
 * These were previously hard-coded in claude-provider.ts, init-command.ts,
 * quarantine-processor.ts and channel-identity-registry.ts and drifted apart.
 * Import from here; do not write model-id literals elsewhere in src/.
 */

/** Default model for the claude-sdk provider (main task path). */
export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';

/** Default model for the CaMeL-style quarantine LLM (small, tool-less, cheap). */
export const DEFAULT_QUARANTINE_MODEL = 'claude-haiku-5-5';

/** Default model written by `zora-agent init` for the gemini-cli provider. */
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-pro';

/**
 * Default model for the ollama provider (#260). Switched from glm-5.3:cloud
 * after the Dec 2026 bake-off rerun (5 repeats): tied at 20/20 on tool use and
 * recall, lowest latency, and about 4x cheaper per successful task on
 * ollama.com's per-token prices ($0.30/$1.20 vs $1.40/$4.40 per 1M). Pinned to
 * the tested 1017 tag so the default doesn't move silently. glm-5.3:cloud
 * stays a valid `model` value. Served by ollama.com on Rich's Ollama plan; a
 * local-only install should set `model` to something it has pulled.
 */
export const DEFAULT_OLLAMA_MODEL = 'deepseek-v4.1-flash:1017-cloud';

/**
 * Default model for the consult_advisor tool (#261). Richard's pick: Fable.
 * The advisor is a tool-less, text-only frontier call made by an Ollama-first
 * executor at hard decision points; it never acts.
 */
export const DEFAULT_ADVISOR_MODEL = 'claude-fable-5-2';
