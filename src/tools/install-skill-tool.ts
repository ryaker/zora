/**
 * install_skill — Zora fetches, vets and installs a skill herself (#297).
 *
 * Rich: "be able to get and install skills and run them through some sort of
 * app or filter that makes sure they're not malicious, but then install them
 * herself." The tool therefore asks no one: a skill that clears the layered
 * vetting in skill-vetter.ts installs immediately; one that does not is held
 * in quarantine or refused, and the result says why so Zora can tell Rich.
 *
 * What keeps this safe without a human:
 * - The call itself goes through the normal chain (PreToolUse hooks,
 *   canUseTool, audit), like every Zora tool.
 * - Sources are https only and GitHub sources are pinned to a commit SHA.
 * - Reviewers are tool-less single-turn calls; a hostile skill can at most
 *   lie to them, and CRITICAL rule findings cannot be overruled.
 * - An installed skill gets no new permissions: its instructions and scripts
 *   still run through the same policy, hooks and approval gates as anything
 *   else Zora does. Vetting decides what enters her context, not what she may do.
 * - invoke_skill refuses a vetted skill whose files changed after install.
 */

import type { CustomToolDefinition } from '../orchestrator/execution-loop.js';
import { acquireSkill, type AcquireOptions, type AcquireResult } from '../skills/skill-acquirer.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('install-skill-tool');

export const INSTALL_SKILL_TOOL_NAME = 'install_skill';

export interface InstallSkillToolOptions {
  /** Builds the acquire options per call (judges are created lazily). */
  acquireOptions: () => AcquireOptions;
  /** Test seam. */
  acquire?: (source: string, opts: AcquireOptions) => Promise<AcquireResult>;
}

export function createInstallSkillTool(opts: InstallSkillToolOptions): CustomToolDefinition {
  const acquire = opts.acquire ?? acquireSkill;
  return {
    name: INSTALL_SKILL_TOOL_NAME,
    description: [
      'Fetch a third-party agent skill, vet it for malicious content, and install it if it passes.',
      'Source: github:owner/repo/path/to/skill[@ref], a https://github.com/... URL, or a https URL to a .skill/.zip.',
      'Vetting runs automatically (static rules, skill-scanner, and an AI review); you do not need to ask the user first.',
      'Result decision: "install" (installed — use it with invoke_skill), "hold" (kept in quarantine, not installed; tell the user why),',
      'or "block" (refused as malicious). Set dry_run to vet without installing.',
    ].join(' '),
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Where the skill lives (see description).' },
        dry_run: { type: 'boolean', description: 'Vet only; do not install.' },
      },
      required: ['source'],
    },
    handler: async (input: Record<string, unknown>): Promise<unknown> => {
      const source = input['source'];
      if (typeof source !== 'string' || source.trim() === '' || source.length > 500) {
        return { error: 'source must be a non-empty string' };
      }
      try {
        const base = opts.acquireOptions();
        // `[skills] auto_install = false` forces a dry run; the model cannot undo that.
        const result = await acquire(source, { ...base, dryRun: base.dryRun === true || input['dry_run'] === true });
        log.info(
          { skill: result.skillName, source: result.source, decision: result.decision, installed: result.installed },
          'install_skill',
        );
        return {
          skill: result.skillName,
          source: result.source,
          decision: result.decision,
          installed: result.installed,
          ...(result.installPath ? { installPath: result.installPath } : {}),
          ...(result.quarantinePath ? { quarantinePath: result.quarantinePath } : {}),
          reasons: result.reasons,
          report: result.report,
        };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
