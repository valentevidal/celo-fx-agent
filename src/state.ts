import { randomBytes } from 'crypto';
import Database from 'better-sqlite3';
import { type ChainId } from './chains';

// ---------------------------------------------------------------------------
// SQLite Persistence
// ---------------------------------------------------------------------------

const db = new Database('settley.db');

// Initialize tables
db.exec(`
  CREATE TABLE IF NOT EXISTS claims (
    code TEXT PRIMARY KEY,
    sender_chat_id INTEGER NOT NULL,
    sender_name TEXT,
    amount_usd REAL NOT NULL,
    source_chain TEXT,
    source_token TEXT,
    source_tx_hash TEXT,
    currency TEXT NOT NULL,
    country TEXT NOT NULL,
    expected_local_amount REAL,
    rate REAL,
    status TEXT NOT NULL,
    payment_link TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    payout_method TEXT,
    payout_details TEXT
  );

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
ensureColumn('claims', 'sender_name', 'TEXT');

// ---------------------------------------------------------------------------
// Claim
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
    senderChatId: row.sender_chat_id,
    senderName: row.sender_name || undefined,
    amountUsd: row.amount_usd,
    sourceChain: row.source_chain,
    sourceToken: row.source_token,
    sourceTxHash: row.source_tx_hash,
    currency: row.currency,
    country: row.country,
    expectedLocalAmount: row.expected_local_amount,
    rate: row.rate,
    status: row.status,
    paymentLink: row.payment_link,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    payoutMethod: row.payout_method || undefined,
    payoutDetails: row.payout_details ? JSON.parse(row.payout_details) : undefined,
  };
}

export function getClaim(code: string): Claim | undefined {
  const row = db.prepare('SELECT * FROM claims WHERE code = ?').get(code) as any;
  if (!row) return undefined;
  return mapClaimRow(row);
}

export function setClaim(code: string, claim: Claim): void {
  db.prepare(`
    INSERT OR REPLACE INTO claims (
      code, sender_chat_id, sender_name, amount_usd, source_chain, source_token,
      source_tx_hash, currency, country, expected_local_amount, rate,
      status, payment_link, created_at, expires_at, payout_method, payout_details
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    claim.code,
    claim.senderChatId,
    claim.senderName || null,
    claim.amountUsd,
    claim.sourceChain,
    claim.sourceToken,
    claim.sourceTxHash,
    claim.currency,
    claim.country,
    claim.expectedLocalAmount,
    claim.rate,
    claim.status,
    claim.paymentLink,
    claim.createdAt,
    claim.expiresAt,
    claim.payoutMethod || null,
    claim.payoutDetails ? JSON.stringify(claim.payoutDetails) : null
  );
}

export function updateClaimStatus(code: string, status: ClaimStatus, updates: Partial<Claim> = {}): void {
  const existing = getClaim(code);
  if (!existing) return;
  
  const updated = { ...existing, status, ...updates };
  setClaim(code, updated);
}
export function getClaimBySourceTxHash(txHash: string): Claim | undefined {
  const row = db.prepare(`
    SELECT *
    FROM claims
    WHERE source_tx_hash = ?
      OR source_tx_hash LIKE ?
      OR source_tx_hash LIKE ?
      OR source_tx_hash LIKE ?
    LIMIT 1
  `).get(txHash, `${txHash},%`, `%,${txHash}`, `%,${txHash},%`) as any;
  if (!row) return undefined;
  return mapClaimRow(row);
}

export function markClaimFundedFromPending(
  code: string,
  sourceChain: ChainId,
  sourceToken: string,
  sourceTxHash: string,
  payoutDetails: Record<string, string> = {},
): boolean {
  const sourceTxHashes = sourceTxHash.split(',').map((hash) => hash.trim()).filter(Boolean);
  for (const hash of sourceTxHashes) {
    const existing = getClaimBySourceTxHash(hash);
    if (existing && existing.code !== code) return false;
  }

  const result = db
    .prepare(`
      UPDATE claims
      SET status = ?, source_chain = ?, source_token = ?, source_tx_hash = ?, payout_details = ?
      WHERE code = ?
        AND status = ?
    `)
    .run(
      'funded',
      sourceChain,
      sourceToken,
      sourceTxHash,
      Object.keys(payoutDetails).length ? JSON.stringify(payoutDetails) : null,
      code,
      'pending',
    );
  return result.changes > 0;
}

export function lockClaimForPayout(
  code: string,
  payoutMethod: PayoutMethod,
  payoutDetails: Record<string, string>,
): boolean {
  const result = db
    .prepare(`
      UPDATE claims
      SET status = ?, payout_method = ?, payout_details = ?
      WHERE code = ? AND status = ?
    `)
    .run('paying', payoutMethod, JSON.stringify(payoutDetails), code, 'funded');
  return result.changes > 0;
}

export function getPendingClaims(): Claim[] {
  const rows = db.prepare('SELECT * FROM claims WHERE status IN (?, ?)').all('pending', 'funded') as any[];
  return rows.map((row) => mapClaimRow(row));
}

export function getAllClaims(): Claim[] {
  const rows = db.prepare('SELECT * FROM claims ORDER BY created_at DESC').all() as any[];
  return rows.map((row) => mapClaimRow(row));
}

// ---------------------------------------------------------------------------
// Session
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
  | 'awaiting_payout_details';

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
  } : { stage: 'idle' };

  if (!row) {
    saveSession(chatId, base);
  }

  // Return a Proxy that automatically persists mutations to SQLite
  return new Proxy(base, {
    set(target, prop, value) {
      (target as any)[prop] = value;
      saveSession(chatId, target);
      return true;
    }
  }) as Session;
}

function saveSession(chatId: number, s: Session): void {
  db.prepare(`
    INSERT OR REPLACE INTO sessions (
      chat_id, stage, language, amount_usd, amount_in, min_out, expected_out,
      currency_code, c_token, country, token_out, exchange_provider, exchange_id,
      sender_name, selected_chain, pending_claim_code, payout_method, pending_intent_data, pending_verification_data, pending_payment_data
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    s.pendingPaymentData ? JSON.stringify(s.pendingPaymentData) : null
  );
}

export function deleteSession(chatId: number): void {
  db.prepare('DELETE FROM sessions WHERE chat_id = ?').run(chatId);
}

export function generateClaimCode(): string {
  let code: string;
  do {
    code = 'STL-' + randomBytes(6).toString('hex').toUpperCase();
  } while (getClaim(code));
  return code;
}
