import { stringToHex } from 'viem';
import { TOLERANCE_USD } from './scanner';
import { PAYMENT_REFUND_DELAY_SECONDS } from './payment-contract';
import { type ChainId } from './chains';

export const DEPOSIT_REFUND_DELAY_MS = PAYMENT_REFUND_DELAY_SECONDS * 1000;

export type SenderKind = 'eoa' | 'contract' | 'custodial' | 'unknown';

export type DepositAction =
  | { kind: 'credit' }
  | { kind: 'wait' }
  | { kind: 'auto_refund' }
  | { kind: 'manual_review'; reason: string };

export interface DepositPolicyInput {
  expectedChain: ChainId;
  observedChain: ChainId;
  expectedToken: string;
  observedToken: string;
  expectedAmountUsd: number;
  observedAmountUsd: number;
  expectedDepositAddress: string;
  observedToAddress: string;
  senderKind: SenderKind;
  detectedAt: number;
  now: number;
}

export function deriveDepositSalt(paymentReference: string): `0x${string}` {
  return stringToHex(paymentReference.trim().toUpperCase(), { size: 32 });
}

function eqAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function amountMatches(expected: number, observed: number): boolean {
  return Math.abs(expected - observed) <= TOLERANCE_USD;
}

export function classifyDepositAction(input: DepositPolicyInput): DepositAction {
  const reasons: string[] = [];
  if (input.observedChain !== input.expectedChain) reasons.push('wrong_chain');
  if (input.observedToken !== input.expectedToken) reasons.push('wrong_token');
  if (!eqAddress(input.observedToAddress, input.expectedDepositAddress)) reasons.push('wrong_deposit_address');

  if (reasons.length) {
    return { kind: 'manual_review', reason: reasons.join(',') };
  }

  if (amountMatches(input.expectedAmountUsd, input.observedAmountUsd)) {
    return { kind: 'credit' };
  }

  if (input.now - input.detectedAt < DEPOSIT_REFUND_DELAY_MS) {
    return { kind: 'wait' };
  }

  if (input.senderKind !== 'eoa') {
    return { kind: 'manual_review', reason: `unsafe_refund_sender:${input.senderKind}` };
  }

  return { kind: 'auto_refund' };
}
