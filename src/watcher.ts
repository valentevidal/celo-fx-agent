import { type Address, parseUnits } from 'viem';
import { type ChainId, getEvmChain, ERC20_TRANSFER_EVENT, solanaChain } from './chains';
import { getLastScannedBlock, setLastScannedBlock } from './blockStore';

export interface PaymentResult {
  found: boolean;
  txHash?: string;
  amount?: bigint;
  chain?: ChainId;
  token?: string;
  tokenSummary?: string;
  payer?: string;
  refundTransfers?: Array<{
    token: string;
    amount: string;
    decimals: number;
    txHash: string;
  }>;
}

export interface EvmTransferCandidate {
  txHash: string;
  from: string;
  token: string;
  amount: bigint;
  decimals: number;
  blockNumber?: bigint;
  logIndex?: number;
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

function stableTokenPreference(tokens: Set<string>): string {
  if (tokens.has('USDC')) return 'USDC';
  if (tokens.has('USDT')) return 'USDT';
  return Array.from(tokens).sort()[0] || 'USDC';
}

export function summarizeEvmTransfersForPayment(
  expectedAmountUsd: number,
  transfers: EvmTransferCandidate[],
): PaymentResult {
  const expected = expectedUsdMicros(expectedAmountUsd);
  const ordered = [...transfers].sort((a, b) => {
    const blockDelta = Number((a.blockNumber ?? 0n) - (b.blockNumber ?? 0n));
    if (blockDelta !== 0) return blockDelta;
    return (a.logIndex ?? 0) - (b.logIndex ?? 0);
  });

  const byPayer = new Map<string, EvmTransferCandidate[]>();
  for (const transfer of ordered) {
    const payer = transfer.from.toLowerCase();
    const existing = byPayer.get(payer) || [];
    existing.push(transfer);
    byPayer.set(payer, existing);
  }

  for (const [payer, payerTransfers] of byPayer) {
    let total = 0n;
    const tokens = new Set<string>();
    const txHashes: string[] = [];
    const refundTransfers: PaymentResult['refundTransfers'] = [];

    for (const transfer of payerTransfers) {
      total += toUsdMicros(transfer.amount, transfer.decimals);
      tokens.add(transfer.token);
      if (!txHashes.includes(transfer.txHash)) txHashes.push(transfer.txHash);
      refundTransfers.push({
        token: transfer.token,
        amount: transfer.amount.toString(),
        decimals: transfer.decimals,
        txHash: transfer.txHash,
      });

      if (total === expected) {
        return {
          found: true,
          txHash: txHashes.join(','),
          amount: total,
          token: stableTokenPreference(tokens),
          tokenSummary: Array.from(tokens).sort().join('+'),
          payer,
          refundTransfers,
        };
      }
      if (total > expected) break;
    }
  }

  return { found: false };
}

// ---------------------------------------------------------------------------
// EVM payment scanning — checks from last scanned block for ERC-20 Transfer to escrow
// ---------------------------------------------------------------------------

export async function scanEvmPayments(
  chainId: ChainId,
  expectedAmountUsd: number,
  tokenSymbol?: string,
): Promise<PaymentResult> {
  const chain = getEvmChain(chainId);
  if (!chain) return { found: false };

  try {
    const blockNumber = await chain.client.getBlockNumber();
    const lastScanned = getLastScannedBlock(chainId);
    // Keep a small overlap so RPC/indexing lag does not permanently skip a recent transfer.
    const scanOverlapBlocks = 20n;
    const fromBlock = lastScanned > scanOverlapBlocks && lastScanned < blockNumber
      ? lastScanned - scanOverlapBlocks
      : (blockNumber > 2000n ? blockNumber - 2000n : 0n);
    const transfers: EvmTransferCandidate[] = [];

    for (const token of chain.tokens) {
      if (tokenSymbol && token.symbol !== tokenSymbol) continue;

      const logs = await chain.client.getLogs({
        address: token.address,
        event: ERC20_TRANSFER_EVENT,
        args: { to: chain.escrowWallet },
        fromBlock,
        toBlock: 'latest',
      });

      for (const log of logs) {
        const value = (log.args as any).value as bigint;
        const from = (log.args as any).from as string | undefined;
        if (!from || value <= 0n) continue;
        transfers.push({
          txHash: log.transactionHash,
          from,
          amount: value,
          decimals: token.decimals,
          token: token.symbol,
          blockNumber: log.blockNumber,
          logIndex: log.logIndex,
        });
      }
    }
    const summary = summarizeEvmTransfersForPayment(expectedAmountUsd, transfers);
    if (summary.found) {
      setLastScannedBlock(chainId, blockNumber);
      return { ...summary, chain: chainId };
    }
    // Update even if no payment found, to advance the window and save RPC calls
    setLastScannedBlock(chainId, blockNumber);
  } catch (e: any) {
    console.error(`scanEvmPayments(${chainId}) error:`, e.shortMessage || e.message);
  }

  return { found: false };
}

// ---------------------------------------------------------------------------
// Solana payment scanning — uses RPC getSignaturesForAddress + parsed tx
// ---------------------------------------------------------------------------

export async function scanSolanaPayments(
  expectedAmountUsd: number,
  tokenSymbol?: string,
): Promise<PaymentResult> {
  if (!solanaChain.escrowWallet) return { found: false };

  try {
    // Fetch recent signatures for the escrow account
    const resp = await fetch(solanaChain.rpc, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getSignaturesForAddress',
        params: [solanaChain.escrowWallet, { limit: 20 }],
      }),
    });
    const { result } = await resp.json();
    if (!result?.length) return { found: false };

    // Check the most recent transaction for SPL token transfers
    for (const sig of result) {
      const txResp = await fetch(solanaChain.rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getTransaction',
          params: [sig.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }],
        }),
      });
      const txData = await txResp.json();
      const instructions = txData?.result?.transaction?.message?.instructions;
      if (!instructions) continue;

      for (const ix of instructions) {
        if (ix.parsed?.type === 'transferChecked' || ix.parsed?.type === 'transfer') {
          const info = ix.parsed.info;
          const dest = info?.destination || info?.to;
          if (dest !== solanaChain.escrowWallet) continue;

          // Verify the token mint matches an expected stablecoin
          const mint = info?.mint;
          const isExpectedMint = solanaChain.tokens.some(t => t.address === mint);
          if (!isExpectedMint) continue;

          const amount = Number(info?.tokenAmount?.uiAmount || info?.lamports || info?.amount || 0);
          const epsilon = 0.000001;
          if (Math.abs(amount - expectedAmountUsd) <= epsilon) {
            return {
              found: true,
              txHash: sig.signature,
              amount: BigInt(Math.round(amount * 1_000_000)),
              chain: 'solana',
              token: tokenSymbol || 'USDC',
            };
          }
        }
      }
    }
  } catch (e: any) {
    console.error('scanSolanaPayments error:', e.message);
  }

  return { found: false };
}

// ---------------------------------------------------------------------------
// Unified scan — checks all chains
// ---------------------------------------------------------------------------

export async function scanAllChains(
  expectedAmountUsd: number,
  preferredChain?: ChainId,
  tokenSymbol?: string,
): Promise<PaymentResult> {
  // If sender specified a chain, check that first
  if (preferredChain) {
    if (preferredChain === 'solana') {
      const r = await scanSolanaPayments(expectedAmountUsd, tokenSymbol);
      if (r.found) return r;
    } else {
      const r = await scanEvmPayments(preferredChain, expectedAmountUsd, tokenSymbol);
      if (r.found) return r;
    }
  }

  // Fall back to scanning all chains
  const evmChecks = [
    scanEvmPayments('celo', expectedAmountUsd, tokenSymbol),
    scanEvmPayments('arbitrum', expectedAmountUsd, tokenSymbol),
    scanEvmPayments('base', expectedAmountUsd, tokenSymbol),
  ];
  const evmResults = await Promise.all(evmChecks);
  const evmHit = evmResults.find((r) => r.found);
  if (evmHit) return evmHit;
  const solResult = await scanSolanaPayments(expectedAmountUsd, tokenSymbol);
  if (solResult.found) return solResult;

  return { found: false };
}
