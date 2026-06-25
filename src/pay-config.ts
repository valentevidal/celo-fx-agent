// Public, non-sensitive chain config for the pay page. Pulls every address
// from env-backed helpers (chains.ts / payment-contract.ts / deposit-address.ts)
// so the frontend never has to hardcode a router, escrow, or token address —
// it just reflects whatever this deployment is actually configured to use.
import { EVM_CHAINS, type ChainId } from './chains';
import { getPaymentRouterAddress } from './payment-contract';
import { getDepositFactoryAddress } from './deposit-address';

const EXPLORER_BASE_URLS: Record<ChainId, string> = {
  celo: 'https://celoscan.io/tx/',
  arbitrum: 'https://arbiscan.io/tx/',
  base: 'https://basescan.org/tx/',
  solana: 'https://solscan.io/tx/',
};

export interface PayChainConfig {
  chainId: number;
  name: string;
  explorer: string;
  paymentRouter?: string;
  depositFactory?: string;
  tokens: { symbol: string; address: string; decimals: number }[];
}

export interface PayConfig {
  chains: Record<string, PayChainConfig>;
}

export function buildPayConfig(): PayConfig {
  const chains: Record<string, PayChainConfig> = {};
  for (const chain of EVM_CHAINS) {
    chains[chain.id] = {
      chainId: chain.chainId,
      name: chain.name,
      explorer: EXPLORER_BASE_URLS[chain.id],
      paymentRouter: getPaymentRouterAddress(chain.id),
      depositFactory: getDepositFactoryAddress(chain.id),
      tokens: chain.tokens.map((token) => ({
        symbol: token.symbol,
        address: token.address,
        decimals: token.decimals,
      })),
    };
  }
  return { chains };
}
