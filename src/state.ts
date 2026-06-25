import { randomBytes } from 'crypto';
import { createClient } from '@supabase/supabase-js';
import ws from 'ws';
import { type ChainId } from './chains';
import { encryptPii, decryptPii, hashPii } from './crypto-util';

// Polyfill WebSocket for Node.js < 21 (required by @supabase/supabase-js realtime init)
if (typeof globalThis.WebSocket === 'undefined') {
  (globalThis as any).WebSocket = ws;
}

// ---------------------------------------------------------------------------
// Supabase (claims persistence)
// ---------------------------------------------------------------------------

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _supabase: any = null;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function supabase(): any {
  if (!_supabase) {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY environment variables are required');
    }
    _supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
    });
  }
  return _supabase;
}

// ---------------------------------------------------------------------------
// Sessions (Supabase) — ephemeral per-chat state.
// Previously a local SQLite file; now Supabase so state survives Fly redeploys
// and there is a single source of truth. See AGENTS.md: no local database.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Claim types
// ---------------------------------------------------------------------------

export type ClaimStatus =
  | 'pending'
  | 'funded'
  | 'bridging'
  | 'delivering'
  | 'claimed'
  | 'paying'
  | 'settled'
  | 'expired'
  | 'refund_pending'
  | 'refunding'
  | 'refunded';

export type PayoutMethod = 'bank' | 'airtime' | 'card' | 'wallet';

export type ComplianceStatus = 'pending_review' | 'approved' | 'rejected' | 'blocked';
export type ComplianceDocumentOcrStatus = 'pending' | 'completed' | 'failed';
export type ComplianceDocumentMatchStatus = 'matched' | 'mismatch' | 'needs_review';

export interface ComplianceProfile {
  chatId: number;
  fullName: string;
  dateOfBirth: string;
  countryOfResidence: string;
  idNumberHash: string;
  idNumberLast4: string;
  status: ComplianceStatus;
  riskReason?: string;
  provider?: string;
  providerReference?: string;
  screeningResult?: Record<string, unknown>;
  reviewedBy?: string;
  reviewedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ComplianceDocument {
  id: string;
  chatId: number;
  storageBucket: string;
  storagePath: string;
  originalFileName?: string;
  mimeType: string;
  fileSize: number;
  ocrStatus: ComplianceDocumentOcrStatus;
  ocrTextHash?: string;
  ocrTextExcerpt?: string;
  matchStatus: ComplianceDocumentMatchStatus;
  matchResult?: Record<string, unknown>;
  retentionExpiresAt: string;
  createdAt?: string;
}

export interface Claim {
  id: string;
  code: string;
  senderChatId: number;
  senderName?: string;
  amountUsd: number;
  sourceChain: ChainId;
  sourceToken: string;
  sourceTxHash: string;
  currency: string;
  country: string;
  expectedLocalAmount?: number;
  rate?: number;
  status: ClaimStatus;
  paymentLink: string;
  createdAt: number;
  expiresAt: number;
  payoutMethod?: PayoutMethod;
  payoutDetails?: Record<string, string>;
}

function mapClaimRow(row: any): Claim {
  return {
    id: row.code,
    code: row.code,
    senderChatId: Number(row.sender_chat_id),
    senderName: row.sender_name ?? undefined,
    amountUsd: Number(row.amount_usd),
    sourceChain: row.source_chain as ChainId,
    sourceToken: row.source_token,
    sourceTxHash: row.source_tx_hash,
    currency: row.currency,
    country: row.country,
    expectedLocalAmount: row.expected_local_amount != null ? Number(row.expected_local_amount) : undefined,
    rate: row.rate != null ? Number(row.rate) : undefined,
    status: row.status as ClaimStatus,
    paymentLink: row.payment_link,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    payoutMethod: row.payout_method ?? undefined,
    payoutDetails: row.payout_details ?? undefined,
  };
}

function claimToRow(claim: Claim) {
  return {
    code: claim.code,
    sender_chat_id: claim.senderChatId,
    sender_name: claim.senderName ?? null,
    amount_usd: claim.amountUsd,
    source_chain: claim.sourceChain,
    source_token: claim.sourceToken,
    source_tx_hash: claim.sourceTxHash,
    currency: claim.currency,
    country: claim.country,
    expected_local_amount: claim.expectedLocalAmount ?? null,
    rate: claim.rate ?? null,
    status: claim.status,
    payment_link: claim.paymentLink,
    created_at: claim.createdAt,
    expires_at: claim.expiresAt,
    payout_method: claim.payoutMethod ?? null,
    payout_details: claim.payoutDetails ?? null,
  };
}

// ---------------------------------------------------------------------------
// Claim CRUD (async, Supabase)
// ---------------------------------------------------------------------------

export async function getClaim(code: string): Promise<Claim | undefined> {
  const { data, error } = await supabase()
    .from('claims')
    .select('*')
    .eq('code', code)
    .maybeSingle();
  if (error) { console.error('getClaim error:', error.message); return undefined; }
  if (!data) return undefined;
  return mapClaimRow(data);
}

export async function setClaim(code: string, claim: Claim): Promise<void> {
  const { error } = await supabase()
    .from('claims')
    .upsert(claimToRow(claim), { onConflict: 'code' });
  if (error) console.error('setClaim error:', error.message);
}

export async function updateClaimStatus(
  code: string,
  status: ClaimStatus,
  updates: Partial<Claim> = {},
): Promise<void> {
  const existing = await getClaim(code);
  if (!existing) return;
  await setClaim(code, { ...existing, status, ...updates });
}

export async function updatePendingPaymentAsset(
  code: string,
  sourceChain: ChainId,
  sourceToken: string,
): Promise<boolean> {
  const { data, error } = await supabase()
    .from('claims')
    .update({
      source_chain: sourceChain,
      source_token: sourceToken,
    })
    .eq('code', code)
    .eq('status', 'pending')
    .eq('source_tx_hash', '')
    .select('code');

  if (error) { console.error('updatePendingPaymentAsset error:', error.message); return false; }
  return (data?.length ?? 0) > 0;
}

export async function getClaimBySourceTxHash(txHash: string): Promise<Claim | undefined> {
  const { data, error } = await supabase()
    .from('claims')
    .select('*')
    .like('source_tx_hash', `%${txHash}%`)
    .limit(1)
    .maybeSingle();
  if (error) { console.error('getClaimBySourceTxHash error:', error.message); return undefined; }
  if (!data) return undefined;
  return mapClaimRow(data);
}

export async function markClaimFundedFromPending(
  code: string,
  sourceChain: ChainId,
  sourceToken: string,
  sourceTxHash: string,
  payoutDetails: Record<string, string> = {},
): Promise<boolean> {
  // Guard: each tx hash must not already be claimed by a different code
  const hashes = sourceTxHash.split(',').map((h) => h.trim()).filter(Boolean);
  for (const hash of hashes) {
    const existing = await getClaimBySourceTxHash(hash);
    if (existing && existing.code !== code) return false;
  }

  const { data, error } = await supabase()
    .from('claims')
    .update({
      status: 'funded',
      source_chain: sourceChain,
      source_token: sourceToken,
      source_tx_hash: sourceTxHash,
      payout_details: Object.keys(payoutDetails).length ? payoutDetails : null,
    })
    .eq('code', code)
    .eq('status', 'pending')
    .select('code');

  if (error) { console.error('markClaimFundedFromPending error:', error.message); return false; }
  return (data?.length ?? 0) > 0;
}

/**
 * Revive an expired payment claim to 'funded' when a matching onchain
 * payment arrives after its link expired. Same tx-hash guard as
 * markClaimFundedFromPending so a payment can't fund two claims.
 */
export async function reviveExpiredToFunded(
  code: string,
  sourceChain: ChainId,
  sourceToken: string,
  sourceTxHash: string,
  payoutDetails: Record<string, string> = {},
): Promise<boolean> {
  const hashes = sourceTxHash.split(',').map((h) => h.trim()).filter(Boolean);
  for (const hash of hashes) {
    const existing = await getClaimBySourceTxHash(hash);
    if (existing && existing.code !== code) return false;
  }

  const { data, error } = await supabase()
    .from('claims')
    .update({
      status: 'funded',
      source_chain: sourceChain,
      source_token: sourceToken,
      source_tx_hash: sourceTxHash,
      payout_details: Object.keys(payoutDetails).length ? payoutDetails : null,
    })
    .eq('code', code)
    .in('status', ['expired'])
    .select('code');

  if (error) { console.error('reviveExpiredToFunded error:', error.message); return false; }
  return (data?.length ?? 0) > 0;
}

export async function lockClaimForPayout(
  code: string,
  payoutMethod: PayoutMethod,
  payoutDetails: Record<string, string>,
): Promise<boolean> {
  const { data, error } = await supabase()
    .from('claims')
    .update({
      status: 'paying',
      payout_method: payoutMethod,
      payout_details: payoutDetails,
    })
    .in('status', ['funded', 'delivering'])
    .eq('code', code)
    .select('code');

  if (error) { console.error('lockClaimForPayout error:', error.message); return false; }
  return (data?.length ?? 0) > 0;
}

export async function getPendingClaims(): Promise<Claim[]> {
  const { data, error } = await supabase()
    .from('claims')
    .select('*')
    .in('status', ['pending', 'funded'])
    .order('created_at', { ascending: true });
  if (error) { console.error('getPendingClaims error:', error.message); return []; }
  return (data || []).map(mapClaimRow);
}

/**
 * Expired PAY- claims that have no linked transaction hash yet.
 * These are candidates for revival: a late payment may still arrive.
 * Limited to recent expiry (last 24h) to avoid scanning stale claims.
 */
export async function getExpiredUnmatchedClaims(): Promise<Claim[]> {
  const sinceMs = Date.now() - 24 * 60 * 60 * 1000;
  const { data, error } = await supabase()
    .from('claims')
    .select('*')
    .eq('status', 'expired')
    .like('code', 'PAY-%')
    .or('source_tx_hash.is.null,source_tx_hash.eq.')
    .gte('created_at', sinceMs)
    .order('created_at', { ascending: true });
  if (error) { console.error('getExpiredUnmatchedClaims error:', error.message); return []; }
  return (data || []).map(mapClaimRow);
}

/**
 * Find a recent PAY- claim whose recorded payer wallet matches the given
 * address. Used by the reconciliation cron to link an unmatched deposit
 * back to the sender who made it. Looks back 48h.
 */
export async function findClaimByPayerWallet(walletAddress: string): Promise<Claim | undefined> {
  const sinceMs = Date.now() - 48 * 60 * 60 * 1000;
  const { data, error } = await supabase()
    .from('claims')
    .select('*')
    .like('code', 'PAY-%')
    .in('status', ['pending', 'expired'])
    .ilike('payout_details->>payer', `%${walletAddress.toLowerCase()}%`)
    .gte('created_at', sinceMs)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) { console.error('findClaimByPayerWallet error:', error.message); return undefined; }
  if (!data) return undefined;
  return mapClaimRow(data);
}

export async function getAllClaims(): Promise<Claim[]> {
  const { data, error } = await supabase()
    .from('claims')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) { console.error('getAllClaims error:', error.message); return []; }
  return (data || []).map(mapClaimRow);
}

export async function getSenderClaims(senderChatId: number): Promise<Claim[]> {
  const { data, error } = await supabase()
    .from('claims')
    .select('*')
    .eq('sender_chat_id', senderChatId)
    .like('code', 'STL-%')
    .order('created_at', { ascending: false })
    .limit(10);
  if (error) { console.error('getSenderClaims error:', error.message); return []; }
  return (data || []).map(mapClaimRow);
}

export async function getClaimByProviderReference(reference: string): Promise<Claim | undefined> {
  const { data, error } = await supabase()
    .from('claims')
    .select('*')
    .filter('payout_details->>providerReference', 'eq', reference)
    .maybeSingle();
  if (error) { console.error('getClaimByProviderReference error:', error.message); return undefined; }
  if (!data) return undefined;
  return mapClaimRow(data);
}

export async function generateClaimCode(): Promise<string> {
  let code: string;
  do {
    code = 'STL-' + randomBytes(6).toString('hex').toUpperCase();
  } while (await getClaim(code));
  return code;
}

// ---------------------------------------------------------------------------
// Session (sync, SQLite)
// ---------------------------------------------------------------------------

export type Stage =
  | 'idle'
  | 'awaiting_sender_name'
  | 'awaiting_recipient_name'
  | 'awaiting_verification'
  | 'awaiting_payment'
  | 'awaiting_email_input'
  | 'awaiting_delivery_choice'
  | 'awaiting_recipient_claim'
  | 'awaiting_payout_details'
  | 'awaiting_bank_confirmation'
  | 'awaiting_resend_email'
  | 'awaiting_claim_pin'
  | 'awaiting_form_amount'
  | 'awaiting_form_recipient'
  | 'awaiting_compliance_name'
  | 'awaiting_compliance_dob'
  | 'awaiting_compliance_country'
  | 'awaiting_compliance_id'
  | 'awaiting_compliance_document'
  | 'awaiting_kyc_name'
  | 'awaiting_kyc_dob'
  | 'awaiting_kyc_country'
  | 'awaiting_kyc_id'
  | 'awaiting_kyc_document'
  | 'awaiting_kyc_phone'
  | 'awaiting_kyc_email'
  | 'awaiting_kyc_wallet';

export interface Session {
  stage: Stage;
  language?: string;
  amountUsd?: number;
  amountIn?: bigint;
  minOut?: bigint;
  expectedOut?: number;
  currencyCode?: string;
  cToken?: string;
  country?: string;
  tokenOut?: string;
  exchangeProvider?: string;
  exchangeId?: string;
  senderName?: string;
  selectedChain?: ChainId;
  pendingClaimCode?: string;
  payoutMethod?: PayoutMethod;
  pendingIntentData?: {
    amountUsd?: number;
    toCurrency?: string;
    recipientName?: string;
  };
  pendingVerificationData?: {
    amountUsd: number;
    toCurrency: string;
    country: string;
    expectedOut: number;
    rate: number;
    senderName?: string;
    recipientName?: string;
  };
  pendingPaymentData?: {
    amountUsd: number;
    toCurrency: string;
    country: string;
    expectedOut: number;
    rate: number;
    senderName?: string;
    recipientName?: string;
    paymentReference?: string;
  };
  pendingBankDetails?: {
    bank: string;
    accountNumber: string;
    accountName: string;
  };
  pendingComplianceData?: {
    fullName?: string;
    dateOfBirth?: string;
    countryOfResidence?: string;
    idNumberHash?: string;
    idNumberLast4?: string;
    documentCountry?: string;
  };
  pendingKycData?: {
    fullName?: string;
    dateOfBirth?: string;
    countryOfResidence?: string;
    idNumber?: string;
    documentVerified?: boolean;
    docAttempts?: number;
    phone?: string;
    email?: string;
    walletAddress?: string;
  };
  referredBy?: string;
  verifiedClaimPin?: string;
}

// ---------------------------------------------------------------------------
// Session persistence (async, Supabase)
// ---------------------------------------------------------------------------

// Row shape in the `sessions` table (snake_case). bigint values are stored as
// text and (de)serialized via BigInt.
interface SessionRow {
  chat_id: number;
  stage: string;
  language: string | null;
  amount_usd: number | null;
  amount_in: string | null;
  min_out: string | null;
  expected_out: number | null;
  currency_code: string | null;
  c_token: string | null;
  country: string | null;
  token_out: string | null;
  exchange_provider: string | null;
  exchange_id: string | null;
  sender_name: string | null;
  selected_chain: string | null;
  pending_claim_code: string | null;
  payout_method: string | null;
  pending_intent_data: unknown;
  pending_verification_data: unknown;
  pending_payment_data: unknown;
  pending_bank_details: unknown;
  pending_compliance_data: unknown;
  pending_kyc_data: unknown;
  referred_by: string | null;
  verified_claim_pin: string | null;
}

function mapSessionRow(row: SessionRow): Session {
  return {
    stage: (row.stage as Stage) || 'idle',
    language: row.language || undefined,
    amountUsd: row.amount_usd != null ? Number(row.amount_usd) : undefined,
    amountIn: row.amount_in ? BigInt(row.amount_in) : undefined,
    minOut: row.min_out ? BigInt(row.min_out) : undefined,
    expectedOut: row.expected_out != null ? Number(row.expected_out) : undefined,
    currencyCode: row.currency_code || undefined,
    cToken: row.c_token || undefined,
    country: row.country || undefined,
    tokenOut: row.token_out || undefined,
    exchangeProvider: row.exchange_provider || undefined,
    exchangeId: row.exchange_id || undefined,
    senderName: row.sender_name || undefined,
    selectedChain: (row.selected_chain as ChainId) || undefined,
    pendingClaimCode: row.pending_claim_code || undefined,
    payoutMethod: (row.payout_method as PayoutMethod) || undefined,
    pendingIntentData: (row.pending_intent_data as Session['pendingIntentData']) || undefined,
    pendingVerificationData: (row.pending_verification_data as Session['pendingVerificationData']) || undefined,
    pendingPaymentData: (row.pending_payment_data as Session['pendingPaymentData']) || undefined,
    pendingBankDetails: (row.pending_bank_details as Session['pendingBankDetails']) || undefined,
    pendingComplianceData: (row.pending_compliance_data as Session['pendingComplianceData']) || undefined,
    pendingKycData: (row.pending_kyc_data as Session['pendingKycData']) || undefined,
    referredBy: row.referred_by || undefined,
    verifiedClaimPin: row.verified_claim_pin || undefined,
  };
}

function sessionToRow(chatId: number, s: Session) {
  return {
    chat_id: chatId,
    stage: s.stage,
    language: s.language ?? null,
    amount_usd: s.amountUsd ?? null,
    amount_in: s.amountIn ? s.amountIn.toString() : null,
    min_out: s.minOut ? s.minOut.toString() : null,
    expected_out: s.expectedOut ?? null,
    currency_code: s.currencyCode ?? null,
    c_token: s.cToken ?? null,
    country: s.country ?? null,
    token_out: s.tokenOut ?? null,
    exchange_provider: s.exchangeProvider ?? null,
    exchange_id: s.exchangeId ?? null,
    sender_name: s.senderName ?? null,
    selected_chain: s.selectedChain ?? null,
    pending_claim_code: s.pendingClaimCode ?? null,
    payout_method: s.payoutMethod ?? null,
    pending_intent_data: s.pendingIntentData ?? null,
    pending_verification_data: s.pendingVerificationData ?? null,
    pending_payment_data: s.pendingPaymentData ?? null,
    pending_bank_details: s.pendingBankDetails ?? null,
    pending_compliance_data: s.pendingComplianceData ?? null,
    pending_kyc_data: s.pendingKycData ?? null,
    referred_by: s.referredBy ?? null,
    verified_claim_pin: s.verifiedClaimPin ?? null,
  };
}

/**
 * Load the session for a chat, creating an `idle` row if none exists yet.
 * Returns a plain object — mutate it, then call `await saveSession(chatId, s)`
 * to persist. There is no auto-save: every write is explicit.
 */
export async function getSession(chatId: number): Promise<Session> {
  const { data, error } = await supabase()
    .from('sessions')
    .select('*')
    .eq('chat_id', chatId)
    .maybeSingle();
  if (error) { console.error('getSession error:', error.message); }
  if (data) return mapSessionRow(data as SessionRow);

  // No row yet — seed an idle session so the next write can upsert cleanly.
  const base: Session = { stage: 'idle' };
  await saveSession(chatId, base);
  return base;
}

/** Upsert a session row. Safe to call after every mutation. */
export async function saveSession(chatId: number, s: Session): Promise<void> {
  const { error } = await supabase()
    .from('sessions')
    .upsert(sessionToRow(chatId, s), { onConflict: 'chat_id' });
  if (error) console.error('saveSession error:', error.message);
}

export async function deleteSession(chatId: number): Promise<void> {
  const { error } = await supabase()
    .from('sessions')
    .delete()
    .eq('chat_id', chatId);
  if (error) console.error('deleteSession error:', error.message);
}

// ---------------------------------------------------------------------------
// Sender KYC (Supabase) — persists per-chat identity capture independently of
// the ephemeral session, so it survives /cancel and session expiry. Captured
// once a sender's crypto-funded transfer exceeds KYC_THRESHOLD_USD; reused on
// every later transfer above that threshold without re-prompting.
//
// GDPR posture: name/ID/phone/email are encrypted at rest (encryptPii) since
// we have a legitimate need to read them back (compliance/support contact).
// The ID number is also stored as a one-way hash (hashPii) so we can dedupe
// senders without ever exposing the plaintext for that comparison. The raw
// uploaded ID photo itself is never persisted — only the verified flag from
// matching it against the typed name (see src/identity-scan.ts).
// deleteSenderKyc() below supports right-to-erasure requests.
// ---------------------------------------------------------------------------

export interface SenderKyc {
  fullName: string;
  dateOfBirth?: string;
  countryOfResidence?: string;
  idNumber: string;
  idNumberHash?: string;
  idNumberLast4?: string;
  phone: string;
  email: string;
  walletAddress?: string;
  documentVerified: boolean;
  sanctionsScreened?: boolean;
}

interface SenderKycRow {
  chat_id: number;
  full_name: string;
  date_of_birth?: string;
  country_of_residence?: string;
  id_number: string;
  id_number_hash?: string;
  id_number_last4?: string;
  phone: string;
  email: string;
  wallet_address?: string;
  document_verified: boolean;
  sanctions_screened?: boolean;
}

export async function getSenderKyc(chatId: number): Promise<SenderKyc | undefined> {
  const { data, error } = await supabase()
    .from('sender_kyc')
    .select('*')
    .eq('chat_id', chatId)
    .maybeSingle();
  if (error) { console.error('getSenderKyc error:', error.message); return undefined; }
  if (!data) return undefined;
  const row = data as SenderKycRow;
  return {
    fullName: decryptPii(row.full_name),
    dateOfBirth: row.date_of_birth,
    countryOfResidence: row.country_of_residence,
    idNumber: decryptPii(row.id_number),
    idNumberHash: row.id_number_hash,
    idNumberLast4: row.id_number_last4,
    phone: decryptPii(row.phone),
    email: decryptPii(row.email),
    walletAddress: row.wallet_address,
    documentVerified: row.document_verified,
    sanctionsScreened: row.sanctions_screened,
  };
}

export async function saveSenderKyc(chatId: number, kyc: SenderKyc): Promise<void> {
  const { error } = await supabase()
    .from('sender_kyc')
    .upsert(
      {
        chat_id: chatId,
        full_name: encryptPii(kyc.fullName),
        date_of_birth: kyc.dateOfBirth,
        country_of_residence: kyc.countryOfResidence,
        id_number: encryptPii(kyc.idNumber),
        id_number_hash: kyc.idNumberHash || hashPii(kyc.idNumber),
        id_number_last4: kyc.idNumberLast4 || kyc.idNumber.slice(-4),
        phone: encryptPii(kyc.phone),
        email: encryptPii(kyc.email),
        wallet_address: kyc.walletAddress,
        document_verified: kyc.documentVerified,
        sanctions_screened: kyc.sanctionsScreened,
      },
      { onConflict: 'chat_id' },
    );
  if (error) console.error('saveSenderKyc error:', error.message);
}

/** GDPR right-to-erasure: permanently deletes a sender's stored identity data. */
export async function deleteSenderKyc(chatId: number): Promise<void> {
  const { error } = await supabase()
    .from('sender_kyc')
    .delete()
    .eq('chat_id', chatId);
  if (error) console.error('deleteSenderKyc error:', error.message);
}

// ---------------------------------------------------------------------------
// Compliance (Supabase) — over-threshold sender identity review.
// ---------------------------------------------------------------------------

function mapComplianceProfileRow(row: any): ComplianceProfile {
  return {
    chatId: Number(row.chat_id),
    fullName: row.full_name,
    dateOfBirth: row.date_of_birth,
    countryOfResidence: row.country_of_residence,
    idNumberHash: row.id_number_hash,
    idNumberLast4: row.id_number_last4,
    status: row.status as ComplianceStatus,
    riskReason: row.risk_reason ?? undefined,
    provider: row.provider ?? undefined,
    providerReference: row.provider_reference ?? undefined,
    screeningResult: row.screening_result ?? undefined,
    reviewedBy: row.reviewed_by ?? undefined,
    reviewedAt: row.reviewed_at ?? undefined,
    createdAt: row.created_at ?? undefined,
    updatedAt: row.updated_at ?? undefined,
  };
}

function complianceProfileToRow(profile: ComplianceProfile) {
  return {
    chat_id: profile.chatId,
    full_name: profile.fullName,
    date_of_birth: profile.dateOfBirth,
    country_of_residence: profile.countryOfResidence,
    id_number_hash: profile.idNumberHash,
    id_number_last4: profile.idNumberLast4,
    status: profile.status,
    risk_reason: profile.riskReason ?? null,
    provider: profile.provider ?? 'manual',
    provider_reference: profile.providerReference ?? null,
    screening_result: profile.screeningResult ?? null,
    reviewed_by: profile.reviewedBy ?? null,
    reviewed_at: profile.reviewedAt ?? null,
  };
}

function mapComplianceDocumentRow(row: any): ComplianceDocument {
  return {
    id: row.id,
    chatId: Number(row.chat_id),
    storageBucket: row.storage_bucket,
    storagePath: row.storage_path,
    originalFileName: row.original_file_name ?? undefined,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size),
    ocrStatus: row.ocr_status as ComplianceDocumentOcrStatus,
    ocrTextHash: row.ocr_text_hash ?? undefined,
    ocrTextExcerpt: row.ocr_text_excerpt ?? undefined,
    matchStatus: row.match_status as ComplianceDocumentMatchStatus,
    matchResult: row.match_result ?? undefined,
    retentionExpiresAt: row.retention_expires_at,
    createdAt: row.created_at ?? undefined,
  };
}

function complianceDocumentToRow(document: ComplianceDocument) {
  return {
    id: document.id,
    chat_id: document.chatId,
    storage_bucket: document.storageBucket,
    storage_path: document.storagePath,
    original_file_name: document.originalFileName ?? null,
    mime_type: document.mimeType,
    file_size: document.fileSize,
    ocr_status: document.ocrStatus,
    ocr_text_hash: document.ocrTextHash ?? null,
    ocr_text_excerpt: document.ocrTextExcerpt ?? null,
    match_status: document.matchStatus,
    match_result: document.matchResult ?? null,
    retention_expires_at: document.retentionExpiresAt,
  };
}

export async function getComplianceProfile(chatId: number): Promise<ComplianceProfile | undefined> {
  const { data, error } = await supabase()
    .from('compliance_profiles')
    .select('*')
    .eq('chat_id', chatId)
    .maybeSingle();
  if (error) { console.error('getComplianceProfile error:', error.message); return undefined; }
  if (!data) return undefined;
  return mapComplianceProfileRow(data);
}

export async function saveComplianceProfile(profile: ComplianceProfile): Promise<boolean> {
  const { error } = await supabase()
    .from('compliance_profiles')
    .upsert(complianceProfileToRow(profile), { onConflict: 'chat_id' });
  if (error) { console.error('saveComplianceProfile error:', error.message); return false; }
  return true;
}

export async function updateComplianceStatus(
  chatId: number,
  status: ComplianceStatus,
  updates: Partial<ComplianceProfile> = {},
): Promise<boolean> {
  const row: Record<string, string | null> = {
    status,
    risk_reason: updates.riskReason ?? null,
    reviewed_by: updates.reviewedBy ?? null,
    reviewed_at: updates.reviewedAt ?? new Date().toISOString(),
  };
  if (updates.provider) row.provider = updates.provider;
  if (updates.providerReference) row.provider_reference = updates.providerReference;

  const { data, error } = await supabase()
    .from('compliance_profiles')
    .update(row)
    .eq('chat_id', chatId)
    .select('chat_id');
  if (error) { console.error('updateComplianceStatus error:', error.message); return false; }
  return (data?.length ?? 0) > 0;
}

export async function saveComplianceDocument(document: ComplianceDocument): Promise<boolean> {
  const { error } = await supabase()
    .from('compliance_documents')
    .upsert(complianceDocumentToRow(document), { onConflict: 'id' });
  if (error) { console.error('saveComplianceDocument error:', error.message); return false; }
  return true;
}

export async function listComplianceDocuments(chatId: number): Promise<ComplianceDocument[]> {
  const { data, error } = await supabase()
    .from('compliance_documents')
    .select('*')
    .eq('chat_id', chatId)
    .order('created_at', { ascending: false });
  if (error) { console.error('listComplianceDocuments error:', error.message); return []; }
  return (data || []).map(mapComplianceDocumentRow);
}

// ---------------------------------------------------------------------------
// Scan cursors (Supabase) — replaces the file-based last_blocks.json.
// Atomic UPSERT, no lost updates across concurrent scans.
// ---------------------------------------------------------------------------

export async function getScanCursor(chain: string): Promise<bigint> {
  const { data, error } = await supabase()
    .from('scan_cursors')
    .select('last_block')
    .eq('chain', chain)
    .maybeSingle();
  if (error) { console.error(`getScanCursor(${chain}) error:`, error.message); return 0n; }
  if (!data?.last_block) return 0n;
  return BigInt(data.last_block);
}

export async function setScanCursor(chain: string, lastBlock: bigint): Promise<void> {
  const { error } = await supabase()
    .from('scan_cursors')
    .upsert({ chain, last_block: lastBlock.toString(), updated_at: new Date().toISOString() }, { onConflict: 'chain' });
  if (error) console.error(`setScanCursor(${chain}) error:`, error.message);
}

// ---------------------------------------------------------------------------
// Deposits ledger (Supabase) — every inbound escrow transfer, matched or not.
// ---------------------------------------------------------------------------

export interface DepositRow {
  chain: string;
  token: string;
  amountRaw: string;
  amountUsd: number;
  fromAddress: string;
  txHash: string;
  logIndex: number | null;
  detectedAt: number;
}

/**
 * Record a batch of deposits idempotently. Uses onConflict to skip
 * already-seen transfers (tx_hash + log_index unique for EVM;
 * tx_hash + chain unique for Solana).
 */
export async function recordDeposits(rows: DepositRow[]): Promise<void> {
  if (!rows.length) return;
  // Map camelCase to snake_case for DB
  const dbRows = rows.map(r => ({
    chain: r.chain,
    token: r.token,
    amount_raw: r.amountRaw,
    amount_usd: r.amountUsd,
    from_address: r.fromAddress,
    tx_hash: r.txHash,
    log_index: r.logIndex,
    detected_at: r.detectedAt,
  }));
  const { error } = await supabase()
    .from('deposits')
    .upsert(dbRows, {
      onConflict: 'tx_hash,log_index',
      ignoreDuplicates: true,
    });
  if (error) console.error('recordDeposits error:', error.message);
}

/**
 * Mark a deposit as matched to a claim (so it leaves the "orphaned" view).
 */
export async function matchDeposit(
  txHash: string,
  logIndex: number | null,
  claimCode: string,
): Promise<void> {
  const query = supabase()
    .from('deposits')
    .update({ matched_claim_code: claimCode })
    .eq('tx_hash', txHash);
  if (logIndex === null) {
    query.is('log_index', null);
  } else {
    query.eq('log_index', logIndex);
  }
  const { error } = await query;
  if (error) console.error('matchDeposit error:', error.message);
}

/**
 * Unmatched deposits — money in escrow with no linked claim.
 * These are the admin's "orphaned funds" reconciliation view.
 */
export async function getUnmatchedDeposits(limit = 50): Promise<any[]> {
  const { data, error } = await supabase()
    .from('deposits')
    .select('*')
    .is('matched_claim_code', null)
    .order('detected_at', { ascending: false })
    .limit(limit);
  if (error) { console.error('getUnmatchedDeposits error:', error.message); return []; }
  return data || [];
}
