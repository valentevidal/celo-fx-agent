import { randomBytes } from 'crypto';
import Database from 'better-sqlite3';
import { createClient } from '@supabase/supabase-js';
import ws from 'ws';
import { type ChainId } from './chains';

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
// SQLite (ephemeral session state)
// ---------------------------------------------------------------------------

const DB_PATH = process.env.DB_PATH || (require('fs').existsSync('/data') ? '/data/settley.db' : 'settley.db');
const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    chat_id INTEGER PRIMARY KEY,
    stage TEXT NOT NULL,
    language TEXT,
    amount_usd REAL,
    amount_in TEXT,
    min_out TEXT,
    expected_out REAL,
    currency_code TEXT,
    c_token TEXT,
    country TEXT,
    token_out TEXT,
    exchange_provider TEXT,
    exchange_id TEXT,
    sender_name TEXT,
    selected_chain TEXT,
    pending_claim_code TEXT,
    payout_method TEXT,
    pending_intent_data TEXT,
    pending_verification_data TEXT,
    pending_payment_data TEXT
  );
`);

function ensureColumn(table: string, column: string, definition: string): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!rows.some((row) => row.name === column)) {
    db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
  }
}

ensureColumn('sessions', 'pending_verification_data', 'TEXT');
ensureColumn('sessions', 'pending_payment_data', 'TEXT');
ensureColumn('sessions', 'pending_intent_data', 'TEXT');
ensureColumn('sessions', 'sender_name', 'TEXT');
ensureColumn('sessions', 'pending_bank_details', 'TEXT');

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
    .gte('created_at', new Date(sinceMs).toISOString())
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
  | 'awaiting_form_amount'
  | 'awaiting_form_recipient';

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
}

export function getSession(chatId: number): Session {
  const row = db.prepare('SELECT * FROM sessions WHERE chat_id = ?').get(chatId) as any;
  const base: Session = row ? {
    stage: row.stage,
    language: row.language || undefined,
    amountUsd: row.amount_usd || undefined,
    amountIn: row.amount_in ? BigInt(row.amount_in) : undefined,
    minOut: row.min_out ? BigInt(row.min_out) : undefined,
    expectedOut: row.expected_out || undefined,
    currencyCode: row.currency_code || undefined,
    cToken: row.c_token || undefined,
    country: row.country || undefined,
    tokenOut: row.token_out || undefined,
    exchangeProvider: row.exchange_provider || undefined,
    exchangeId: row.exchange_id || undefined,
    senderName: row.sender_name || undefined,
    selectedChain: row.selected_chain || undefined,
    pendingClaimCode: row.pending_claim_code || undefined,
    payoutMethod: row.payout_method || undefined,
    pendingIntentData: row.pending_intent_data ? JSON.parse(row.pending_intent_data) : undefined,
    pendingVerificationData: row.pending_verification_data ? JSON.parse(row.pending_verification_data) : undefined,
    pendingPaymentData: row.pending_payment_data ? JSON.parse(row.pending_payment_data) : undefined,
    pendingBankDetails: row.pending_bank_details ? JSON.parse(row.pending_bank_details) : undefined,
  } : { stage: 'idle' };

  if (!row) saveSession(chatId, base);

  return new Proxy(base, {
    set(target, prop, value) {
      (target as any)[prop] = value;
      saveSession(chatId, target);
      return true;
    },
  }) as Session;
}

function saveSession(chatId: number, s: Session): void {
  db.prepare(`
    INSERT OR REPLACE INTO sessions (
      chat_id, stage, language, amount_usd, amount_in, min_out, expected_out,
      currency_code, c_token, country, token_out, exchange_provider, exchange_id,
      sender_name, selected_chain, pending_claim_code, payout_method,
      pending_intent_data, pending_verification_data, pending_payment_data,
      pending_bank_details
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    chatId,
    s.stage,
    s.language || null,
    s.amountUsd || null,
    s.amountIn ? s.amountIn.toString() : null,
    s.minOut ? s.minOut.toString() : null,
    s.expectedOut || null,
    s.currencyCode || null,
    s.cToken || null,
    s.country || null,
    s.tokenOut || null,
    s.exchangeProvider || null,
    s.exchangeId || null,
    s.senderName || null,
    s.selectedChain || null,
    s.pendingClaimCode || null,
    s.payoutMethod || null,
    s.pendingIntentData ? JSON.stringify(s.pendingIntentData) : null,
    s.pendingVerificationData ? JSON.stringify(s.pendingVerificationData) : null,
    s.pendingPaymentData ? JSON.stringify(s.pendingPaymentData) : null,
    s.pendingBankDetails ? JSON.stringify(s.pendingBankDetails) : null,
  );
}

export function deleteSession(chatId: number): void {
  db.prepare('DELETE FROM sessions WHERE chat_id = ?').run(chatId);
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
