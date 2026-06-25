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

function publicPaymentRails(): Map<ChainId, Set<string>> {
  const configured = process.env.PUBLIC_PAYMENT_RAILS || process.env.LIVE_PAYMENT_RAILS || 'base:usdc';
  const rails = new Map<ChainId, Set<string>>();
  for (const rawRail of configured.split(',')) {
    const [rawChain, rawToken] = rawRail.split(':');
    const chain = rawChain?.trim().toLowerCase() as ChainId | undefined;
    const token = rawToken?.trim().toUpperCase();
    if (!chain || !token) continue;
    if (!EVM_CHAINS.some((candidate) => candidate.id === chain)) continue;
    const tokens = rails.get(chain) ?? new Set<string>();
    tokens.add(token);
    rails.set(chain, tokens);
  }
  return rails;
}

export function buildPayConfig(): PayConfig {
  const chains: Record<string, PayChainConfig> = {};
  const rails = publicPaymentRails();
  for (const chain of EVM_CHAINS) {
    const liveTokens = rails.get(chain.id);
    if (!liveTokens) continue;
    const tokens = chain.tokens
      .filter((token) => liveTokens.has(token.symbol.toUpperCase()))
      .map((token) => ({
        symbol: token.symbol,
        address: token.address,
        decimals: token.decimals,
      }));
    if (tokens.length === 0) continue;
    chains[chain.id] = {
      chainId: chain.chainId,
      name: chain.name,
      explorer: EXPLORER_BASE_URLS[chain.id],
      paymentRouter: getPaymentRouterAddress(chain.id),
      depositFactory: getDepositFactoryAddress(chain.id),
      tokens,
    };
  }
  return { chains };
}
