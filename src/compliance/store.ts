import { supabase } from '../state';
import type { ComplianceEnforcement, VerificationRecord, VerificationStatus, VerificationTier } from './types';

// ---------------------------------------------------------------------------
// Verification records — one row per sender chat. Minimal fields only: no
// government ID numbers, document images, or biometric data (those stay
// with whichever KYC vendor is eventually chosen; see docs/kyc-aml-policy.md §18).
// ---------------------------------------------------------------------------

function mapVerificationRow(row: any): VerificationRecord {
  return {
    chatId: Number(row.chat_id),
    tier: row.tier as VerificationTier,
    status: row.status as VerificationStatus,
    provider: row.provider,
    externalRef: row.external_ref ?? undefined,
    notes: row.notes ?? undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export async function getVerificationRecord(chatId: number): Promise<VerificationRecord | undefined> {
  const { data, error } = await supabase()
    .from('compliance_records')
    .select('*')
    .eq('chat_id', chatId)
    .maybeSingle();
  if (error) { console.error('getVerificationRecord error:', error.message); return undefined; }
  if (!data) return undefined;
  return mapVerificationRow(data);
}

export async function upsertVerificationRecord(record: VerificationRecord): Promise<void> {
  const { error } = await supabase()
    .from('compliance_records')
    .upsert({
      chat_id: record.chatId,
      tier: record.tier,
      status: record.status,
      provider: record.provider,
      external_ref: record.externalRef ?? null,
      notes: record.notes ?? null,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
    }, { onConflict: 'chat_id' });
  if (error) console.error('upsertVerificationRecord error:', error.message);
}

/** Queue for the admin dashboard — chats awaiting a human compliance decision. */
export async function getPendingVerificationRecords(limit = 50): Promise<VerificationRecord[]> {
  const { data, error } = await supabase()
    .from('compliance_records')
    .select('*')
    .eq('status', 'pending')
    .order('updated_at', { ascending: true })
    .limit(limit);
  if (error) { console.error('getPendingVerificationRecords error:', error.message); return []; }
  return (data || []).map(mapVerificationRow);
}

// ---------------------------------------------------------------------------
// Compliance decisions — append-only audit trail of every gate evaluation,
// independent of the record's current status. Needed for the 5-year
// recordkeeping requirement in docs/kyc-aml-policy.md §17.
// ---------------------------------------------------------------------------

export interface ComplianceDecision {
  chatId: number;
  amountUsd: number;
  allowed: boolean;
  flagged: boolean;
  reason: string;
  enforcement: ComplianceEnforcement;
  paymentReference?: string;
  createdAt: number;
}

export async function recordComplianceDecision(decision: ComplianceDecision): Promise<void> {
  const { error } = await supabase()
    .from('compliance_decisions')
    .insert({
      chat_id: decision.chatId,
      amount_usd: decision.amountUsd,
      allowed: decision.allowed,
      flagged: decision.flagged,
      reason: decision.reason,
      enforcement: decision.enforcement,
      payment_reference: decision.paymentReference ?? null,
      created_at: decision.createdAt,
    });
  if (error) console.error('recordComplianceDecision error:', error.message);
}

export async function getRecentComplianceDecisions(limit = 100): Promise<ComplianceDecision[]> {
  const { data, error } = await supabase()
    .from('compliance_decisions')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) { console.error('getRecentComplianceDecisions error:', error.message); return []; }
  return (data || []).map((row: any) => ({
    chatId: Number(row.chat_id),
    amountUsd: Number(row.amount_usd),
    allowed: Boolean(row.allowed),
    flagged: Boolean(row.flagged),
    reason: row.reason,
    enforcement: row.enforcement as ComplianceEnforcement,
    paymentReference: row.payment_reference ?? undefined,
    createdAt: Number(row.created_at),
  }));
}
