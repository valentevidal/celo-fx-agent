import { randomBytes } from 'crypto';
import { type ChainId } from './chains';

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
  | 'expired';

export type PayoutMethod = 'bank' | 'airtime' | 'card' | 'wallet';

export interface Claim {
  id: string;
  code: string;
  senderChatId: number;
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

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export type Stage =
  | 'idle'
  | 'awaiting_confirm_send'
  | 'awaiting_payment'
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
  selectedChain?: ChainId;
  pendingClaimCode?: string;
  payoutMethod?: PayoutMethod;
  awaitingEmailForClaimCode?: boolean;
}

// ---------------------------------------------------------------------------
// In-memory stores
// ---------------------------------------------------------------------------

const claims = new Map<string, Claim>();
const sessions = new Map<number, Session>();

export function getClaim(code: string): Claim | undefined {
  return claims.get(code);
}

export function setClaim(code: string, claim: Claim): void {
  claims.set(code, claim);
}

export function getSession(chatId: number): Session {
  let s = sessions.get(chatId);
  if (!s) {
    s = { stage: 'idle' };
    sessions.set(chatId, s);
  }
  return s;
}

export function deleteSession(chatId: number): void {
  sessions.delete(chatId);
}

export function generateClaimCode(): string {
  let code: string;
  do {
    code = 'STL-' + randomBytes(2).toString('hex').toUpperCase();
  } while (claims.has(code));
  return code;
}
