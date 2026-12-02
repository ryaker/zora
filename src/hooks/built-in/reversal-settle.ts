/**
 * #310: helper for closing the loop on a reversal recorded before a grant-covered
 * action ran. AuditLogHook (an observational after-hook, so the pipeline's hook
 * count and order are unchanged) calls PolicyEngine.settleReversal with this
 * verdict; that writes `grant_result` (applied or not, plus the commit sha).
 */

/** Best-effort failure test on a tool result: SDK-style isError, or an Error-prefixed string. */
export function resultLooksFailed(result: unknown): boolean {
  if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) return true;
  return typeof result === 'string' && /^\s*error\b/i.test(result);
}
