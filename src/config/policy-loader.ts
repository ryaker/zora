/**
 * Policy Loader — centralized TOML → ZoraPolicy parsing.
 *
 * Replaces duplicated policy parsing in cli/index.ts and cli/daemon.ts.
 * Handles backward compatibility: missing sections use safe defaults.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ZoraPolicy } from '../types.js';
import { deepMerge } from './loader.js';

/**
 * Load and parse a ZoraPolicy from a TOML file.
 * Throws if the file does not exist.
 */
export async function loadPolicy(policyPath: string): Promise<ZoraPolicy> {
  if (!fs.existsSync(policyPath)) {
    throw new Error(`Policy file not found at ${policyPath}. Run \`zora init\` first.`);
  }

  const { parse: parseTOML } = await import('smol-toml');
  const raw = parseTOML(fs.readFileSync(policyPath, 'utf-8')) as Record<string, unknown>;
  return parsePolicy(raw);
}

/**
 * Parse a ZoraPolicy from raw TOML data.
 * Applies safe defaults for any missing sections or fields.
 */
export function parsePolicy(raw: Record<string, unknown>): ZoraPolicy {
  const fsPol = raw['filesystem'] as Record<string, unknown> | undefined;
  const shPol = raw['shell'] as Record<string, unknown> | undefined;
  const actPol = raw['actions'] as Record<string, unknown> | undefined;
  const netPol = raw['network'] as Record<string, unknown> | undefined;
  const budPol = raw['budget'] as Record<string, unknown> | undefined;
  const dryPol = raw['dry_run'] as Record<string, unknown> | undefined;

  return {
    filesystem: {
      allowed_paths: (fsPol?.['allowed_paths'] as string[]) ?? [],
      denied_paths: (fsPol?.['denied_paths'] as string[]) ?? [],
      resolve_symlinks: (fsPol?.['resolve_symlinks'] as boolean) ?? true,
      follow_symlinks: (fsPol?.['follow_symlinks'] as boolean) ?? false,
    },
    shell: {
      mode: (shPol?.['mode'] as 'allowlist' | 'denylist' | 'deny_all') ?? 'allowlist',
      allowed_commands: (shPol?.['allowed_commands'] as string[]) ?? ['ls', 'npm', 'git'],
      denied_commands: (shPol?.['denied_commands'] as string[]) ?? [],
      split_chained_commands: (shPol?.['split_chained_commands'] as boolean) ?? true,
      max_execution_time: (shPol?.['max_execution_time'] as string) ?? '1m',
      // #PRNUM: anything but the two explicit values means the default, "auto".
      ...(shPol?.['sandbox'] === 'required' || shPol?.['sandbox'] === 'off' ? { sandbox: shPol['sandbox'] as 'required' | 'off' } : {}),
    },
    actions: {
      reversible: (actPol?.['reversible'] as string[]) ?? [],
      irreversible: (actPol?.['irreversible'] as string[]) ?? [],
      always_flag: (actPol?.['always_flag'] as string[]) ?? [],
      scores: (actPol?.['scores'] as Record<string, number>) ?? undefined,
      // #200: unset keeps the scorer's default human-only kinds.
      human_only: Array.isArray(actPol?.['human_only']) ? (actPol!['human_only'] as string[]) : undefined,
      thresholds: {
        warn: (actPol?.['thresholds'] as Record<string, number> | undefined)?.['warn'] ?? 40,
        flag: (actPol?.['thresholds'] as Record<string, number> | undefined)?.['flag'] ?? 65,
        auto_deny: (actPol?.['thresholds'] as Record<string, number> | undefined)?.['auto_deny'] ?? 95,
      },
    },
    network: {
      allowed_domains: (netPol?.['allowed_domains'] as string[]) ?? [],
      denied_domains: (netPol?.['denied_domains'] as string[]) ?? [],
      max_request_size: (netPol?.['max_request_size'] as string) ?? '10mb',
    },
    ...(budPol ? {
      budget: {
        max_actions_per_session: (budPol['max_actions_per_session'] as number) ?? 0,
        max_actions_per_type: (budPol['max_actions_per_type'] as Record<string, number>) ?? {},
        token_budget: (budPol['token_budget'] as number) ?? 0,
        on_exceed: (budPol['on_exceed'] as 'block' | 'flag') ?? 'block',
      },
    } : {}),
    ...(dryPol ? {
      dry_run: {
        enabled: (dryPol['enabled'] as boolean) ?? false,
        tools: (dryPol['tools'] as string[]) ?? [],
        audit_dry_runs: (dryPol['audit_dry_runs'] as boolean) ?? true,
      },
    } : {}),
  };
}

/**
 * Resolve policy via two-layer merge: global → project.
 *
 * Resolution order:
 *   1. ~/.zora/policy.toml (global, required)
 *   2. <projectDir>/.zora/policy.toml (project overrides, optional)
 *
 * Deep-merges policy sections so a project only needs to override
 * the specific fields it cares about (e.g. filesystem.allowed_paths).
 */
export async function resolvePolicy(options?: {
  cwd?: string;
  projectDir?: string;
}): Promise<ZoraPolicy> {
  const globalPath = path.join(os.homedir(), '.zora', 'policy.toml');
  const projectBase = options?.projectDir ?? options?.cwd ?? process.cwd();
  const projectPath = path.join(projectBase, '.zora', 'policy.toml');

  // Global policy is the base (required)
  const policy = await loadPolicy(globalPath);

  // Overlay project policy if it exists and is different from global.
  // Merge RAW project data (not parsed) over the parsed global policy
  // so that only fields explicitly set in the project file override global values.
  // If we parsed both and merged, the project's safe defaults would clobber
  // the global's real values (e.g. empty denied_paths replacing real ones).
  if (
    fs.existsSync(projectPath) &&
    path.resolve(projectPath) !== path.resolve(globalPath)
  ) {
    const { parse: parseTOML } = await import('smol-toml');
    const projectRaw = parseTOML(fs.readFileSync(projectPath, 'utf-8')) as Record<string, unknown>;

    const merged = deepMerge(
      policy as unknown as Record<string, unknown>,
      projectRaw,
    ) as unknown as ZoraPolicy;

    return merged;
  }

  return policy;
}
