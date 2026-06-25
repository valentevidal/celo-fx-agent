import { type Address, parseUnits, formatUnits } from 'viem';
import { type ChainId, getEvmChain, ERC20_TRANSFER_EVENT, solanaChain, isTreasuryTopupWallet } from './chains';
import {
  encodePaymentReference,
  getPaymentRouterAddress,
  PAYMENT_REFUND_DELAY_SECONDS,
  PAYMENT_ROUTER_ABI,
} from './payment-contract';
import {
  getScanCursor, setScanCursor, recordDeposits, matchDeposit,
  getUnmatchedDeposits, findClaimByPayerWallet,
  markClaimFundedFromPending, reviveExpiredToFunded, getClaim,
  type DepositRow, type Claim,
} from './state';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type MatchOutcome = 'funded' | 'overpayment' | 'unmatched';

export interface DepositCandidate {
  txHash: string;
  from: string;
  token: string;
  amount: bigint;
  decimals: number;
  blockNumber?: bigint;
  logIndex?: number;
  chain?: ChainId;
  paymentReference?: string;
}

export interface DepositRecord {
  chain: ChainId;
  token: string;
  amountRaw: string;
  amountUsd: number;
  fromAddress: string;
  txHash: string;
  logIndex: number | null;
  detectedAt: number;
}

export interface MatchResult {
  outcome: MatchOutcome;
  payer?: string;
  txHashes: string[];
  token?: string;
  tokenSummary?: string;
  overpayUsd?: number;
  /** The chain of the winning transfer(s). */
  chain?: ChainId;
  /** All candidates that did NOT contribute to the match — for the ledger. */
  unmatchedDeposits: DepositCandidate[];
  /** All candidates that DID contribute to the match — for refund breakdown. */
  matchedTransfers: DepositCandidate[];
}

// ---------------------------------------------------------------------------
// Pure matching — the testable core
// ---------------------------------------------------------------------------

/** USD tolerance: payments within this band of the expected amount fund. */
export const TOLERANCE_USD = 0.01;

/** Reserved ledger marker for an operator-funded treasury deposit. */
export const TREASURY_TOPUP_MATCH_CODE = 'SYSTEM:TREASURY_TOPUP';

export function classifyTreasuryTopupDeposit(
  deposit: { from_address: string },
  allowlist = process.env.TREASURY_TOPUP_WALLETS,
): typeof TREASURY_TOPUP_MATCH_CODE | undefined {
  return isTreasuryTopupWallet(deposit.from_address, allowlist)
    ? TREASURY_TOPUP_MATCH_CODE
    : undefined;
}

function toUsdMicros(amount: bigint, decimals: number): bigint {
  const usdDecimals = 6n;
  const tokenDecimals = BigInt(decimals);
  if (tokenDecimals === usdDecimals) return amount;
  if (tokenDecimals > usdDecimals) return amount / (10n ** (tokenDecimals - usdDecimals));
  return amount * (10n ** (usdDecimals - tokenDecimals));
}

function expectedUsdMicros(expectedAmountUsd: number): bigint {
  return parseUnits(expectedAmountUsd.toString(), 6);
}

function microsToUsd(micros: bigint): number {
  return Number(formatUnits(micros, 6));
}

function stableTokenPreference(tokens: Set<string>): string {
  if (tokens.has('USDC')) return 'USDC';
  if (tokens.has('USDT')) return 'USDT';
  return Array.from(tokens).sort()[0] || 'USDC';
}

/**
 * Match a set of deposit candidates against an expected USD amount.
 *
 * Three outcomes:
 *  - 'funded'      — a payer's transfers sum to within ±TOLERANCE_USD of expected.
 *  - 'overpayment' — a payer's transfers overshoot expected beyond tolerance.
 *                    The claim still funds; the excess is recoverable.
 *  - 'unmatched'   — no payer reached the amount.
 *
 * Candidates grouped by payer (wallet), preserving multi-send support.
 * Unmatched candidates are returned for the deposits ledger so no
 * transfer to the escrow is ever silently lost.
 */
/**
 * Match a set of deposit candidates against an expected USD amount.
 *
 * Three outcomes:
 *  - 'funded'      — a payer's transfers sum to within ±TOLERANCE_USD of expected.
 *  - 'overpayment' — a payer's transfers overshoot expected beyond tolerance.
 *                    The claim still funds; the excess is recoverable.
 *                    ONLY accepted when expectedPayer is set and matches the
 *                    winning payer. Unattended scans (no expectedPayer) never
 *                    accept overpayments — a larger transfer from an unrelated
 *                    wallet must not consume a smaller claim.
 *  - 'unmatched'   — no payer reached the amount.
 *
 * Candidates grouped by payer (wallet), preserving multi-send support.
 * Unmatched candidates are returned for the deposits ledger so no
 * transfer to the escrow is ever silently lost.
 *
 * @param expectedAmountUsd  The amount the claim expects.
 * @param candidates         All recent escrow-inbound transfers.
 * @param expectedPayer      Optional: the wallet we expect the payment from.
 *                           When set, overpayments from this wallet are
 *                           accepted. When unset, overpayments are rejected.
 */
export function matchPayment(
  expectedAmountUsd: number,
  candidates: DepositCandidate[],
  expectedPayer?: string,
  expectedPaymentReference?: string,
): MatchResult {
  const reference = expectedPaymentReference?.trim();
  const referenceKeys = reference
    ? new Set([reference.toLowerCase(), encodePaymentReference(reference).toLowerCase()])
    : undefined;
  const scopedCandidates = reference
    ? candidates.filter((candidate) => referenceKeys?.has(candidate.paymentReference?.trim().toLowerCase() || ''))
    : candidates;
  const expected = expectedUsdMicros(expectedAmountUsd);
  const tolerance = parseUnits(TOLERANCE_USD.toString(), 6); // ±$0.01 in micros

  // Deterministic order: oldest transfer first (block, then log index).
  const ordered = [...scopedCandidates].sort((a, b) => {
    const blockDelta = Number((a.blockNumber ?? 0n) - (b.blockNumber ?? 0n));
    if (blockDelta !== 0) return blockDelta;
    return (a.logIndex ?? 0) - (b.logIndex ?? 0);
  });

  // Group by payer so multi-send from one wallet works.
  const byPayer = new Map<string, DepositCandidate[]>();
  for (const c of ordered) {
    const payer = c.from.toLowerCase();
    const arr = byPayer.get(payer) || [];
    arr.push(c);
    byPayer.set(payer, arr);
  }

  const unmatched: DepositCandidate[] = [];

  for (const [payer, transfers] of byPayer) {
    let total = 0n;
    const tokens = new Set<string>();
    const txHashes: string[] = [];
    const payerTransfers: DepositCandidate[] = [];

    for (const transfer of transfers) {
      total += toUsdMicros(transfer.amount, transfer.decimals);
      tokens.add(transfer.token);
      payerTransfers.push(transfer);
      if (!txHashes.includes(transfer.txHash)) txHashes.push(transfer.txHash);

      // Funded: within tolerance (handles exact + near).
      const diff = total - expected;
      if (diff < 0n ? -diff <= tolerance : diff <= tolerance) {
        const otherPayers = [...byPayer.entries()]
          .filter(([p]) => p !== payer)
          .flatMap(([, t]) => t);
        return {
          outcome: 'funded',
          payer,
          txHashes,
          token: stableTokenPreference(tokens),
          tokenSummary: Array.from(tokens).sort().join('+'),
          chain: payerTransfers[0]?.chain,
          unmatchedDeposits: otherPayers,
          matchedTransfers: [...payerTransfers],
        };
      }

      // Overpayment: beyond tolerance. ONLY accept when we know the
      // expected payer (attended scan). Unattended scans must not
      // consume a larger transfer from an unrelated wallet.
      if (total > expected + tolerance) {
        if (!expectedPayer || payer !== expectedPayer.toLowerCase()) {
          // Reject — treat this payer's transfers as unmatched.
          break;
        }
        const otherPayers = [...byPayer.entries()]
          .filter(([p]) => p !== payer)
          .flatMap(([, t]) => t);
        return {
          outcome: 'overpayment',
          payer,
          txHashes,
          token: stableTokenPreference(tokens),
          tokenSummary: Array.from(tokens).sort().join('+'),
          overpayUsd: microsToUsd(total - expected),
          chain: payerTransfers[0]?.chain,
          unmatchedDeposits: otherPayers,
          matchedTransfers: [...payerTransfers],
        };
      }
    }
    // Underpayment or rejected overpayment — stays unmatched.
    unmatched.push(...payerTransfers);
  }

  return {
    outcome: 'unmatched',
    txHashes: [],
    unmatchedDeposits: unmatched,
    matchedTransfers: [],
  };
}

// ---------------------------------------------------------------------------
// EVM scanning — chunked getLogs, cursor-backed, ledger-writing
// ---------------------------------------------------------------------------

/** Re-scan at least this many recent blocks every pass (safety floor). */
const MIN_RESCAN_BLOCKS = 3000n;
/** Max blocks per getLogs request (RPC range limits). */
const LOGS_CHUNK_SIZE = 5000n;

export interface EvmScanResult {
  candidates: DepositCandidate[];
  chain: ChainId;
  scannedFrom: bigint;
  scannedTo: bigint;
}

function paymentEventKey(txHash: string, payer: string, token: string, amount: bigint): string {
  return `${txHash.toLowerCase()}:${payer.toLowerCase()}:${token.toLowerCase()}:${amount.toString()}`;
}

/**
 * Scan an EVM chain for all inbound stablecoin transfers to the escrow
 * since the cursor (with a safety floor so nothing is ever permanently
 * skipped). Returns ALL candidates found — matching happens upstream.
 * Every transfer is also written to the deposits ledger so nothing is
 * ever silently lost.
 */
export async function scanEvmChain(chainId: ChainId): Promise<EvmScanResult | null> {
  const chain = getEvmChain(chainId);
  if (!chain || !chain.escrowWallet) return null;

  let blockNumber: bigint;
  try {
    blockNumber = await chain.client.getBlockNumber();
  } catch (e: any) {
    console.error(`scanEvmChain(${chainId}) getBlockNumber error:`, e.shortMessage || e.message);
    return null;
  }

  const lastScanned = await getScanCursor(chainId);
  const safetyFloor = blockNumber > MIN_RESCAN_BLOCKS ? blockNumber - MIN_RESCAN_BLOCKS : 0n;
  // Resume from the cursor if it's behind head, but never scan less than
  // the safety floor — a payment is always within re-scan range.
  const resumeFrom = lastScanned > 0n && lastScanned < blockNumber ? lastScanned : safetyFloor;
  const fromBlock = resumeFrom < safetyFloor ? resumeFrom : safetyFloor;

  const candidates: DepositCandidate[] = [];
  const depositRows: DepositRow[] = [];
  const detectedAt = Date.now();
  const routerPayments = new Map<string, string>();

  const paymentRouter = getPaymentRouterAddress(chainId);
  if (paymentRouter) {
    for (let chunkStart = fromBlock; chunkStart <= blockNumber; chunkStart += LOGS_CHUNK_SIZE) {
      const chunkEnd = chunkStart + LOGS_CHUNK_SIZE - 1n > blockNumber ? blockNumber : chunkStart + LOGS_CHUNK_SIZE - 1n;

      let logs: any[];
      try {
        logs = await chain.client.getLogs({
          address: paymentRouter,
          event: PAYMENT_ROUTER_ABI[0],
          fromBlock: chunkStart,
          toBlock: chunkEnd,
        });
      } catch (e: any) {
        console.error(`scanEvmChain(${chainId}) getLogs payment router ${chunkStart}-${chunkEnd} error:`, e.shortMessage || e.message);
        continue;
      }

      for (const log of logs) {
        const args = log.args as any;
        const paymentReference = args.paymentReference as string | undefined;
        const payer = args.payer as string | undefined;
        const token = args.token as string | undefined;
        const amount = args.amount as bigint | undefined;
        if (!paymentReference || !payer || !token || !amount || amount <= 0n) continue;
        routerPayments.set(paymentEventKey(log.transactionHash, payer, token, amount), paymentReference.toLowerCase());
      }
    }
  }

  for (const token of chain.tokens) {
    // Chunk the getLogs range so a large window doesn't exceed RPC limits.
    for (let chunkStart = fromBlock; chunkStart <= blockNumber; chunkStart += LOGS_CHUNK_SIZE) {
      const chunkEnd = chunkStart + LOGS_CHUNK_SIZE - 1n > blockNumber ? blockNumber : chunkStart + LOGS_CHUNK_SIZE - 1n;

      let logs: any[];
      try {
        logs = await chain.client.getLogs({
          address: token.address,
          event: ERC20_TRANSFER_EVENT,
          args: { to: chain.escrowWallet },
          fromBlock: chunkStart,
          toBlock: chunkEnd,
        });
      } catch (e: any) {
        console.error(`scanEvmChain(${chainId}) getLogs ${token.symbol} ${chunkStart}-${chunkEnd} error:`, e.shortMessage || e.message);
        continue; // Skip this chunk, don't abort the whole scan.
      }

      for (const log of logs) {
        const value = (log.args as any).value as bigint;
        const from = (log.args as any).from as string | undefined;
        if (!from || value <= 0n) continue;

        candidates.push({
          txHash: log.transactionHash,
          from,
          amount: value,
          decimals: token.decimals,
          token: token.symbol,
          blockNumber: log.blockNumber,
          logIndex: log.logIndex,
          chain: chainId,
          paymentReference: routerPayments.get(paymentEventKey(log.transactionHash, from, token.address, value)),
        });

        const usdMicros = toUsdMicros(value, token.decimals);
        depositRows.push({
          chain: chainId,
          token: token.symbol,
          amountRaw: value.toString(),
          amountUsd: microsToUsd(usdMicros),
          fromAddress: from.toLowerCase(),
          txHash: log.transactionHash,
          logIndex: log.logIndex,
          detectedAt,
        });
      }
    }
  }

  // Write everything we saw to the ledger (idempotent).
  await recordDeposits(depositRows);

  // Advance the cursor.
  await setScanCursor(chainId, blockNumber);

  console.log(
    `[scanner] ${chainId}: scanned ${fromBlock}-${blockNumber} (${(blockNumber - fromBlock).toString()} blocks), ` +
    `${candidates.length} transfers, ${depositRows.length} ledgered`,
  );

  return { candidates, chain: chainId, scannedFrom: fromBlock, scannedTo: blockNumber };
}

// ---------------------------------------------------------------------------
// Orchestration: scan all chains, match against a specific expected amount
// (for the payment-watcher flow) or return raw candidates (for reconciliation)
// ---------------------------------------------------------------------------

/**
 * Scan all EVM chains and return candidates from every chain merged.
 * Used by the reconciliation cron which needs ALL deposits, not a
 * single-amount match.
 */
export async function scanAllEvmChains(): Promise<{ candidates: DepositCandidate[]; chains: ChainId[] }> {
  const results = await Promise.all([
    scanEvmChain('celo'),
    scanEvmChain('arbitrum'),
    scanEvmChain('base'),
  ]);
  const candidates: DepositCandidate[] = [];
  const chains: ChainId[] = [];
  for (const r of results) {
    if (r) {
      candidates.push(...r.candidates);
      chains.push(r.chain);
    }
  }
  return { candidates, chains };
}

/**
 * Scan all chains and match candidates against an expected amount.
 * This is the replacement for the old scanAllChains — used by the
 * payment-watcher when it has a specific PAY- claim to fund.
 *
 * Returns ALL candidates (not just a first hit) so unmatched deposits
 * can be ledgered and overpayments surfaced.
 */
export async function scanForAmount(
  expectedAmountUsd: number,
  preferredChain?: ChainId,
  expectedPayer?: string,
  expectedPaymentReference?: string,
): Promise<{ match: MatchResult; chains: ChainId[] }> {
  let candidates: DepositCandidate[] = [];
  const chains: ChainId[] = [];

  if (preferredChain) {
    const r = await scanEvmChain(preferredChain);
    if (r) { candidates = r.candidates; chains.push(r.chain); }
  }
  // If preferred chain had a hit, use it (the matched chain is authoritative).
  const match = matchPayment(expectedAmountUsd, candidates, expectedPayer, expectedPaymentReference);
  if (match.outcome !== 'unmatched') {
    return { match, chains };
  }

  // Fall back to scanning all chains and merging candidates.
  const all = await scanAllEvmChains();
  candidates = preferredChain ? [...candidates, ...all.candidates] : all.candidates;
  chains.push(...all.chains);
  const fullMatch = matchPayment(expectedAmountUsd, candidates, expectedPayer, expectedPaymentReference);
  return { match: fullMatch, chains };
}

export async function scanDepositAddressForAmount(
  expectedAmountUsd: number,
  chainId: ChainId,
  depositAddress: Address,
  tokenSymbol = 'USDC',
): Promise<{ match: MatchResult; chains: ChainId[] }> {
  const chain = getEvmChain(chainId);
  if (!chain) {
    return { match: matchPayment(expectedAmountUsd, []), chains: [] };
  }

  let blockNumber: bigint;
  try {
    blockNumber = await chain.client.getBlockNumber();
  } catch (e: any) {
    console.error(`scanDepositAddressForAmount(${chainId}) getBlockNumber error:`, e.shortMessage || e.message);
    return { match: matchPayment(expectedAmountUsd, []), chains: [] };
  }

  const lastScanned = await getScanCursor(chainId);
  const safetyFloor = blockNumber > MIN_RESCAN_BLOCKS ? blockNumber - MIN_RESCAN_BLOCKS : 0n;
  const resumeFrom = lastScanned > 0n && lastScanned < blockNumber ? lastScanned : safetyFloor;
  const fromBlock = resumeFrom < safetyFloor ? resumeFrom : safetyFloor;
  const candidates: DepositCandidate[] = [];

  for (const token of chain.tokens) {
    if (token.symbol !== tokenSymbol) continue;
    for (let chunkStart = fromBlock; chunkStart <= blockNumber; chunkStart += LOGS_CHUNK_SIZE) {
      const chunkEnd = chunkStart + LOGS_CHUNK_SIZE - 1n > blockNumber ? blockNumber : chunkStart + LOGS_CHUNK_SIZE - 1n;
      let logs: any[];
      try {
        logs = await chain.client.getLogs({
          address: token.address,
          event: ERC20_TRANSFER_EVENT,
          args: { to: depositAddress },
          fromBlock: chunkStart,
          toBlock: chunkEnd,
        });
      } catch (e: any) {
        console.error(`scanDepositAddressForAmount(${chainId}) getLogs ${token.symbol} ${chunkStart}-${chunkEnd} error:`, e.shortMessage || e.message);
        continue;
      }

      for (const log of logs) {
        const value = (log.args as any).value as bigint;
        const from = (log.args as any).from as string | undefined;
        if (!from || value <= 0n) continue;
        candidates.push({
          txHash: log.transactionHash,
          from,
          amount: value,
          decimals: token.decimals,
          token: token.symbol,
          blockNumber: log.blockNumber,
          logIndex: log.logIndex,
          chain: chainId,
        });
      }
    }
  }

  return { match: matchPayment(expectedAmountUsd, candidates), chains: [chainId] };
}

// ---------------------------------------------------------------------------
// Reconciliation cron — resolve unmatched escrow deposits
//
// For every deposit in escrow that has no linked claim:
//   1. If we can match it to a sender's PAY- claim → fund that claim and
//      notify the sender (they can then generate a claim code or refund).
//   2. If no sender can be found (cold send, no bot history) → refund to
//      the wallet that sent it.
//   3. If a refund can't be executed (missing key, no gas) → leave it
//      flagged in the ledger for the admin.
//
// Safety: only deposits older than a grace period are processed,
// so an in-flight payment isn't refunded out from under a sender.
// ---------------------------------------------------------------------------

/** Minimum age (ms) before a deposit is eligible for auto-refund. */
const REFUND_GRACE_MS = PAYMENT_REFUND_DELAY_SECONDS * 1000;

async function isContractAddress(chainId: ChainId, address: string): Promise<boolean> {
  const chain = getEvmChain(chainId);
  if (!chain) return true;
  try {
    const code = await chain.client.getCode({ address: address as `0x${string}` });
    return !!code && code !== '0x';
  } catch {
    // If we cannot classify the sender, do not auto-refund. Manual review is safer.
    return true;
  }
}

export interface ReconciliationResult {
  reviewed: number;
  linked: number;          // matched to a sender's claim
  refunded: number;        // sent back to the originating wallet
  flagged: number;         // couldn't resolve — left for admin
  treasuryTopups: number;  // recognized operator top-up, absorbed into escrow
}

export interface ReconciliationActions {
  /** Notify a sender that their deposit was found + claim funded. */
  notifySenderLinked?: (senderChatId: number, code: string, amountUsd: number, chain: string) => Promise<void>;
  /** Notify a sender that a cold deposit was refunded. */
  notifySenderRefunded?: (senderChatId: number, amountUsd: number, chain: string, txHash: string) => Promise<void>;
  /** Execute a refund from escrow back to a wallet. Returns the refund tx hash. */
  refundToWallet?: (chain: ChainId, token: string, amountRaw: string, recipient: string) => Promise<string>;
}

/**
 * Fetch a single transaction receipt from a chain by hash, parse any ERC-20
 * Transfer events directed at the escrow wallet, and persist them in the
 * deposits ledger. Safe to call multiple times — recordDeposits is idempotent.
 * Returns the rows that were found (empty if tx doesn't exist or has no
 * matching transfers on this chain).
 */
export async function ingestTxHashDeposit(chainId: ChainId, txHash: string): Promise<DepositRow[]> {
  const chain = getEvmChain(chainId);
  if (!chain || !chain.escrowWallet) return [];

  let receipt: any;
  try {
    receipt = await chain.client.getTransactionReceipt({ hash: txHash as `0x${string}` });
  } catch (e: any) {
    console.error(`ingestTxHashDeposit(${chainId}) getTransactionReceipt error:`, e.shortMessage || e.message);
    return [];
  }
  if (!receipt) return [];

  const detectedAt = Date.now();
  const rows: DepositRow[] = [];

  for (const log of receipt.logs) {
    const token = chain.tokens.find((t) => t.address.toLowerCase() === (log.address as string).toLowerCase());
    if (!token) continue;
    // ERC-20 Transfer: topics[0]=sig, topics[1]=from, topics[2]=to (both indexed)
    if (!log.topics || log.topics.length < 3) continue;
    const toAddr = `0x${(log.topics[2] as string).slice(26)}`.toLowerCase();
    if (toAddr !== chain.escrowWallet.toLowerCase()) continue;
    const fromAddr = `0x${(log.topics[1] as string).slice(26)}`;
    const value = BigInt(log.data as string);
    if (value <= 0n) continue;
    const usdMicros = toUsdMicros(value, token.decimals);
    rows.push({
      chain: chainId,
      token: token.symbol,
      amountRaw: value.toString(),
      amountUsd: microsToUsd(usdMicros),
      fromAddress: fromAddr.toLowerCase(),
      txHash: (log.transactionHash as string),
      logIndex: log.logIndex as number,
      detectedAt,
    });
  }

  await recordDeposits(rows);
  return rows;
}

export async function reconcileDeposits(
  actions: ReconciliationActions,
): Promise<ReconciliationResult> {
  const deposits = await getUnmatchedDeposits(50);
  const now = Date.now();
  const result: ReconciliationResult = {
    reviewed: 0, linked: 0, refunded: 0, flagged: 0, treasuryTopups: 0,
  };

  for (const deposit of deposits) {
    result.reviewed++;
    const age = now - deposit.detected_at;

    // Step 0: a deliberate operator top-up, not a customer payment — never
    // wait out the grace period or refund this back out.
    const treasuryTopupMarker = classifyTreasuryTopupDeposit(deposit);
    if (treasuryTopupMarker) {
      // matched_claim_code is intentionally nullable without a claims FK. A
      // reserved non-null system marker keeps this operator deposit out of
      // customer matching and refund queries, which only select NULL rows.
      await matchDeposit(deposit.tx_hash, deposit.log_index, treasuryTopupMarker);
      result.treasuryTopups++;
      continue;
    }

    // Step 1: can we find the sender who made this deposit?
    const linkedClaim = await findClaimByPayerWallet(deposit.from_address);
    if (linkedClaim) {
      // Fund the claim so the sender can proceed (generate code / refund).
      // Try pending→funded first, then expired→funded (revival).
      const details = {
        payer: deposit.from_address,
        tokenSummary: deposit.token,
        refundTransfers: JSON.stringify([{
          token: deposit.token,
          amount: deposit.amount_raw,
          decimals: 6,
          txHash: deposit.tx_hash,
        }]),
      };
      const funded = await markClaimFundedFromPending(
        linkedClaim.code, deposit.chain as ChainId, deposit.token, deposit.tx_hash, details,
      ) || await reviveExpiredToFunded(
        linkedClaim.code, deposit.chain as ChainId, deposit.token, deposit.tx_hash, details,
      );
      if (funded) {
        await matchDeposit(deposit.tx_hash, deposit.log_index, linkedClaim.code);
        result.linked++;
        if (actions.notifySenderLinked && linkedClaim.senderChatId) {
          await actions.notifySenderLinked(
            linkedClaim.senderChatId, linkedClaim.code,
            Number(deposit.amount_usd), deposit.chain,
          ).catch(() => { /* don't block reconciliation on a DM failure */ });
        }
        continue;
      }
    }

    // Step 2: grace period — don't refund a deposit that may still be
    // part of an in-flight payment.
    if (age < REFUND_GRACE_MS) {
      result.flagged++;
      continue;
    }

    // Step 3: no sender found — refund to the wallet that sent it.
    // Never auto-refund to contracts. Deterministic deposit vaults are
    // contracts and cannot be swept/refunded again after their first sweep;
    // sending funds back to one strands them.
    if (await isContractAddress(deposit.chain, deposit.from_address)) {
      result.flagged++;
      continue;
    }

    if (actions.refundToWallet) {
      try {
        const refundTxHash = await actions.refundToWallet(
          deposit.chain, deposit.token, deposit.amount_raw, deposit.from_address,
        );
        await matchDeposit(deposit.tx_hash, deposit.log_index, `REFUND:${refundTxHash}`);
        result.refunded++;
      } catch (e: any) {
        // Refund failed (no gas, missing key, etc.) — flag for admin.
        console.error(
          `[reconcile] refund failed for ${deposit.tx_hash}:`,
          e.shortMessage || e.message,
        );
        result.flagged++;
      }
    } else {
      // No refund action configured — flag for admin.
      result.flagged++;
    }
  }

  console.log(
    `[reconcile] reviewed ${result.reviewed}, linked ${result.linked}, ` +
    `refunded ${result.refunded}, flagged ${result.flagged}, ` +
    `treasuryTopups ${result.treasuryTopups}`,
  );
  return result;
}
