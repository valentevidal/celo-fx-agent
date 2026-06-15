import { type Address, parseUnits } from 'viem';
import { type ChainId, getEvmChain, ERC20_TRANSFER_EVENT, solanaChain } from './chains';
import { getLastScannedBlock, setLastScannedBlock } from './blockStore';

export interface PaymentResult {
  found: boolean;
  txHash?: string;
  amount?: bigint;
  chain?: ChainId;
  token?: string;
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
    // Fallback to 2000 blocks (~2-4 hours) if no history or state is corrupted
    const fromBlock = lastScanned > 0n && lastScanned < blockNumber 
      ? lastScanned 
      : (blockNumber > 2000n ? blockNumber - 2000n : 0n);

    for (const token of chain.tokens) {
      if (tokenSymbol && token.symbol !== tokenSymbol) continue;

      const expected = parseUnits(expectedAmountUsd.toString(), token.decimals);

      const logs = await chain.client.getLogs({
        address: token.address,
        event: ERC20_TRANSFER_EVENT,
        args: { to: chain.escrowWallet },
        fromBlock,
        toBlock: 'latest',
      });

      for (const log of logs) {
        const value = (log.args as any).value as bigint;
        if (value === expected) {
          setLastScannedBlock(chainId, blockNumber);
          return {
            found: true,
            txHash: log.transactionHash,
            amount: value,
            chain: chainId,
            token: token.symbol,
          };
        }
      }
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
