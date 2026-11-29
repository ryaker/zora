/**
 * SkillInstaller — Extracts and installs .skill / .zip packages.
 *
 * A .skill file is a renamed .zip containing a skill directory:
 *   skill-name/
 *     SKILL.md      (required)
 *     scripts/      (optional)
 *     references/   (optional)
 *     assets/       (optional)
 *
 * Flow:
 *   1. Validate extension (.skill or .zip)
 *   2. Extract to temp dir
 *   3. Validate structure (SKILL.md present, name matches dir)
 *   4. Run security scan
 *   5. If clean (or --force): move to target skills dir
 *   6. Cleanup temp dir
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { extractSkillArchive } from './skill-archive.js';
import { scanSkillDir, formatScanReport, type FindingSeverity, SEVERITY_RANK } from './skill-scanner.js';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface InstallOptions {
  /** Install to .zora/skills/ (project-local) instead of ~/.claude/skills/ (global) */
  target?: 'global' | 'project';
  /** Block installs with findings at or above this severity (default: high) */
  severityThreshold?: FindingSeverity;
  /** Install despite security findings */
  force?: boolean;
  /** Scan only — do not install */
  dryRun?: boolean;
  /** Override project directory for 'project' target (defaults to cwd) */
  cwd?: string;
}

export interface InstallResult {
  skillName: string;
  installed: boolean;
  installPath?: string;
  scanPassed: boolean;
  report: string;
  blockedBy?: string;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function getTargetDir(options: InstallOptions): string {
  if (options.target === 'project') {
    return path.join(options.cwd ?? process.cwd(), '.zora', 'skills');
  }
  return path.join(os.homedir(), '.claude', 'skills');
}

/** Parse name from SKILL.md frontmatter */
export async function readSkillName(skillMdPath: string): Promise<string | null> {
  try {
    const content = await fs.readFile(skillMdPath, 'utf-8');
    const match = content.match(/^---\n[\s\S]*?name:\s*([^\n]+)/m);
    return match?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

// ─── Installer ───────────────────────────────────────────────────────────────

export async function installSkill(
  skillFilePath: string,
  options: InstallOptions = {}
): Promise<InstallResult> {
  const ext = path.extname(skillFilePath).toLowerCase();
  if (ext !== '.skill' && ext !== '.zip') {
    throw new Error(`Expected a .skill or .zip file, got: ${ext}`);
  }

  // 1. Extract to temp dir
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-skill-'));

  try {
    // #297: entry-by-entry extraction that refuses zip-slip paths, symlinks
    // and decompression bombs (AdmZip's extractAllTo trusts the archive).
    await extractSkillArchive(skillFilePath, tempDir);

    // 2. Find the skill directory inside the extracted content
    //    The archive should contain exactly one top-level directory.
    const entries = await fs.readdir(tempDir, { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory());

    if (dirs.length === 0) {
      throw new Error('Archive contains no directory. Expected: skill-name/SKILL.md');
    }
    if (dirs.length > 1) {
      throw new Error(
        `Archive contains ${dirs.length} top-level directories. Expected exactly one skill directory.`
      );
    }

    const skillDir = path.join(tempDir, dirs[0]!.name);
    const dirName = dirs[0]!.name;

    // 3. Validate SKILL.md present
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    try {
      await fs.access(skillMdPath);
    } catch {
      throw new Error(`Archive is missing SKILL.md in ${dirName}/. Not a valid skill package.`);
    }

    // 4. Validate name in SKILL.md matches directory name
    const declaredName = await readSkillName(skillMdPath);
    if (declaredName && declaredName !== dirName) {
      throw new Error(
        `SKILL.md declares name: "${declaredName}" but directory is named "${dirName}". ` +
        `Per spec, they must match.`
      );
    }

    const skillName = declaredName ?? dirName;

    // 5. Security scan
    const scanResult = await scanSkillDir(skillDir, {
      severityThreshold: options.severityThreshold ?? 'high',
    });
    const report = formatScanReport(scanResult);

    if (!scanResult.passed && !options.force) {
      const threshold = options.severityThreshold ?? 'high';
      const thresholdRank = SEVERITY_RANK[threshold] ?? 0;
      const blockedCount = scanResult.findings.filter(
        (f) => (SEVERITY_RANK[f.severity] ?? 0) >= thresholdRank
      ).length;
      return {
        skillName,
        installed: false,
        scanPassed: false,
        report,
        blockedBy: `${blockedCount} finding(s) at or above ${threshold} severity. Use --force to override.`,
      };
    }

    if (options.dryRun) {
      return {
        skillName,
        installed: false,
        scanPassed: scanResult.passed,
        report: report + '\n\n[dry-run] Scan complete. Not installed.',
      };
    }

    // 6. Atomic install
    const installPath = await placeSkillDir(skillDir, getTargetDir(options), dirName);

    return {
      skillName,
      installed: true,
      installPath,
      scanPassed: scanResult.passed,
      report,
    };
  } finally {
    // Always clean up temp dir
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

/**
 * Copy a staged skill directory into `targetBase/dirName`: copy to a hidden
 * staging sibling first, then swap it in, keeping the previous version as a
 * backup until the swap succeeds. Shared with the vetted install path (#297).
 */
export async function placeSkillDir(srcDir: string, targetBase: string, dirName: string): Promise<string> {
  await fs.mkdir(targetBase, { recursive: true });
  const installPath = path.join(targetBase, dirName);
  const stagingPath = path.join(targetBase, `.${dirName}.installing`);
  const backupPath = path.join(targetBase, `.${dirName}.previous`);
  await fs.rm(stagingPath, { recursive: true, force: true });
  await fs.cp(srcDir, stagingPath, { recursive: true });
  const hadPrevious = await fs.stat(installPath).then(() => true, () => false);
  if (!hadPrevious) {
    await fs.rename(stagingPath, installPath);
    return installPath;
  }
  // Replace without a window where neither version exists on failure:
  // move the old one aside, promote the new one, restore the old on error.
  await fs.rm(backupPath, { recursive: true, force: true });
  await fs.rename(installPath, backupPath);
  try {
    await fs.rename(stagingPath, installPath);
  } catch (err) {
    await fs.rename(backupPath, installPath).catch(() => {});
    await fs.rm(stagingPath, { recursive: true, force: true });
    throw err;
  }
  // #297 review: the swap has succeeded, so a failed cleanup must not
  // report failure (the caller would roll back the lock entry and leave the
  // new files without one). The leftover backup is removed on the next install.
  await fs.rm(backupPath, { recursive: true, force: true }).catch(() => {});
  return installPath;
}
