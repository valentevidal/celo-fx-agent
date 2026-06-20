import type { ComplianceEnforcement, VerificationRecord } from './types';

export interface ComplianceGateConfig {
  /** USD amount at/above which a sender must be verified. Not opinionated
   * here — set via COMPLIANCE_THRESHOLD_USD once legal/compliance confirms
   * a number (see docs/kyc-aml-policy.md §11 for the draft tier table). */
  thresholdUsd: number;
  /** Safe-rollout switch: 'off' disables the gate entirely, 'warn' logs and
   * allows, 'block' actually stops payment-link issuance. Start in 'warn'
   * in production until the gate's behavior has been observed. */
  enforcement: ComplianceEnforcement;
}

export interface ComplianceGateResult {
  allowed: boolean;
  flagged: boolean;
  reason:
    | 'below_threshold'
    | 'verified'
    | 'enforcement_off'
    | 'unverified_above_threshold';
}

/** Reads config fresh from env on every call so enforcement/threshold
 * changes (e.g. flipping warn -> block) take effect without a restart. */
export function loadComplianceGateConfig(): ComplianceGateConfig {
  const enforcement = (process.env.COMPLIANCE_ENFORCEMENT || 'warn').trim().toLowerCase();
  return {
    thresholdUsd: Number(process.env.COMPLIANCE_THRESHOLD_USD || '300'),
    enforcement: (['off', 'warn', 'block'].includes(enforcement) ? enforcement : 'warn') as ComplianceEnforcement,
  };
}

/**
 * Pure decision function — no I/O, fully unit-testable. Callers only need
 * to fetch the sender's VerificationRecord (if any) when amountUsd is at or
 * above the threshold; below it, this never needs to be called.
 */
export function evaluateComplianceGate(
  amountUsd: number,
  record: VerificationRecord | undefined,
  config: ComplianceGateConfig,
): ComplianceGateResult {
  if (amountUsd < config.thresholdUsd) {
    return { allowed: true, flagged: false, reason: 'below_threshold' };
  }
  if (record?.status === 'approved') {
    return { allowed: true, flagged: false, reason: 'verified' };
  }
  if (config.enforcement === 'off') {
    return { allowed: true, flagged: false, reason: 'enforcement_off' };
  }
  if (config.enforcement === 'warn') {
    return { allowed: true, flagged: true, reason: 'unverified_above_threshold' };
  }
  return { allowed: false, flagged: true, reason: 'unverified_above_threshold' };
}
