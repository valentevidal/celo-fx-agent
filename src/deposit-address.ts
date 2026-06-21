import { getCreate2Address, stringToHex, type Address } from 'viem';
import { type ChainId } from './chains';

export const DEPOSIT_VAULT_INIT_CODE_HASH = '0x77fef88dd707b0bd9b11b8a8ee42d14d81bbec857ea74b04e3d60212bdb337b7' as const;

export const DEPOSIT_FACTORY_ABI = [
  {
    type: 'function',
    name: 'computeDepositAddress',
    stateMutability: 'view',
    inputs: [{ name: 'paymentReference', type: 'bytes32' }],
    outputs: [{ name: 'deposit', type: 'address' }],
  },
  {
    type: 'function',
    name: 'sweep',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'paymentReference', type: 'bytes32' },
      { name: 'token', type: 'address' },
    ],
    outputs: [{ name: 'amount', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'refund',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'paymentReference', type: 'bytes32' },
      { name: 'token', type: 'address' },
      { name: 'recipient', type: 'address' },
    ],
    outputs: [{ name: 'amount', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'rescue',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'paymentReference', type: 'bytes32' },
      { name: 'token', type: 'address' },
      { name: 'recipient', type: 'address' },
    ],
    outputs: [{ name: 'amount', type: 'uint256' }],
  },
] as const;

export function depositSalt(paymentReference: string): `0x${string}` {
  return stringToHex(paymentReference.trim().toUpperCase(), { size: 32 });
}

export function computeDepositAddress(opts: {
  factory: Address;
  paymentReference: string;
  token?: Address;
  settlementWallet?: Address;
}): Address {
  return getCreate2Address({
    from: opts.factory,
    salt: depositSalt(opts.paymentReference),
    bytecodeHash: DEPOSIT_VAULT_INIT_CODE_HASH,
  });
}

export function getDepositFactoryAddress(chain: ChainId): Address | undefined {
  const key = `DEPOSIT_FACTORY_${chain.toUpperCase()}_ADDRESS`;
  const value = process.env[key] || '';
  return value && /^0x[a-fA-F0-9]{40}$/.test(value) ? (value as Address) : undefined;
}
