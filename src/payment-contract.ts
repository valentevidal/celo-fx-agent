import { stringToHex, type Address } from 'viem';
import { type ChainId } from './chains';

export const PAYMENT_REFUND_DELAY_SECONDS = 20 * 60;

const DEFAULT_PAYMENT_ROUTERS: Partial<Record<ChainId, Address>> = {
  base: '0x7772281614be6f5392a43864f1fa4917d98176f6',
};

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
  const value = process.env[key] || process.env.PAYMENT_ROUTER_ADDRESS || '';
  if (value && /^0x[a-fA-F0-9]{40}$/.test(value)) return value as Address;
  return DEFAULT_PAYMENT_ROUTERS[chain];
}
