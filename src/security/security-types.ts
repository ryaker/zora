/**
 * Security module types — local to src/security/.
 *
 * Types that are only consumed within the security subsystem live here
 * to avoid bloating the global types.ts.
 */

import type { WorkerCapabilityToken } from '../types.js';

// Re-export for convenience within security modules
export type { WorkerCapabilityToken } from '../types.js';

// ─── Audit ──────────────────────────────────────────────────────────

export type AuditEntryEventType =
  | 'tool_invocation'
  | 'tool_result'
  | 'policy_violation'
  | 'handoff'
  | 'auth_error'
  | 'notification'
  | 'secret_access'
  | 'integrity_check'
  | 'budget_exceeded'
  | 'dry_run'
  | 'goal_drift'
  // #233: an always_flag action ran under a per-job grant (carries the grant id)
  | 'grant_applied'
  // #310: how a grant-covered action ended (applied or not, and the commit it made), linked by reversalId
  | 'grant_result'
  // #325: the kill switch was flipped (halt or resume, and by whom)
  | 'halt_switch';

export interface AuditEntry {
  entryId: string;
  jobId: string;
  eventType: AuditEntryEventType;
  timestamp: string;
  provider: string;
  toolName: string;
  parameters: Record<string, unknown>;
  result: Record<string, unknown>;
  previousHash: string;
  hash: string;
}

// ─── Integrity ──────────────────────────────────────────────────────

export interface IntegrityBaseline {
  filePath: string;
  hash: string;
  updatedAt: string;
}

// ─── Secrets ────────────────────────────────────────────────────────

export interface SecretReference {
  name: string;
  encryptedValue: string;
  iv: string;
  authTag: string;
  salt: string;
}

// ─── Leak Detection ─────────────────────────────────────────────────

export type LeakSeverity = 'low' | 'medium' | 'high';

export interface LeakPattern {
  name: string;
  pattern: RegExp;
  severity: LeakSeverity;
}

export interface LeakMatch {
  pattern: string;
  match: string;
  severity: LeakSeverity;
}

// ─── Budget Status ────────────────────────────────────────────────

export interface BudgetStatus {
  totalActionsUsed: number;
  totalActionsLimit: number;
  actionsPerType: Record<string, { used: number; limit: number }>;
  tokensUsed: number;
  tokenLimit: number;
  exceeded: boolean;
  exceededCategories: string[];
}

// ─── Dry Run ──────────────────────────────────────────────────────

export interface DryRunResult {
  intercepted: boolean;
  toolName: string;
  input: Record<string, unknown>;
  wouldExecute: string;
  timestamp: string;
}

// ─── Intent Capsule (ASI01 Mitigation) ────────────────────────────

export interface IntentCapsule {
  capsuleId: string;
  mandate: string;
  mandateHash: string;
  allowedActionCategories: string[];
  mandateKeywords: string[];
  signature: string;
  createdAt: string;
  expiresAt?: string;
}

export interface DriftCheckResult {
  consistent: boolean;
  confidence: number;
  reason?: string;
  /** #385: true when the only evidence of drift is keyword overlap (not expiry or a barred category); only then may a scorer clear the call. */
  keywordOnly?: boolean;
  action: string;
  mandateHash: string;
}

// ─── Capability Tokens ─────────────────────────────────────────────

export interface CapabilityGrant extends WorkerCapabilityToken {
  grantedBy: string;
}
