import { getAddress, stringToHex, type Address } from 'viem';
import { getEvmChain, type ChainId } from './chains';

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

export async function readDepositAddress(opts: {
  chainId: ChainId;
  factory: Address;
  paymentReference: string;
  client?: {
    readContract: (request: unknown) => Promise<unknown>;
  };
}): Promise<Address> {
  const chain = getEvmChain(opts.chainId);
  const client = opts.client ?? chain?.client;
  if (!client) throw new Error(`Unsupported deposit-address chain: ${opts.chainId}`);

  const address = await client.readContract({
    address: getAddress(opts.factory),
    abi: DEPOSIT_FACTORY_ABI,
    functionName: 'computeDepositAddress',
    args: [depositSalt(opts.paymentReference)],
  });
  return getAddress(String(address));
}

export function getDepositFactoryAddress(chain: ChainId): Address | undefined {
  const key = `DEPOSIT_FACTORY_${chain.toUpperCase()}_ADDRESS`;
  const value = process.env[key] || '';
  return value && /^0x[a-fA-F0-9]{40}$/.test(value) ? (value as Address) : undefined;
}
