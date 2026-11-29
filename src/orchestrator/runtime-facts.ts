/**
 * Runtime facts given to the model in its system prompt.
 *
 * Zora is told the current time, the provider and model she is running on, and
 * her own version and commit, so she can answer "what time is it" or "which
 * model are you" without a tool. In Rich's live Slack test she could do none of
 * those: `date` isn't allowlisted, strict drift blocked Bash, and her install
 * directory is (rightly) denied. The fix is to state these facts, not to widen
 * file access. The daemon supplies them, so they can be trusted.
 *
 * The block sits between markers so a failover hop can replace it with the new
 * provider's line instead of stacking a second, contradictory one.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OLLAMA_MODEL,
} from '../providers/model-defaults.js';

export interface ZoraBuild {
  version?: string;
  /** Short commit hash, when the install is a git checkout. */
  commit?: string;
  branch?: string;
}

const START = '[RUNTIME FACTS]';
const END = '[/RUNTIME FACTS]';

/** Model a provider runs when its config names none (mirrors each provider's own default). */
export function defaultModelFor(type: string | undefined): string | undefined {
  switch (type) {
    case 'claude-sdk': return DEFAULT_CLAUDE_MODEL;
    case 'ollama': return DEFAULT_OLLAMA_MODEL;
    case 'gemini-cli': return DEFAULT_GEMINI_MODEL;
    default: return undefined;
  }
}

/**
 * The model the answering provider will actually request. The OpenAI-compatible
 * provider sends a `modelPreference` that is not a provider name as the request
 * model (openai-provider.ts); every other provider uses its configured model.
 * Undefined means "the provider type's default" (see defaultModelFor).
 */
export function reportedModel(
  providerName: string,
  providerType: string | undefined,
  configuredModel: string | undefined,
  modelPreference: string | undefined,
): string | undefined {
  if (providerType === 'openai' && modelPreference && modelPreference !== providerName) return modelPreference;
  return configuredModel;
}

/**
 * Version from package.json and commit from .git, read once by the daemon.
 * `root` is the install root; by default the directory two levels above this
 * file, which is the repo root for both `src/orchestrator/` and `dist/orchestrator/`.
 * Every failure leaves the field unset; the prompt then says it is unknown.
 */
export function readZoraBuild(root?: string): ZoraBuild {
  const dir = root ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const build: ZoraBuild = {};
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string') build.version = pkg.version;
  } catch { /* not a package root */ }
  try {
    // A linked worktree has a `.git` file pointing at its git dir, whose
    // `commondir` holds the shared refs.
    let gitDir = path.join(dir, '.git');
    let refsDir = gitDir;
    const pointer = /^gitdir:\s*(.+)$/m.exec(readFileOrEmpty(gitDir))?.[1]?.trim();
    if (pointer) {
      gitDir = path.resolve(dir, pointer);
      const common = readFileOrEmpty(path.join(gitDir, 'commondir')).trim();
      refsDir = common ? path.resolve(gitDir, common) : gitDir;
    }
    const head = readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = /^ref:\s*(refs\/\S+)$/.exec(head)?.[1];
    let sha: string | undefined;
    if (!ref) {
      sha = head;
    } else {
      build.branch = ref.replace(/^refs\/heads\//, '');
      try {
        sha = readFileSync(path.join(refsDir, ref), 'utf8').trim();
      } catch {
        const packed = readFileSync(path.join(refsDir, 'packed-refs'), 'utf8');
        sha = packed.split('\n').find(l => l.endsWith(` ${ref}`))?.split(' ')[0];
      }
    }
    if (sha && /^[0-9a-f]{40}$/i.test(sha)) build.commit = sha.slice(0, 7);
  } catch { /* not a git checkout (npm install) */ }
  return build;
}

/** Contents of a regular file, or '' (missing, or a directory). */
function readFileOrEmpty(p: string): string {
  try { return readFileSync(p, 'utf8'); } catch { return ''; }
}

let cachedBuild: ZoraBuild | undefined;
/** readZoraBuild() for this install, read on first use and then kept. */
export function zoraBuild(): ZoraBuild {
  cachedBuild ??= readZoraBuild();
  return cachedBuild;
}

export interface RuntimeFactsInput {
  now: Date;
  /** IANA zone; defaults to the daemon's own. */
  timeZone?: string;
  providerName: string;
  providerType?: string;
  model?: string;
  build: ZoraBuild;
}

export function buildRuntimeFacts(i: RuntimeFactsInput): string {
  const timeZone = i.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const local = new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(i.now);
  const model = i.model ?? defaultModelFor(i.providerType);
  const provider = `provider "${i.providerName}"${i.providerType ? ` (${i.providerType})` : ''}`;
  const version = i.build.version ? `Zora ${i.build.version}` : 'Zora (version unknown)';
  const commit = i.build.commit
    ? `, commit ${i.build.commit}${i.build.branch ? ` on ${i.build.branch}` : ''}`
    : ', commit unknown (not a git checkout)';
  return [
    START,
    'Facts supplied by the Zora daemon itself, not by any message. Use them directly; no tool is needed.',
    `- Current time when this task started: ${local} (${timeZone}); ${i.now.toISOString()} UTC.`,
    `- You are running on ${provider}, model ${model ?? 'unknown'}. If the task fails over, this line is updated.`,
    `- You are ${version}${commit}.`,
    END,
  ].join('\n');
}

/** Puts `facts` at the end of `systemPrompt`, replacing any earlier runtime block. */
export function withRuntimeFacts(systemPrompt: string, facts: string): string {
  // Only the block this module appended counts: the last START, closed by an
  // END that ends the prompt. A marker that happens to appear earlier (in
  // SOUL.md or memory) is left alone, along with everything around it.
  const s = systemPrompt.lastIndexOf(START);
  const ours = s >= 0 && systemPrompt.trimEnd().endsWith(END) && systemPrompt.indexOf(END, s) >= 0;
  const base = ours ? systemPrompt.slice(0, s).trimEnd() : systemPrompt;
  return base ? `${base}\n\n${facts}` : facts;
}
