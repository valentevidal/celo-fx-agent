import { createPublicClient, http, isAddress, type Address, type PublicClient } from 'viem';

export type ChainId = 'celo' | 'arbitrum' | 'base' | 'solana';

export interface TokenConfig {
  address: Address;
  decimals: number;
  symbol: string;
}

export interface EvmChainConfig {
  id: ChainId;
  name: string;
  chainId: number;
  rpc: string;
  escrowWallet?: Address;
  tokens: TokenConfig[];
  client: PublicClient;
}

export interface SolanaChainConfig {
  id: ChainId;
  name: string;
  rpc: string;
  escrowWallet: string;
  tokens: TokenConfig[];
}

export type ChainConfig = EvmChainConfig | SolanaChainConfig;

function isSolana(c: ChainConfig): c is SolanaChainConfig {
  return c.id === 'solana';
}

// ---------------------------------------------------------------------------
// EVM chains
// ---------------------------------------------------------------------------

const CELO_RPC = process.env.CELO_RPC || 'https://forno.celo.org';
const ARBITRUM_RPC = process.env.ARBITRUM_RPC || 'https://arb1.arbitrum.io/rpc';
const BASE_RPC = process.env.BASE_RPC || 'https://mainnet.base.org';

// EVM escrow wallet controlled by ESCROW_PRIVATE_KEY / EVM_PRIVATE_KEY.
export function getConfiguredEvmEscrowWallet(value = process.env.EVM_ESCROW_WALLET): Address | undefined {
  const normalized = (value || '').trim();
  return isAddress(normalized) ? normalized.toLowerCase() as Address : undefined;
}

const EVM_ESCROW = getConfiguredEvmEscrowWallet();

// Wallets the operator deliberately tops escrow up from (e.g. to cover a
// shortfall before a payout). Reconciliation must never treat these as
// orphaned customer payments and refund them back out.
export function isTreasuryTopupWallet(
  address: string,
  value = process.env.TREASURY_TOPUP_WALLETS,
): boolean {
  const allowlist = (value || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return allowlist.includes(address.toLowerCase());
}

function makeEvmChain(
  id: ChainId,
  name: string,
  chainId: number,
  rpc: string,
  tokens: TokenConfig[],
): EvmChainConfig {
  const client = createPublicClient({
    chain: { id: chainId, name, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } },
    transport: http(),
  });
  return { id, name, chainId, rpc, escrowWallet: EVM_ESCROW, tokens, client };
}

export const celoChain = makeEvmChain('celo', 'Celo', 42220, CELO_RPC, [
  { address: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e' as Address, decimals: 6, symbol: 'USDT' },
  { address: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C' as Address, decimals: 6, symbol: 'USDC' },
]);

export const arbitrumChain = makeEvmChain('arbitrum', 'Arbitrum', 42161, ARBITRUM_RPC, [
  { address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9' as Address, decimals: 6, symbol: 'USDT' },
  { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' as Address, decimals: 6, symbol: 'USDC' },
]);

export const baseChain = makeEvmChain('base', 'Base', 8453, BASE_RPC, [
  { address: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2' as Address, decimals: 6, symbol: 'USDT' },
  { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as Address, decimals: 6, symbol: 'USDC' },
]);

// ---------------------------------------------------------------------------
// Solana
// ---------------------------------------------------------------------------

const SOLANA_RPC = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
const SOLANA_ESCROW = process.env.SOLANA_ESCROW_WALLET || '';

export const solanaChain: SolanaChainConfig = {
  id: 'solana',
  name: 'Solana',
  rpc: SOLANA_RPC,
  escrowWallet: SOLANA_ESCROW,
  tokens: [
    { address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' as Address, decimals: 6, symbol: 'USDT' },
    { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' as Address, decimals: 6, symbol: 'USDC' },
  ],
};

// ---------------------------------------------------------------------------
// Aggregate helpers
// ---------------------------------------------------------------------------

export const ALL_CHAINS: ChainConfig[] = [celoChain, arbitrumChain, baseChain, solanaChain];

export const EVM_CHAINS: EvmChainConfig[] = [celoChain, arbitrumChain, baseChain];

export function getChain(id: ChainId): ChainConfig | undefined {
  return ALL_CHAINS.find((c) => c.id === id);
}

export function getEvmChain(id: ChainId): EvmChainConfig | undefined {
  return EVM_CHAINS.find((c) => c.id === id);
}

export function requireEvmEscrowWallet(id: ChainId): Address {
  const chain = getEvmChain(id);
  if (!chain) throw new Error(`Unsupported EVM chain: ${id}`);
  if (!chain.escrowWallet) throw new Error(`EVM_ESCROW_WALLET is not configured for ${id}`);
  return chain.escrowWallet;
}

/** ERC-20 Transfer event ABI for log scanning. */
export const ERC20_TRANSFER_EVENT = {
  anonymous: false,
  inputs: [
    { indexed: true, name: 'from', type: 'address' },
    { indexed: true, name: 'to', type: 'address' },
    { indexed: false, name: 'value', type: 'uint256' },
  ],
  name: 'Transfer',
  type: 'event',
} as const;

/** Build a label string like "Celo" / "Arbitrum" / "Base" / "Solana". */
export function chainLabel(id: ChainId): string {
  return getChain(id)?.name ?? id;
}
