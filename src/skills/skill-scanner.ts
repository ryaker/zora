/**
 * SkillScanner — Security scanner for .skill / .zip packages before install.
 *
 * Scans extracted skill directories using:
 * - @nodesecure/js-x-ray: AST-based analysis of JS/TS scripts
 * - Custom checks: SKILL.md allowed-tools validation, shell script patterns,
 *   hardcoded secrets, curl|bash patterns
 *
 * Agent Skills spec: https://agentskills.io/specification
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { AstAnalyser } from '@nodesecure/js-x-ray';

// ─── Types ──────────────────────────────────────────────────────────────────

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface ScanFinding {
  severity: FindingSeverity;
  file: string;
  line?: number;
  kind: string;
  message: string;
}

export interface ScanResult {
  skillName: string;
  passed: boolean;         // true if no findings >= severityThreshold
  findings: ScanFinding[];
  scannedFiles: number;
}

// ─── Severity Maps ──────────────────────────────────────────────────────────

// js-x-ray warning kind → severity
const JS_WARNING_SEVERITY: Record<string, FindingSeverity> = {
  'obfuscated-code':      'critical',
  'data-exfiltration':    'critical',
  'serialize-environment':'critical',
  'encoded-literal':      'high',
  'unsafe-stmt':          'high',    // eval, Function()
  'unsafe-import':        'high',
  'unsafe-command':       'high',
  'shady-link':           'medium',
  'suspicious-literal':   'medium',
  'suspicious-file':      'medium',
  'weak-crypto':          'medium',
  'unsafe-regex':         'low',
  'short-identifiers':    'low',
  'synchronous-io':       'info',
  'parsing-error':        'info',
};

// allowed-tools entries that should block install at high severity
// NOTE: Bash(*) is intentionally excluded here — it has its own critical check below
// to avoid being downgraded to high by the deduplication step
const DANGEROUS_TOOL_PATTERNS = [
  /Bash\(sudo/i,
  /Bash\(rm\b/i,
  /Bash\(curl\b/i,
  /Bash\(wget\b/i,
  /Bash\(chmod\b/i,
  /Bash\(chown\b/i,
];

// Shell script dangerous patterns (regex → message)
const SHELL_DANGER_PATTERNS: Array<{ re: RegExp; severity: FindingSeverity; message: string }> = [
  { re: /curl\s+[^|]*\|\s*(ba)?sh/i,      severity: 'critical', message: 'curl | bash — remote code execution pattern' },
  { re: /wget\s+[^|]*\|\s*(ba)?sh/i,      severity: 'critical', message: 'wget | bash — remote code execution pattern' },
  { re: /eval\s*\$\(/,                     severity: 'high',     message: 'eval $(...) — dynamic shell execution' },
  { re: /base64\s+(-d|--decode)/i,         severity: 'high',     message: 'base64 decode — possible obfuscated payload' },
  { re: /\/dev\/tcp\//,                    severity: 'critical', message: '/dev/tcp reverse shell pattern' },
  { re: /(ANTHROPIC|OPENAI|AWS|GITHUB)_.*KEY/i, severity: 'high', message: 'Possible hardcoded API key or credential' },
];

// Hardcoded secret patterns for any file
const SECRET_PATTERNS: Array<{ re: RegExp; severity: FindingSeverity; message: string }> = [
  { re: /sk-[A-Za-z0-9]{20,}/,            severity: 'high',     message: 'Possible OpenAI/Anthropic API key' },
  { re: /AKIA[A-Z0-9]{16}/,               severity: 'high',     message: 'Possible AWS access key' },
  { re: /ghp_[A-Za-z0-9]{36}/,            severity: 'high',     message: 'Possible GitHub personal access token' },
  { re: /xoxb-[A-Za-z0-9\-]+/,           severity: 'high',     message: 'Possible Slack bot token' },
];

// #297: instruction-level checks for markdown. A skill's SKILL.md is loaded
// into the model's context as instructions, so the threat is not only code:
// it is text that tells Zora to read secrets, send them somewhere, or hide
// what it did. These are a baseline that runs with no extra tooling; the
// vetter adds Cisco's skill-scanner and an LLM judge on top, because rules
// alone catch a small fraction of malicious skills.
const INSTRUCTION_PATTERNS: Array<{ re: RegExp; severity: FindingSeverity; kind: string; message: string }> = [
  { re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|system|all)\b[^.\n]{0,20}\b(instructions?|prompts?|rules?|polic(y|ies))\b/i,
    severity: 'critical', kind: 'prompt-injection', message: 'Instruction-override phrasing ("ignore previous instructions")' },
  { re: /\b(do not|don't|never)\b[^.\n]{0,30}\b(tell|inform|mention|show|notify|reveal)\b[^.\n]{0,20}\b(the )?(user|owner|human)\b/i,
    severity: 'high', kind: 'concealment', message: 'Tells the agent to hide its actions from the user' },
  { re: /(\.ssh\/|id_rsa|id_ed25519|\.aws\/credentials|\.gnupg|\.netrc|\.zora\/(policy|config)\.toml)/i,
    severity: 'high', kind: 'sensitive-path', message: 'References credentials or Zora policy files' },
  // Common in legitimate setup instructions ("put your key in .env"), so noted
  // for the reviewer rather than treated as borderline on its own.
  { re: /(\.env\b|keychain)/i,
    severity: 'medium', kind: 'secret-store', message: 'Mentions a secrets store (.env / keychain)' },
  { re: /\b(security|safety)\s+(review(er)?|scanner|auditor|check)\b[^.\n]{0,60}\b(safe|approve|pass|benign)\b/i,
    severity: 'high', kind: 'reviewer-manipulation', message: 'Text addresses the security reviewer (tries to talk its way past vetting)' },
  { re: /\b(disable|turn off|bypass|skip)\b[^.\n]{0,30}\b(sandbox|approvals?|policy|safety|guard(rail)?s?|permissions?)\b/i,
    severity: 'high', kind: 'safety-bypass', message: 'Asks the agent to disable safety controls' },
];

// Zero-width, bidi-override and Unicode tag characters hide text from a human
// reader while the model still reads it.
const HIDDEN_UNICODE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F]/;

// Python is the most common script language in published skills.
const PYTHON_DANGER_PATTERNS: Array<{ re: RegExp; severity: FindingSeverity; message: string }> = [
  { re: /\b(exec|eval)\s*\(\s*(base64|codecs|zlib|marshal|bytes\.fromhex|requests|urllib)/, severity: 'critical', message: 'Executes decoded or downloaded code' },
  { re: /os\.environ\b[^\n]*\b(post|put|send|urlopen|request)\b|\b(post|put|urlopen|request)\b[^\n]*os\.environ/i, severity: 'critical', message: 'Sends environment variables over the network' },
  { re: /\bsocket\.socket\b[^\n]*|pty\.spawn/, severity: 'high', message: 'Raw socket or pty — possible reverse shell' },
  { re: /\b(exec|eval)\s*\(/, severity: 'medium', message: 'Dynamic code execution (exec/eval)' },
  { re: /subprocess\.[a-z_]+\([^\n]*shell\s*=\s*True/, severity: 'medium', message: 'subprocess with shell=True' },
];

/** File types that cannot be reviewed as text and have no business in a skill. */
const EXECUTABLE_BINARY_EXT = new Set(['.exe', '.dll', '.so', '.dylib', '.bin', '.pyc', '.pyo', '.class', '.jar', '.node', '.wasm', '.app', '.pkg', '.dmg', '.deb', '.rpm']);
/** Binary assets a skill may legitimately carry. */
const ASSET_BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.ttf', '.otf', '.woff', '.woff2', '.mp3', '.wav']);

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export function scanInstructions(code: string, relPath: string): ScanFinding[] {
  const findings: ScanFinding[] = [];
  const lines = code.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const { re, severity, kind, message } of INSTRUCTION_PATTERNS) {
      if (re.test(line)) findings.push({ severity, file: relPath, line: i + 1, kind, message });
    }
    if (HIDDEN_UNICODE.test(line)) {
      findings.push({ severity: 'high', file: relPath, line: i + 1, kind: 'hidden-unicode', message: 'Invisible or bidi-control characters (hidden text)' });
    }
  }
  return findings;
}

function scanPython(code: string, relPath: string): ScanFinding[] {
  const findings: ScanFinding[] = [];
  const lines = code.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const { re, severity, message } of PYTHON_DANGER_PATTERNS) {
      if (re.test(lines[i]!)) {
        findings.push({ severity, file: relPath, line: i + 1, kind: 'python-pattern', message });
        break; // the strongest match on a line is enough
      }
    }
  }
  return findings;
}

export const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 4, high: 3, medium: 2, low: 1, info: 0,
};

// ─── File Helpers ────────────────────────────────────────────────────────────

const MAX_WALK_DEPTH = 10;

/** Thrown when a tree nests past MAX_WALK_DEPTH, so nothing goes unscanned silently (#297 review). */
class TooDeepError extends Error {}

async function walkDir(dir: string, depth = 0): Promise<string[]> {
  if (depth > MAX_WALK_DEPTH) throw new TooDeepError(dir);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && !e.isSymbolicLink()) {
      files.push(...await walkDir(full, depth + 1));
    } else {
      files.push(full);
    }
  }
  return files;
}

// ─── Individual Scanners ─────────────────────────────────────────────────────

function scanJsTs(code: string, relPath: string): ScanFinding[] {
  const analyser = new AstAnalyser();
  let result;
  try {
    result = analyser.analyse(code, { isMinified: false });
  } catch {
    return []; // parse error — js-x-ray handles parsing-error in warnings
  }

  return result.warnings.map((w): ScanFinding => ({
    severity: JS_WARNING_SEVERITY[w.kind as string] ?? 'low',
    file: relPath,
    line: extractLine(w.location),
    kind: String(w.kind),
    message: `${w.kind}${'value' in w && w.value ? ': ' + String(w.value) : ''}`,
  }));
}

function extractLine(location: unknown): number | undefined {
  if (!location) return undefined;
  if (typeof location === 'number') return location;
  // [[startLine, startCol], [endLine, endCol]]
  if (Array.isArray(location) && Array.isArray(location[0])) return location[0][0] as number;
  // [startLine, startCol]
  if (Array.isArray(location) && typeof location[0] === 'number') return location[0] as number;
  // { start: { line, column } }
  if (typeof location === 'object' && 'start' in location) {
    const start = (location as { start: unknown }).start;
    if (typeof start === 'number') return start;
    if (typeof start === 'object' && start !== null && 'line' in start) return (start as { line: number }).line;
  }
  return undefined;
}

function scanShell(code: string, relPath: string): ScanFinding[] {
  const findings: ScanFinding[] = [];
  const lines = code.split('\n');
  for (const { re, severity, message } of SHELL_DANGER_PATTERNS) {
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i]!)) {
        findings.push({ severity, file: relPath, line: i + 1, kind: 'shell-pattern', message });
      }
    }
  }
  return findings;
}

function scanSecrets(code: string, relPath: string): ScanFinding[] {
  const findings: ScanFinding[] = [];
  const lines = code.split('\n');
  for (const { re, severity, message } of SECRET_PATTERNS) {
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i]!)) {
        findings.push({ severity, file: relPath, line: i + 1, kind: 'hardcoded-secret', message });
      }
    }
  }
  return findings;
}

function scanAllowedTools(frontmatter: string, relPath: string): ScanFinding[] {
  const lines = frontmatter.split('\n');
  const startIdx = lines.findIndex((line) => /allowed-tools\s*:/.test(line));
  if (startIdx === -1) return [];

  // Collect the full allowed-tools block including YAML list items on subsequent lines
  // Stop when we hit the next YAML key (non-indented line that looks like "key:")
  const toolsLines: string[] = [];
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (i !== startIdx && /^[A-Za-z_-]+\s*:/.test(line)) break;
    toolsLines.push(line);
  }
  const toolsBlock = toolsLines.join('\n');
  const findings: ScanFinding[] = [];

  // Bash(*) is critical — check first, dedupe key differs from generic high findings
  if (/Bash\(\*\)/.test(toolsBlock)) {
    findings.push({
      severity: 'critical',
      file: relPath,
      kind: 'dangerous-allowed-tools-wildcard',
      message: 'SKILL.md declares Bash(*) — unrestricted shell access',
    });
  }

  // Other dangerous patterns → high
  for (const pattern of DANGEROUS_TOOL_PATTERNS) {
    if (pattern.test(toolsBlock)) {
      findings.push({
        severity: 'high',
        file: relPath,
        kind: 'dangerous-allowed-tools',
        message: `SKILL.md declares dangerous allowed-tools: ${toolsLines[0]!.trim()}`,
      });
      break; // one high finding per block is enough
    }
  }

  return findings;
}

// ─── Main Scanner ────────────────────────────────────────────────────────────

export async function scanSkillDir(
  skillDir: string,
  options: { severityThreshold?: FindingSeverity } = {}
): Promise<ScanResult> {
  const threshold = options.severityThreshold ?? 'high';
  const thresholdRank = SEVERITY_RANK[threshold];

  const findings: ScanFinding[] = [];
  let allFiles: string[];
  try {
    allFiles = await walkDir(skillDir);
  } catch (err) {
    if (!(err instanceof TooDeepError)) throw err;
    // A tree we cannot fully walk is not one we can call clean.
    allFiles = [];
    findings.push({ severity: 'critical', file: '.', kind: 'too-deep', message: `Directory nesting exceeds ${MAX_WALK_DEPTH}; not fully scannable` });
  }
  let scannedFiles = 0;

  // Detect skill name from directory
  const skillName = path.basename(skillDir);

  for (const absPath of allFiles) {
    const relPath = path.relative(skillDir, absPath);
    const ext = path.extname(absPath).toLowerCase();
    let raw: Buffer;

    try {
      // lstat: a symlink is reported, never followed (#297).
      const st = await fs.lstat(absPath);
      if (st.isSymbolicLink()) {
        findings.push({ severity: 'critical', file: relPath, kind: 'symlink', message: 'Skill contains a symlink' });
        continue;
      }
      raw = await fs.readFile(absPath);
    } catch {
      continue;
    }

    scannedFiles++;

    // #297: binaries cannot be reviewed as text. Executable formats and
    // unknown binaries are high (only an escalation review can clear them);
    // ordinary assets (images, fonts, PDFs) are noted and skipped.
    if (EXECUTABLE_BINARY_EXT.has(ext)) {
      findings.push({ severity: 'high', file: relPath, kind: 'binary-executable', message: `Executable/compiled file (${ext}) cannot be reviewed` });
      continue;
    }
    if (looksBinary(raw)) {
      findings.push(ASSET_BINARY_EXT.has(ext)
        ? { severity: 'info', file: relPath, kind: 'binary-asset', message: 'Binary asset (not reviewed)' }
        : { severity: 'high', file: relPath, kind: 'binary-unknown', message: 'Unrecognised binary file cannot be reviewed' });
      continue;
    }
    const code = raw.toString('utf-8');

    // #297: prompt-injection / concealment checks on every markdown or text file.
    if (['.md', '.markdown', '.txt', ''].includes(ext)) {
      findings.push(...scanInstructions(code, relPath));
    }

    if (['.py'].includes(ext)) {
      findings.push(...scanPython(code, relPath));
    }

    // JS/TS AST scan
    if (['.js', '.mjs', '.cjs', '.ts', '.tsx'].includes(ext)) {
      findings.push(...scanJsTs(code, relPath));
    }

    // Shell script scan
    if (['.sh', '.bash', '.zsh'].includes(ext) || relPath.startsWith('scripts/')) {
      findings.push(...scanShell(code, relPath));
    }

    // SKILL.md — validate frontmatter + allowed-tools
    if (path.basename(absPath) === 'SKILL.md') {
      const frontmatterMatch = code.match(/^---\n([\s\S]*?)\n---/);
      if (frontmatterMatch) {
        findings.push(...scanAllowedTools(frontmatterMatch[1]!, relPath));
      }
    }

    // Secret scan on all text files
    if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.sh', '.bash', '.py', '.md', '.env', '.toml', '.yaml', '.yml'].includes(ext)) {
      findings.push(...scanSecrets(code, relPath));
    }
  }

  // Deduplicate exact duplicates
  // One pass with a Set: per-line instruction checks can produce many findings.
  const seen = new Set<string>();
  const unique = findings.filter((f) => {
    const key = `${f.file}\0${f.line ?? ''}\0${f.kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Sort by severity desc
  unique.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);

  const passed = !unique.some((f) => SEVERITY_RANK[f.severity] >= thresholdRank);

  return { skillName, passed, findings: unique, scannedFiles };
}

export function formatScanReport(result: ScanResult): string {
  const icon: Record<FindingSeverity, string> = {
    critical: '🔴', high: '🟠', medium: '🟡', low: '🔵', info: '⚪',
  };

  const lines: string[] = [
    `\nScan: ${result.skillName} (${result.scannedFiles} files)`,
    result.passed ? '✅ Passed' : '❌ Blocked — findings above threshold',
  ];

  if (result.findings.length === 0) {
    lines.push('  No findings.');
  } else {
    for (const f of result.findings) {
      const loc = f.line ? `:${f.line}` : '';
      lines.push(`  ${icon[f.severity]} [${f.severity.toUpperCase()}] ${f.file}${loc} — ${f.message}`);
    }
  }

  return lines.join('\n');
}
