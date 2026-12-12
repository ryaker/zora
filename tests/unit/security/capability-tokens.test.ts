import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createCapabilityToken,
  enforceCapability,
  isTokenExpired,
} from '../../../src/security/capability-tokens.js';
import type { ZoraPolicy } from '../../../src/types.js';
import type { WorkerCapabilityToken } from '../../../src/types.js';

function makePolicy(): ZoraPolicy {
  return {
    filesystem: {
      allowed_paths: ['~/Projects', '/tmp/zora'],
      denied_paths: ['~/.ssh'],
      resolve_symlinks: true,
      follow_symlinks: false,
    },
    shell: {
      mode: 'allowlist',
      allowed_commands: ['npm', 'git', 'ls'],
      denied_commands: ['sudo', 'rm'],
      split_chained_commands: true,
      max_execution_time: '5m',
    },
    actions: {
      reversible: [],
      irreversible: [],
      always_flag: [],
    },
    network: {
      allowed_domains: [],
      denied_domains: [],
      max_request_size: '1mb',
    },
  };
}

describe('createCapabilityToken', () => {
  it('creates a token with policy-derived values', () => {
    const token = createCapabilityToken('job-123', makePolicy());

    expect(token.jobId).toBe('job-123');
    expect(token.allowedPaths).toEqual(['~/Projects', '/tmp/zora']);
    expect(token.deniedPaths).toEqual(['~/.ssh']);
    expect(token.allowedCommands).toEqual(['npm', 'git', 'ls']);
    expect(token.maxExecutionTime).toBe(300_000); // 5m in ms
  });

  it('applies overrides to the token', () => {
    const token = createCapabilityToken('job-456', makePolicy(), {
      allowedPaths: ['/custom/path'],
      allowedTools: ['read_file', 'write_file'],
    });

    expect(token.allowedPaths).toEqual(['/custom/path']);
    expect(token.allowedTools).toEqual(['read_file', 'write_file']);
    expect(token.deniedPaths).toEqual(['~/.ssh']); // unchanged
  });

  it('sets createdAt and expiresAt', () => {
    const before = Date.now();
    const token = createCapabilityToken('job-789', makePolicy());
    const after = Date.now();

    expect(token.createdAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(token.createdAt.getTime()).toBeLessThanOrEqual(after);
    expect(token.expiresAt.getTime()).toBeGreaterThan(token.createdAt.getTime());
  });
});

describe('enforceCapability', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows access to permitted paths', () => {
    const token = createCapabilityToken('job-1', makePolicy());
    const result = enforceCapability(token, { type: 'path', target: '~/Projects/app' });
    expect(result.allowed).toBe(true);
  });

  it('denies access to denied paths', () => {
    const token = createCapabilityToken('job-1', makePolicy());
    const result = enforceCapability(token, { type: 'path', target: '~/.ssh/id_rsa' });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('denied');
  });

  it('denies access to paths not in allowed list', () => {
    const token = createCapabilityToken('job-1', makePolicy());
    const result = enforceCapability(token, { type: 'path', target: '/etc/passwd' });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('not in token');
  });

  it('allows permitted commands', () => {
    const token = createCapabilityToken('job-1', makePolicy());
    const result = enforceCapability(token, { type: 'command', target: 'npm install' });
    expect(result.allowed).toBe(true);
  });

  it('denies unpermitted commands', () => {
    const token = createCapabilityToken('job-1', makePolicy());
    const result = enforceCapability(token, { type: 'command', target: 'sudo rm -rf /' });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('sudo');
  });

  it('allows all tools when no tools are specified', () => {
    const token = createCapabilityToken('job-1', makePolicy());
    const result = enforceCapability(token, { type: 'tool', target: 'any_tool' });
    expect(result.allowed).toBe(true);
  });

  it('restricts tools when allowedTools is set', () => {
    const token = createCapabilityToken('job-1', makePolicy(), {
      allowedTools: ['read_file'],
    });

    const allowed = enforceCapability(token, { type: 'tool', target: 'read_file' });
    expect(allowed.allowed).toBe(true);

    const denied = enforceCapability(token, { type: 'tool', target: 'delete_file' });
    expect(denied.allowed).toBe(false);
  });

  it('denies actions on expired tokens', () => {
    const token = createCapabilityToken('job-1', makePolicy());
    // Manually expire the token
    token.expiresAt = new Date(Date.now() - 1000);

    const result = enforceCapability(token, { type: 'path', target: '~/Projects/app' });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('expired');
  });
});

describe('isTokenExpired', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns false for fresh tokens', () => {
    const token = createCapabilityToken('job-1', makePolicy());
    expect(isTokenExpired(token)).toBe(false);
  });

  it('returns true for expired tokens', () => {
    const token: WorkerCapabilityToken = {
      jobId: 'old-job',
      allowedPaths: [],
      deniedPaths: [],
      allowedCommands: [],
      allowedTools: [],
      maxExecutionTime: 60_000,
      createdAt: new Date('2020-01-01'),
      expiresAt: new Date('2020-01-01T00:30:00'),
    };
    expect(isTokenExpired(token)).toBe(true);
  });
});

describe('NOTIFY_ROUTINE_TOOLS (#202)', () => {
  it('allows read/memory tools in SDK and MCP spellings, denies shell/write/network/spawn', async () => {
    const { NOTIFY_ROUTINE_TOOLS } = await import('../../../src/security/tool-names.js');
    const token = createCapabilityToken('job-notify', makePolicy(), { allowedTools: [...NOTIFY_ROUTINE_TOOLS] });
    for (const ok of ['Read', 'Grep', 'Glob', 'mcp__zora-tools__memory_search', 'mcp__zora-tools__graph_recall']) {
      expect(enforceCapability(token, { type: 'tool', target: ok }).allowed).toBe(true);
    }
    for (const bad of ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'mcp__zora-tools__memory_save', 'mcp__zora-tools__delegate_to_subagent']) {
      expect(enforceCapability(token, { type: 'tool', target: bad }).allowed).toBe(false);
    }
  });

  it('#377: a Gmail routine reads Gmail on the google connector only, and no local files', async () => {
    const { GMAIL_ROUTINE_TOOLS, NOTIFY_ROUTINE_TOOLS } = await import('../../../src/security/tool-names.js');
    const token = createCapabilityToken('job-gmail', makePolicy(), { allowedTools: [...GMAIL_ROUTINE_TOOLS] });
    for (const ok of ['mcp__google__search_gmail_messages', 'mcp__google__get_gmail_message_content', 'mcp__google__get_gmail_messages_content_batch',
      'mcp__google__get_gmail_thread_content', 'mcp__google__get_gmail_threads_content_batch', 'mcp__google__list_gmail_labels',
      'mcp__zora-tools__memory_search', 'mcp__zora-tools__github_api']) {
      expect(enforceCapability(token, { type: 'tool', target: ok }).allowed).toBe(true);
    }
    for (const bad of ['mcp__google__send_gmail_message', 'mcp__google__draft_gmail_message', 'mcp__google__manage_gmail_label',
      'mcp__google__manage_gmail_filter', 'mcp__google__modify_gmail_message_labels', 'mcp__google__batch_modify_gmail_message_labels',
      'mcp__google__get_gmail_attachment_content', 'mcp__google__search_drive_files',
      'mcp__other__search_gmail_messages', 'search_gmail_messages',
      'Read', 'Grep', 'Glob', 'mcp__zora-tools__read_file', 'Bash']) {
      expect(enforceCapability(token, { type: 'tool', target: bad }).allowed).toBe(false);
    }
    // A plain report routine gets no Gmail.
    const plain = createCapabilityToken('job-notify', makePolicy(), { allowedTools: [...NOTIFY_ROUTINE_TOOLS] });
    expect(enforceCapability(plain, { type: 'tool', target: 'mcp__google__search_gmail_messages' }).allowed).toBe(false);
  });

  it('Gmail triage routine gets relabel, draft, label/filter management and attachment reads on google only; no send, no other server', async () => {
    const { GMAIL_LABEL_ROUTINE_TOOLS, GMAIL_ROUTINE_TOOLS } = await import('../../../src/security/tool-names.js');
    const token = createCapabilityToken('job-triage', makePolicy(), { allowedTools: [...GMAIL_LABEL_ROUTINE_TOOLS] });
    for (const ok of ['mcp__google__modify_gmail_message_labels', 'mcp__google__draft_gmail_message', 'mcp__google__manage_gmail_label', 'mcp__google__manage_gmail_filter', 'mcp__google__get_gmail_attachment_content', 'mcp__google__batch_modify_gmail_message_labels', 'mcp__google__search_gmail_messages']) {
      expect(enforceCapability(token, { type: 'tool', target: ok }).allowed).toBe(true);
    }
    for (const bad of ['mcp__google__send_gmail_message',
      'mcp__other__modify_gmail_message_labels', 'modify_gmail_message_labels', 'Read', 'Bash']) {
      expect(enforceCapability(token, { type: 'tool', target: bad }).allowed).toBe(false);
    }
    const readOnly = createCapabilityToken('job-read', makePolicy(), { allowedTools: [...GMAIL_ROUTINE_TOOLS] });
    expect(enforceCapability(readOnly, { type: 'tool', target: 'mcp__google__modify_gmail_message_labels' }).allowed).toBe(false);
  });

  it('a token without an allowlist stays open (act routines unchanged)', () => {
    const token = createCapabilityToken('job-act', makePolicy());
    expect(enforceCapability(token, { type: 'tool', target: 'Bash' }).allowed).toBe(true);
  });
});
