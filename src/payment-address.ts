import { getAddress, type Address } from 'viem';
import { type ChainId } from './chains';
import { readDepositAddress } from './deposit-address';
import { isDeterministicPaymentAsset } from './settlement-asset';
import { type Claim } from './state';

export interface PaymentAddressResponse {
  paymentReference: string;
  chain: string;
  token: string;
  amountUsd: number;
  depositAddress: Address;
}

export interface PaymentAddressSelection {
  response: PaymentAddressResponse;
  claimUpdates?: Pick<Claim, 'sourceChain' | 'sourceToken'>;
}

function normalizeRequestedChain(value?: string | null): ChainId | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'base' || normalized === 'arbitrum' || normalized === 'celo' || normalized === 'solana') {
    return normalized;
  }
  throw new Error('Unsupported payment network');
}

function normalizeRequestedToken(value?: string | null): string | undefined {
  const normalized = value?.trim().toUpperCase();
  return normalized || undefined;
}

export async function buildPaymentAddress(opts: {
  claim: Claim;
  factoryAddress: Address;
  factoryClient?: { readContract: (request: unknown) => Promise<unknown> };
}): Promise<PaymentAddressResponse> {
  if (!opts.claim.code.startsWith('PAY-')) {
    throw new Error('Claim is not a payment reference');
  }
  if (opts.claim.status !== 'pending') {
    throw new Error('Payment is not awaiting payment');
  }
  if (opts.claim.expiresAt < Date.now()) {
    throw new Error('Payment link has expired');
  }
  if (!isDeterministicPaymentAsset(opts.claim.sourceChain, opts.claim.sourceToken)) {
    throw new Error('Copy-address payments are only active for Base or Arbitrum USDC');
  }

  const depositAddress = await readDepositAddress({
    chainId: opts.claim.sourceChain,
    factory: getAddress(opts.factoryAddress),
    paymentReference: opts.claim.code,
    client: opts.factoryClient,
  });

  return {
    paymentReference: opts.claim.code,
    chain: opts.claim.sourceChain,
    token: opts.claim.sourceToken,
    amountUsd: opts.claim.amountUsd,
    depositAddress,
  };
}

export async function resolvePaymentAddressSelection(opts: {
  claim: Claim;
  factoryAddress: Address;
  factoryClient?: { readContract: (request: unknown) => Promise<unknown> };
  requestedChain?: string | null;
  requestedToken?: string | null;
}): Promise<PaymentAddressSelection> {
  const selectedChain = normalizeRequestedChain(opts.requestedChain) ?? opts.claim.sourceChain;
  const selectedToken = normalizeRequestedToken(opts.requestedToken) ?? opts.claim.sourceToken;
  const selectedClaim = {
    ...opts.claim,
    sourceChain: selectedChain,
    sourceToken: selectedToken,
  };
  const response = await buildPaymentAddress({
    claim: selectedClaim,
    factoryAddress: opts.factoryAddress,
    factoryClient: opts.factoryClient,
  });
  const claimUpdates = selectedChain !== opts.claim.sourceChain || selectedToken !== opts.claim.sourceToken
    ? { sourceChain: selectedChain, sourceToken: selectedToken }
    : undefined;

  return { response, claimUpdates };
}
