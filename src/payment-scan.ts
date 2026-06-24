import { type Address } from 'viem';
import { type ChainId } from './chains';
import { getDepositFactoryAddress, readDepositAddress } from './deposit-address';
import { sweepDepositAddress, type DepositSweepResult } from './deposit-sweep';
import { scanDepositAddressForAmount, scanForAmount, type MatchResult } from './scanner';
import { isDeterministicPaymentAsset } from './settlement-asset';
import { type Claim } from './state';

type ScanResult = { match: MatchResult; chains: ChainId[] };

export interface PaymentScanResult {
  scan: ScanResult;
  depositAddress?: Address;
  sweep?: DepositSweepResult;
  blockedReason?: 'sweep_not_completed';
}

export interface PaymentScanDeps {
  getFactoryAddress?: typeof getDepositFactoryAddress;
  readDepositAddress?: typeof readDepositAddress;
  scanDepositAddressForAmount?: typeof scanDepositAddressForAmount;
  scanForAmount?: typeof scanForAmount;
  sweepDepositAddress?: typeof sweepDepositAddress;
}

export interface PaymentScanOptions extends PaymentScanDeps {
  preferredChain?: ChainId;
  expectedPayer?: string;
}

export function paymentScanPayoutDetails(scan: PaymentScanResult): Record<string, string> {
  return {
    ...(scan.depositAddress ? { depositAddress: scan.depositAddress } : {}),
    ...(scan.sweep ? {
      sweepStatus: scan.sweep.status,
      ...(scan.sweep.txHash ? { sweepTxHash: scan.sweep.txHash } : {}),
      ...(scan.sweep.reason ? { sweepReason: scan.sweep.reason } : {}),
      ...(scan.sweep.error ? { sweepError: scan.sweep.error } : {}),
    } : {}),
    ...(scan.blockedReason ? { paymentReviewReason: scan.blockedReason } : {}),
  };
}

export async function scanForPaymentClaim(
  claim: Claim,
  opts: PaymentScanOptions = {},
): Promise<PaymentScanResult> {
  const getFactory = opts.getFactoryAddress ?? getDepositFactoryAddress;
  const readAddress = opts.readDepositAddress ?? readDepositAddress;
  const scanDepositAddress = opts.scanDepositAddressForAmount ?? scanDepositAddressForAmount;
  const scanSharedWallet = opts.scanForAmount ?? scanForAmount;
  const sweepDeposit = opts.sweepDepositAddress ?? sweepDepositAddress;

  const factoryAddress = isDeterministicPaymentAsset(claim.sourceChain, claim.sourceToken)
    ? getFactory(claim.sourceChain)
    : undefined;

  if (factoryAddress) {
    const depositAddress = await readAddress({
      chainId: claim.sourceChain,
      factory: factoryAddress,
      paymentReference: claim.code,
    });
    const scan = await scanDepositAddress(
      claim.amountUsd,
      claim.sourceChain,
      depositAddress,
      claim.sourceToken,
    );
    if (scan.match.outcome !== 'unmatched') {
      const sweep = await sweepDeposit({
        chainId: claim.sourceChain,
        factoryAddress,
        paymentReference: claim.code,
        tokenSymbol: claim.sourceToken,
      });
      if (sweep.status !== 'swept') {
        return {
          scan: {
            chains: scan.chains,
            match: {
              ...scan.match,
              outcome: 'unmatched',
              payer: undefined,
              txHashes: [],
              overpayUsd: undefined,
              matchedTransfers: [],
              unmatchedDeposits: [
                ...scan.match.matchedTransfers,
                ...scan.match.unmatchedDeposits,
              ],
            },
          },
          depositAddress,
          sweep,
          blockedReason: 'sweep_not_completed',
        };
      }
      return { scan, depositAddress, sweep };
    }
  }

  const scan = await scanSharedWallet(claim.amountUsd, opts.preferredChain, opts.expectedPayer, claim.code);
  return { scan };
}
