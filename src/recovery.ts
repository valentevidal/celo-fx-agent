// Shared refund / claim-issuance logic for orphaned deposits and stuck
// claims. Both the admin HTTP routes and the Telegram self-serve commands
// call into these — one place that knows how money moves back out of
// escrow, instead of the same logic duplicated per entry point.

import { type ChainId, getEvmChain } from './chains';
import { executeEscrowTransferTo, parseWalletTransferPlan } from './payout';
import {
  type Claim, updateClaimStatus, generateClaimCode, setClaim, matchDeposit, supabase,
} from './state';
import { formatUnits } from 'viem';

/** Bad input / not-refundable-yet — maps to HTTP 400, not a failed transfer (502). */
export class RefundValidationError extends Error {}

export interface RawDepositRow {
  tx_hash: string;
  chain: string;
  token: string;
  amount_raw: string;
  amount_usd: number;
  from_address: string;
  log_index: number | null;
}

export async function findUnmatchedDeposit(txHash: string, logIndex: number | null): Promise<RawDepositRow | undefined> {
  const query = supabase()
    .from('deposits')
    .select('*')
    .eq('tx_hash', txHash)
    .is('matched_claim_code', null);
  if (logIndex === null) {
    query.is('log_index', null);
  } else {
    query.eq('log_index', logIndex);
  }
  const { data, error } = await query.maybeSingle();
  if (error || !data) return undefined;
  return data as RawDepositRow;
}

/**
 * Refund a claim's recorded transfers back to its payer wallet.
 * `source` is recorded on the claim for audit (e.g. 'admin' or a sender's
 * own chat id) — who triggered this, not who receives the money (that's
 * always the recorded payer).
 */
export async function refundClaimToPayer(
  claim: Claim,
  opts: { recipientOverride?: string; source: string },
): Promise<{ recipient: string; txHashes: string[] }> {
  const recipient = (opts.recipientOverride || claim.payoutDetails?.payer || '').trim();
  if (!recipient) {
    throw new RefundValidationError('No recipient address — this claim has no recorded payer wallet.');
  }
  if (!claim.sourceChain || !claim.sourceToken) {
    throw new RefundValidationError('Claim has no source chain/token recorded');
  }

  const transfers = parseWalletTransferPlan(claim.payoutDetails);
  if (!transfers.length) {
    throw new RefundValidationError('No refundable transfers recorded on this claim');
  }

  try {
    const results: Array<{ token: string; txHash: string }> = [];
    for (const transfer of transfers) {
      // Convert raw token units to display units
      const decimals = transfer.decimals ?? getEvmChain(claim.sourceChain)?.tokens.find(t => t.symbol === transfer.token)?.decimals;
      if (!decimals) {
        throw new Error(`Cannot determine decimals for token ${transfer.token} on chain ${claim.sourceChain}`);
      }
      const displayAmount = formatUnits(BigInt(transfer.amount), decimals);
      
      const result = await executeEscrowTransferTo(
        claim.sourceChain,
        transfer.token,
        recipient as `0x${string}`,
        displayAmount,
      );
      results.push({ token: result.token, txHash: result.txHash });
    }
    const txHashes = results.map((r) => r.txHash);
    await updateClaimStatus(claim.code, 'refunded', {
      payoutDetails: {
        ...(claim.payoutDetails || {}),
        refundTo: recipient,
        refundTxHashes: txHashes.join(','),
        refundedAt: new Date().toISOString(),
        refundSource: opts.source,
      },
    });
    return { recipient, txHashes };
  } catch (e: any) {
    await updateClaimStatus(claim.code, 'refund_pending', {
      payoutDetails: {
        ...(claim.payoutDetails || {}),
        refundError: e.shortMessage || e.message,
        refundFailedAt: new Date().toISOString(),
      },
    });
    throw e;
  }
}

/** Refund an orphaned deposit's full amount back to its own sending wallet. */
export async function refundDepositToSender(
  depositRow: RawDepositRow,
  opts: { source: string },
): Promise<{ refundTxHash: string; recipient: string; amount: number; chain: string }> {
  // Convert amount_raw (base units) to display amount — executeEscrowTransferTo
  // calls parseUnits() internally, so passing raw units would over-transfer.
  const chain = getEvmChain(depositRow.chain as ChainId);
  if (!chain) throw new Error(`Unknown chain ${depositRow.chain} for refund`);
  const token = chain.tokens.find((t) => t.symbol === depositRow.token);
  if (!token) throw new Error(`Unknown token ${depositRow.token} on ${depositRow.chain} for refund`);
  const displayAmount = formatUnits(BigInt(depositRow.amount_raw), token.decimals);
  
  const result = await executeEscrowTransferTo(
    depositRow.chain as ChainId,
    depositRow.token,
    depositRow.from_address as `0x${string}`,
    displayAmount,
  );
  // Filter by both tx_hash AND log_index to avoid marking sibling deposits.
  await supabase()
    .from('deposits')
    .update({ matched_claim_code: `REFUND:${result.txHash}:${opts.source}` })
    .eq('tx_hash', depositRow.tx_hash)
    .eq('log_index', depositRow.log_index)
    .is('matched_claim_code', null);
  return {
    refundTxHash: result.txHash,
    recipient: depositRow.from_address,
    amount: depositRow.amount_usd,
    chain: depositRow.chain,
  };
}

/**
 * Create a brand-new claim code for an orphaned deposit, using its full
 * recorded amount/chain/token. Records the deposit's own from_address as
 * payer and a refund transfer plan, so it stays refundable later through
 * refundClaimToPayer if it goes unclaimed.
 */
export async function issueClaimFromDeposit(
  depositRow: RawDepositRow,
  opts: { senderChatId: number; senderName?: string; claimLink: (code: string) => string; source: string },
): Promise<{ code: string; claimLink: string; amountUsd: number; chain: string }> {
  const code = await generateClaimCode();
  const claimLink = opts.claimLink(code);
  const now = Date.now();

  await setClaim(code, {
    id: code,
    code,
    senderChatId: opts.senderChatId,
    senderName: opts.senderName,
    amountUsd: Number(depositRow.amount_usd),
    sourceChain: depositRow.chain as ChainId,
    sourceToken: depositRow.token,
    sourceTxHash: depositRow.tx_hash,
    currency: 'USD',
    country: '',
    expectedLocalAmount: Number(depositRow.amount_usd),
    status: 'funded',
    paymentLink: claimLink,
    createdAt: now,
    expiresAt: now + 30 * 24 * 60 * 60 * 1000,
    payoutDetails: {
      payer: depositRow.from_address,
      refundTransfers: JSON.stringify([{
        token: depositRow.token,
        amount: depositRow.amount_raw,
        decimals: getEvmChain(depositRow.chain as ChainId)?.tokens.find(t => t.symbol === depositRow.token)?.decimals ?? 6,
        txHash: depositRow.tx_hash,
      }]),
      issuedFromDepositTxHash: depositRow.tx_hash,
      issuedBy: opts.source,
    },
  });
  await matchDeposit(depositRow.tx_hash, depositRow.log_index ?? null, code);

  return { code, claimLink, amountUsd: depositRow.amount_usd, chain: depositRow.chain };
}
