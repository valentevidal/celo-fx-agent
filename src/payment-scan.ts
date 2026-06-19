import { type Address } from 'viem';
import { type ChainId } from './chains';
import { computeDepositAddress, getDepositFactoryAddress } from './deposit-address';
import { sweepDepositAddress, type DepositSweepResult } from './deposit-sweep';
import { scanDepositAddressForAmount, scanForAmount, type MatchResult } from './scanner';
import { type Claim } from './state';

type ScanResult = { match: MatchResult; chains: ChainId[] };

export interface PaymentScanResult {
  scan: ScanResult;
  depositAddress?: Address;
  sweep?: DepositSweepResult;
}

export interface PaymentScanDeps {
  getFactoryAddress?: typeof getDepositFactoryAddress;
  scanDepositAddressForAmount?: typeof scanDepositAddressForAmount;
  scanForAmount?: typeof scanForAmount;
  sweepDepositAddress?: typeof sweepDepositAddress;
}

export interface PaymentScanOptions extends PaymentScanDeps {
  preferredChain?: ChainId;
  expectedPayer?: string;
}

export async function scanForPaymentClaim(
  claim: Claim,
  opts: PaymentScanOptions = {},
): Promise<PaymentScanResult> {
  const getFactory = opts.getFactoryAddress ?? getDepositFactoryAddress;
  const scanDepositAddress = opts.scanDepositAddressForAmount ?? scanDepositAddressForAmount;
  const scanSharedWallet = opts.scanForAmount ?? scanForAmount;
  const sweepDeposit = opts.sweepDepositAddress ?? sweepDepositAddress;

  const factoryAddress = claim.sourceChain === 'base' && claim.sourceToken === 'USDC'
    ? getFactory('base')
    : undefined;

  if (factoryAddress) {
    const depositAddress = computeDepositAddress({
      factory: factoryAddress,
      paymentReference: claim.code,
    });
    const scan = await scanDepositAddress(
      claim.amountUsd,
      'base',
      depositAddress,
      'USDC',
    );
    if (scan.match.outcome !== 'unmatched') {
      const sweep = await sweepDeposit({
        chainId: 'base',
        factoryAddress,
        paymentReference: claim.code,
        tokenSymbol: 'USDC',
      });
      return { scan, depositAddress, sweep };
    }
  }

  const scan = await scanSharedWallet(claim.amountUsd, opts.preferredChain, opts.expectedPayer, claim.code);
  return { scan };
}
