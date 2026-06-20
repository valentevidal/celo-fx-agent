import type { ComplianceSubject, VerificationProvider, VerificationResult } from '../types';

/**
 * In-house "manual" provider — the default until a paid KYC vendor is
 * selected (COMPLIANCE_PROVIDER=manual). Makes no external API call: it
 * just queues the subject for a human compliance reviewer to approve or
 * reject via the admin dashboard (/api/admin/compliance). Honest about
 * what it is — no simulated "auto-approve" or fake vendor response.
 */
export const manualProvider: VerificationProvider = {
  name: 'manual',

  async submit(subject: ComplianceSubject): Promise<VerificationResult> {
    if (!subject.fullName?.trim()) {
      return {
        status: 'rejected',
        tier: 'unverified',
        provider: 'manual',
        notes: 'No name on file — cannot queue for manual review.',
      };
    }
    return {
      status: 'pending',
      tier: 'basic',
      provider: 'manual',
      notes: 'Queued for manual compliance review.',
    };
  },
};
