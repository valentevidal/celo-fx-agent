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

function configuredPublicRails(): Map<ChainId, Set<string>> {
  const raw = process.env.PUBLIC_PAYMENT_RAILS || 'base:usdc';
  const rails = new Map<ChainId, Set<string>>();
  for (const entry of raw.split(',')) {
    const [chainIdRaw, tokenRaw] = entry.split(':').map((part) => part?.trim());
    if (!chainIdRaw || !tokenRaw) continue;
    const chainId = chainIdRaw.toLowerCase() as ChainId;
    const token = tokenRaw.toUpperCase();
    if (!EXPLORER_BASE_URLS[chainId]) continue;
    if (!rails.has(chainId)) rails.set(chainId, new Set());
    rails.get(chainId)?.add(token);
  }
  return rails;
}

export function buildPayConfig(): PayConfig {
  const chains: Record<string, PayChainConfig> = {};
  const publicRails = configuredPublicRails();
  for (const chain of EVM_CHAINS) {
    const enabledTokens = publicRails.get(chain.id);
    if (!enabledTokens) continue;
    const tokens = chain.tokens
      .filter((token) => enabledTokens.has(token.symbol.toUpperCase()))
      .map((token) => ({
        symbol: token.symbol,
        address: token.address,
        decimals: token.decimals,
      }));
    if (!tokens.length) continue;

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
