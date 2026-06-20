/**
 * Provider-agnostic compliance types. No vendor has been chosen yet — these
 * shapes are designed so a paid KYC vendor (Sumsub or otherwise) can be
 * dropped in later as another VerificationProvider, without touching the
 * gate logic or the rest of the bot.
 */

export type VerificationTier = 'unverified' | 'basic' | 'enhanced' | 'business';

export type VerificationStatus = 'none' | 'pending' | 'approved' | 'rejected';

export type ComplianceEnforcement = 'off' | 'warn' | 'block';

/** Minimal identity info passed to a provider. Never include government ID
 * numbers, document images, or biometric data here — those stay with the
 * vendor's own hosted flow if/when one is integrated (docs/kyc-aml-policy.md §18). */
export interface ComplianceSubject {
  chatId: number;
  fullName?: string;
  country?: string;
  walletAddress?: string;
}

export interface VerificationResult {
  status: VerificationStatus;
  tier: VerificationTier;
  provider: string;
  externalRef?: string;
  notes?: string;
}

/** One row per chat: the latest verification outcome for that sender. */
export interface VerificationRecord {
  chatId: number;
  tier: VerificationTier;
  status: VerificationStatus;
  provider: string;
  externalRef?: string;
  notes?: string;
  createdAt: number;
  updatedAt: number;
}

/** Implement this once per vendor. Swap which one is active via
 * COMPLIANCE_PROVIDER — the gate and the rest of the app never call a
 * vendor SDK directly. */
export interface VerificationProvider {
  readonly name: string;
  submit(subject: ComplianceSubject): Promise<VerificationResult>;
}
