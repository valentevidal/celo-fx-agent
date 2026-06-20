import { getAddress, type Address } from 'viem';
import { computeDepositAddress } from './deposit-address';
import { isDeterministicPaymentAsset } from './settlement-asset';
import { type Claim } from './state';

export interface PaymentAddressResponse {
  paymentReference: string;
  chain: string;
  token: string;
  amountUsd: number;
  depositAddress: Address;
}

export function buildPaymentAddress(opts: {
  claim: Claim;
  factoryAddress: Address;
}): PaymentAddressResponse {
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

  return {
    paymentReference: opts.claim.code,
    chain: opts.claim.sourceChain,
    token: opts.claim.sourceToken,
    amountUsd: opts.claim.amountUsd,
    depositAddress: computeDepositAddress({
      factory: getAddress(opts.factoryAddress),
      paymentReference: opts.claim.code,
    }),
  };
}
