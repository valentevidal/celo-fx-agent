import { type ChainId } from './chains';

/**
 * Block-explorer transaction URL for a chain. Falls back to Solscan for
 * unknown/Solana chains.
 */
export function txExplorerUrl(chain: ChainId, txHash: string): string {
  if (chain === 'celo') return `https://celoscan.io/tx/${txHash}`;
  if (chain === 'arbitrum') return `https://arbiscan.io/tx/${txHash}`;
  if (chain === 'base') return `https://basescan.org/tx/${txHash}`;
  return `https://solscan.io/tx/${txHash}`;
}

/**
 * Human-friendly number formatter: 2 decimals under 1000, none above.
 * Used for currency/amount display in bot copy and emails.
 */
export const fmt = (n: number) =>
  n.toLocaleString('en-US', { maximumFractionDigits: n < 1000 ? 2 : 0 });
