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
import { ERC20_BALANCE_ABI } from './config';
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

/**
 * Finds a PAY-claim whose deterministic vault matches `to` but has already been
 * funded or linked to a tx (i.e. would be skipped by matchingPaymentClaim).
 * Used to detect late/duplicate transfers to a used vault so they can be
 * rescued as orphaned deposits rather than silently dropped.
 */
async function matchingUsedPaymentVault(opts: {
  chainId: ChainId;
  tokenSymbol: string;
  to: Address;
  claims: Claim[];
}): Promise<Claim | undefined> {
  const factory = getDepositFactoryAddress(opts.chainId);
  if (!factory) return undefined;

  for (const claim of opts.claims) {
    if (!claim.code.startsWith('PAY-')) continue;
    // Only look at claims that matchingPaymentClaim would skip
    const isPendingUnlinked = ['pending', 'expired'].includes(claim.status) && !claim.sourceTxHash;
    if (isPendingUnlinked) continue;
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
      // Keep scanning
    }
  }
  return undefined;
}

/**
 * Re-fetch a tx receipt and return the ERC-20 transfer destination at the
 * given log index. Used to determine whether an orphaned deposit landed in a
 * vault (non-escrow) address so admin can invoke factory sweep/refund.
 */
export async function getVaultAddressFromTx(opts: {
  chainId: ChainId;
  txHash: string;
  logIndex: number | null;
}): Promise<Address | undefined> {
  const chain = EVM_CHAINS.find((c) => c.id === opts.chainId);
  if (!chain) return undefined;

  let receipt: Awaited<ReturnType<typeof chain.client.getTransactionReceipt>>;
  try {
    receipt = await chain.client.getTransactionReceipt({ hash: opts.txHash as Hex });
  } catch {
    return undefined;
  }

  for (const log of receipt.logs) {
    if (opts.logIndex !== null && log.logIndex !== opts.logIndex) continue;
    const token = chain.tokens.find((t) => eqAddress(t.address, log.address));
    if (!token) continue;
    try {
      const decoded = decodeEventLog({
        abi: [ERC20_TRANSFER_EVENT],
        data: log.data,
        topics: log.topics,
      }) as { args: { from?: Address; to?: Address; value?: bigint } };
      if (decoded.args.to) return getAddress(decoded.args.to);
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Iterate all PAY claims and find one whose deterministic vault equals
 * `vaultAddress`. Returns the matching claim code (payment reference) or
 * undefined if none is found or the factory is not configured.
 */
export async function findPaymentRefForVault(opts: {
  chainId: ChainId;
  tokenSymbol: string;
  vaultAddress: Address;
}): Promise<string | undefined> {
  const factory = getDepositFactoryAddress(opts.chainId);
  if (!factory) return undefined;

  const claims = await getAllClaims();
  for (const claim of claims) {
    if (!claim.code.startsWith('PAY-')) continue;
    if (claim.sourceChain !== opts.chainId) continue;
    if (claim.sourceToken !== opts.tokenSymbol) continue;
    try {
      const addr = await readDepositAddress({ chainId: opts.chainId, factory, paymentReference: claim.code });
      if (eqAddress(addr, opts.vaultAddress)) return claim.code;
    } catch {
      // keep scanning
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
      if (!claim) {
        // `to` is not a pending/expired vault — check if it belongs to an
        // already-funded claim. If so, sweep any remaining balance and record
        // as an orphaned deposit for admin review (don't mutate the funded claim).
        const usedVaultClaim = await matchingUsedPaymentVault({
          chainId: chain.id,
          tokenSymbol: token.symbol,
          to,
          claims,
        });
        if (!usedVaultClaim) {
          // Vault address is unrecognized (factory not configured or no matching
          // claim in DB). Record as orphan so admin can review and issue a claim.
          console.warn(`deposit-import: unrecognized vault ${to} in ${normalizedHash} — orphan recorded for admin review`);
          importedRows.push(row);
          continue;
        }

        const usedFactory = getDepositFactoryAddress(chain.id);
        if (usedFactory) {
          await sweepDepositAddress({
            chainId: chain.id,
            factoryAddress: usedFactory,
            paymentReference: usedVaultClaim.code,
            tokenSymbol: token.symbol,
          }).catch((e) => console.error(`deposit-import: sweep of used vault ${usedVaultClaim.code} failed:`, e.message));
        }
        importedRows.push(row);
        continue;
      }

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

      // Read the vault's actual token balance — sweep moves the full balance, not
      // just the amount in this specific log. A batch tx or prior duplicate send
      // can leave extra tokens that would be silently swept without being tracked.
      let vaultBalance: bigint;
      try {
        vaultBalance = await chain.client.readContract({
          address: token.address as Address,
          abi: ERC20_BALANCE_ABI,
          functionName: 'balanceOf',
          args: [to],
        }) as bigint;
      } catch {
        return { status: 'blocked', txHash: normalizedHash, paymentReference: claim.code, reason: 'vault_balance_read_failed' };
      }
      if (vaultBalance === 0n) {
        return { status: 'blocked', txHash: normalizedHash, paymentReference: claim.code, reason: 'vault_already_empty' };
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

      // Use vaultBalance (the full swept amount) rather than value (single log) so
      // refundTransfers accounts for any extra tokens that were in the vault.
      const sweepRow: DepositRow = {
        ...row,
        amountRaw: vaultBalance.toString(),
        amountUsd: amountUsd(vaultBalance, token.decimals),
      };
      await recordDeposits([sweepRow]);
      const payoutDetails = {
        payer: from.toLowerCase(),
        tokenSummary: token.symbol,
        refundTransfers: JSON.stringify([{
          token: token.symbol,
          amount: vaultBalance.toString(),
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
      await matchDeposit(normalizedHash, sweepRow.logIndex ?? null, claim.code);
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
