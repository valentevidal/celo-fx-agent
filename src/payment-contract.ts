import { stringToHex, type Address } from 'viem';
import { type ChainId } from './chains';

export const PAYMENT_REFUND_DELAY_SECONDS = 20 * 60;

export const PAYMENT_ROUTER_ABI = [
  {
    type: 'event',
    name: 'PaymentReceived',
    inputs: [
      { name: 'paymentReference', type: 'bytes32', indexed: true },
      { name: 'payer', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'settlementWallet', type: 'address', indexed: false },
      { name: 'refundEligibleAt', type: 'uint64', indexed: false },
    ],
  },
  {
    type: 'function',
    name: 'pay',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'paymentReference', type: 'bytes32' },
      { name: 'token', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'refundDelaySeconds', type: 'uint64' },
    ],
    outputs: [],
  },
] as const;

export function encodePaymentReference(reference: string): `0x${string}` {
  return stringToHex(reference.trim().toUpperCase(), { size: 32 });
}

export function getPaymentRouterAddress(chain: ChainId): Address | undefined {
  const key = `PAYMENT_ROUTER_${chain.toUpperCase()}_ADDRESS`;
  const value = process.env[key] || '';
  return value && /^0x[a-fA-F0-9]{40}$/.test(value) ? value as Address : undefined;
}
