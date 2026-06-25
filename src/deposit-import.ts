import {
  decodeEventLog,
  formatUnits,
  getAddress,
  type Address,
  type Hex,
} from 'viem';
import {
  ERC20_TRANSFER_EVENT,
  EVM_CHAINS,
  type ChainId,
} from './chains';
import { getDepositFactoryAddress, readDepositAddress } from './deposit-address';
import { sweepDepositAddress } from './deposit-sweep';
import { isDeterministicPaymentAsset } from './settlement-asset';
import {
  getAllClaims,
  markClaimFundedFromPending,
  matchDeposit,
  recordDeposits,
  reviveExpiredToFunded,
  type Claim,
  type DepositRow,
} from './state';
import { matchPayment, type DepositCandidate } from './scanner';

type ImportStatus = 'imported_orphan' | 'recovered_payment' | 'blocked' | 'not_imported';

export interface DepositImportResult {
  status: ImportStatus;
  txHash: string;
  imported?: number;
  paymentReference?: string;
  claimStatus?: string;
  reason?: string;
}

function eqAddress(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return false;
  }
}

function amountUsd(amount: bigint, decimals: number): number {
  return Number(formatUnits(amount, decimals));
}

async function matchingPaymentClaim(opts: {
  chainId: ChainId;
  tokenSymbol: string;
  to: Address;
  claims: Claim[];
}): Promise<Claim | undefined> {
  const factory = getDepositFactoryAddress(opts.chainId);
  if (!factory) return undefined;

  for (const claim of opts.claims) {
    if (!claim.code.startsWith('PAY-')) continue;
    if (!['pending', 'expired'].includes(claim.status)) continue;
    if (claim.sourceTxHash) continue;
    if (claim.sourceChain !== opts.chainId) continue;
    if (claim.sourceToken !== opts.tokenSymbol) continue;
    if (!isDeterministicPaymentAsset(claim.sourceChain, claim.sourceToken)) continue;

    try {
      const depositAddress = await readDepositAddress({
        chainId: opts.chainId,
        factory,
        paymentReference: claim.code,
      });
      if (eqAddress(depositAddress, opts.to)) return claim;
    } catch {
      // Keep scanning other claims; one stale/bad claim should not block import.
    }
  }

  return undefined;
}

export async function importDepositTx(txHash: string): Promise<DepositImportResult> {
  const normalizedHash = txHash.trim() as Hex;
  if (!/^0x[a-fA-F0-9]{64}$/.test(normalizedHash)) {
    return { status: 'not_imported', txHash, reason: 'invalid_tx_hash' };
  }

  const claims = await getAllClaims();

  for (const chain of EVM_CHAINS) {
    let receipt: Awaited<ReturnType<typeof chain.client.getTransactionReceipt>>;
    try {
      receipt = await chain.client.getTransactionReceipt({ hash: normalizedHash });
    } catch {
      continue;
    }
    if (receipt.status !== 'success') {
      return { status: 'not_imported', txHash: normalizedHash, reason: 'tx_not_successful' };
    }

    const importedRows: DepositRow[] = [];

    for (const log of receipt.logs) {
      const token = chain.tokens.find((candidate) => eqAddress(candidate.address, log.address));
      if (!token) continue;

      let decoded: { args: { from?: Address; to?: Address; value?: bigint } };
      try {
        decoded = decodeEventLog({
          abi: [ERC20_TRANSFER_EVENT],
          data: log.data,
          topics: log.topics,
        }) as typeof decoded;
      } catch {
        continue;
      }

      const from = decoded.args.from;
      const to = decoded.args.to;
      const value = decoded.args.value;
      if (!from || !to || !value || value <= 0n) continue;

      const row: DepositRow = {
        chain: chain.id,
        token: token.symbol,
        amountRaw: value.toString(),
        amountUsd: amountUsd(value, token.decimals),
        fromAddress: from.toLowerCase(),
        txHash: normalizedHash,
        logIndex: log.logIndex,
        detectedAt: Date.now(),
      };

      if (eqAddress(to, chain.escrowWallet)) {
        importedRows.push(row);
        continue;
      }

      const claim = await matchingPaymentClaim({
        chainId: chain.id,
        tokenSymbol: token.symbol,
        to,
        claims,
      });
      if (!claim) continue;

      const candidate: DepositCandidate = {
        txHash: normalizedHash,
        from,
        amount: value,
        decimals: token.decimals,
        token: token.symbol,
        blockNumber: log.blockNumber,
        logIndex: log.logIndex,
        chain: chain.id,
      };
      const match = matchPayment(claim.amountUsd, [candidate]);
      if (match.outcome !== 'funded') {
        return {
          status: 'blocked',
          txHash: normalizedHash,
          paymentReference: claim.code,
          reason: 'amount_does_not_match_payment_reference',
        };
      }

      const factory = getDepositFactoryAddress(chain.id);
      if (!factory) {
        return { status: 'blocked', txHash: normalizedHash, paymentReference: claim.code, reason: 'deposit_factory_not_configured' };
      }
      const sweep = await sweepDepositAddress({
        chainId: chain.id,
        factoryAddress: factory,
        paymentReference: claim.code,
        tokenSymbol: token.symbol,
      });
      if (sweep.status !== 'swept') {
        return {
          status: 'blocked',
          txHash: normalizedHash,
          paymentReference: claim.code,
          reason: sweep.reason || sweep.error || 'sweep_not_completed',
        };
      }

      await recordDeposits([row]);
      const payoutDetails = {
        payer: from.toLowerCase(),
        tokenSummary: token.symbol,
        refundTransfers: JSON.stringify([{
          token: token.symbol,
          amount: value.toString(),
          decimals: token.decimals,
          txHash: normalizedHash,
        }]),
        depositAddress: getAddress(to),
        sweepStatus: sweep.status,
        sweepTxHash: sweep.txHash || '',
        recoveredBy: 'admin_import_tx',
      };
      const funded = claim.status === 'expired'
        ? await reviveExpiredToFunded(claim.code, chain.id, token.symbol, normalizedHash, payoutDetails)
        : await markClaimFundedFromPending(claim.code, chain.id, token.symbol, normalizedHash, payoutDetails);
      if (!funded) {
        return { status: 'blocked', txHash: normalizedHash, paymentReference: claim.code, reason: 'claim_status_changed' };
      }
      await matchDeposit(normalizedHash, log.logIndex ?? null, claim.code);
      return {
        status: 'recovered_payment',
        txHash: normalizedHash,
        paymentReference: claim.code,
        claimStatus: 'funded',
      };
    }

    if (importedRows.length) {
      await recordDeposits(importedRows);
      return { status: 'imported_orphan', txHash: normalizedHash, imported: importedRows.length };
    }
  }

  return { status: 'not_imported', txHash: normalizedHash, reason: 'no_supported_custody_transfer_found' };
}
