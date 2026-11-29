/**
 * Per-job scoped action grants (#233).
 *
 * A grant lets one job run a named, otherwise approval-gated action without a
 * prompt each time ("push to agent/*", not "ask on every push"). It is stored on
 * the job's capability token, set by trusted code (SubmitTaskOptions), never by
 * model-supplied input.
 *
 * Invariants:
 *  - A grant only ever skips the *approval prompt* for an action. Path/command
 *    validation, auto_deny, budgets and drift checks all still run first/after.
 *    It cannot allow anything policy.toml forbids (narrow-only).
 *  - Fail closed: anything ambiguous (compound shell, force flags, bare
 *    `git push`, missing constraints) does not match, so the normal approval runs.
 */

export interface ActionGrant {
  /** Stable id, written to the log with every action it covers. */
  id: string;
  /**
   * Action key, as classified by PolicyEngine (e.g. `git_push`).
   * WARNING: only git_push and send_message have constraint matching. A grant for any other action
   * covers EVERY instance of it for the job, i.e. it is a blanket for that action.
   * Add constraints for an action here before granting it from a submitter.
   */
  action: string;
  /** git_push only: branch globs (`*` wildcard) the push may target. Required for git_push. */
  branches?: string[];
  /** git_push only: remote names the push may target. Required for git_push (URLs never match). */
  remotes?: string[];
  /**
   * send_message only (#309): exact destination ids (channel/chat/recipient) the
   * send may target. Required; no globs, so `#ops` never covers `#ops-private`.
   */
  destinations?: string[];
}

/** Argument keys that name where a send goes. A send naming none of them never matches. */
const DESTINATION_KEYS = ['channel', 'channel_id', 'chat_id', 'to', 'recipient', 'recipients', 'cc', 'bcc'];

/**
 * Key names that look like they route a message to someone/somewhere. Any such
 * key that is not in DESTINATION_KEYS makes the send unmatchable (#313): we cannot
 * tell what it targets, so a grant on a listed key must not cover it.
 */
const DEST_LIKE_RE = /(^to$|recipient|receiver|user|email|mail|address|phone|number|conversation|channel|chat|dest|target|group|member|participant|handle|mention|webhook|url|contact|room|team|workspace|dm$|^dm)/i;

/**
 * Every destination a send names, or null when it names none or anything
 * unparseable (non-string value, empty entry): fail closed so the prompt runs.
 */
export function extractSendDestinations(input: Record<string, unknown>): string[] | null {
  const out: string[] = [];
  for (const key of Object.keys(input)) {
    if (!DESTINATION_KEYS.includes(key) && DEST_LIKE_RE.test(key)) return null;
  }
  for (const key of DESTINATION_KEYS) {
    const v = input[key];
    if (v === undefined || v === null) continue;
    const vals = Array.isArray(v) ? v : [v];
    for (const x of vals) {
      if (typeof x !== 'string' || !x.trim()) return null;
      out.push(x.trim());
    }
  }
  return out.length ? out : null;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/** Characters that let one shell string run more than the command we parsed. */
const COMPOUND_RE = /[;&|`$<>\n\r(){}]/;
/** The only push flags that do not widen what is pushed or rewrite remote history. */
const SAFE_PUSH_FLAGS = new Set(['-u', '--set-upstream', '--no-verify']);

/** Parse `git push [flags] <remote> <branch>...`; null when anything is ambiguous. */
export function parseGitPush(command: string): { remote: string; branches: string[] } | null {
  if (COMPOUND_RE.test(command)) return null;
  const args = command.trim().split(/\s+/);
  if (args[0] !== 'git' || args[1] !== 'push') return null;
  const positional: string[] = [];
  for (const a of args.slice(2)) {
    if (a.startsWith('-')) {
      if (!SAFE_PUSH_FLAGS.has(a)) return null;
    } else {
      positional.push(a);
    }
  }
  if (positional.length < 2) return null; // bare `git push` / no explicit branch
  const [remote, ...refspecs] = positional as [string, ...string[]];
  // Review (#271): only a configured remote *name* counts. A URL or path as the
  // "remote" would push the repo to an arbitrary host with no prompt.
  if (!/^[A-Za-z0-9._-]+$/.test(remote) || remote.startsWith('-')) return null;
  const branches: string[] = [];
  for (const spec of refspecs) {
    if (spec.startsWith('+') || spec.startsWith(':')) return null; // force / delete
    const dst = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec;
    if (!dst || (dst.startsWith('refs/') && !dst.startsWith('refs/heads/'))) return null;
    branches.push(dst.replace(/^refs\/heads\//, ''));
  }
  return { remote, branches };
}

/** The first grant that covers this action, or null (=> normal approval applies). */
export function findCoveringGrant(
  grants: readonly ActionGrant[] | undefined,
  action: string,
  toolInput: Record<string, unknown>,
): ActionGrant | null {
  if (!grants?.length) return null;
  for (const g of grants) {
    if (g.action !== action) continue;
    if (action === 'git_push') {
      if (!g.branches?.length) continue; // an unconstrained push grant is never valid
      const parsed = parseGitPush(typeof toolInput['command'] === 'string' ? toolInput['command'] : '');
      if (!parsed) continue;
      // Required: without it the grant would also cover `git push https://any-host/x.git`.
      if (!g.remotes?.length || !g.remotes.includes(parsed.remote)) continue;
      const res = g.branches.map(globToRegExp);
      if (parsed.branches.every(b => res.some(r => r.test(b)))) return g;
      continue;
    }
    if (action === 'send_message') {
      if (!g.destinations?.length) continue; // an unconstrained send grant is never valid
      const dests = extractSendDestinations(toolInput);
      if (dests && dests.every(d => g.destinations!.includes(d))) return g;
      continue;
    }
    return g;
  }
  return null;
}
