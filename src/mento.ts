// Mento on-chain FX quoting for Celo.
// Talks to the Mento Broker directly (no SDK) so it stays dependency-light and
// resilient. Source asset is always cUSD (the dollar MiniPay users hold); any
// destination below trades directly against cUSD on Mento (verified live).

import { createPublicClient, http, getAddress, type Address, type Hex } from 'viem';

const RPC = process.env.CELO_RPC || 'https://forno.celo.org';

// Canonical Celo mainnet (chainId 42220)
const celo = {
  id: 42220,
  name: 'celo',
  nativeCurrency: { name: 'Celo', symbol: 'CELO', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
} as const;

export const client = createPublicClient({ chain: celo, transport: http() });

// Mento Broker (mainnet) + the dollar hub we route from.
export const BROKER: Address = '0x777A8255cA72412f0d706dc03C9D1987306B4CaD';
export const CUSD: Address = getAddress('0x765DE816845861e75A25fCA122bb6898B8B1282a');
export const CUSD_DECIMALS = 18;

export const TOKENS = { cUSD: { address: CUSD, decimals: CUSD_DECIMALS, label: 'cUSD' } } as const;

export interface Currency {
  code: string; // ISO 4217 (what the LLM returns)
  token: Address; // Mento stable address
  decimals: number;
  cToken: string; // on-chain ticker
  country: string; // human label for UX
}

// Every destination here trades DIRECTLY against cUSD on Mento (live-verified).
export const CURRENCIES: Record<string, Currency> = {
  KES: { code: 'KES', token: getAddress('0x456a3D042C0DbD3db53D5489e98dFb038553B0d0'), decimals: 18, cToken: 'cKES', country: 'Kenya' },
  NGN: { code: 'NGN', token: getAddress('0xE2702bD97Ee33C88C8F6f92Da3B733608AA76F71'), decimals: 18, cToken: 'cNGN', country: 'Nigeria' },
  GHS: { code: 'GHS', token: getAddress('0xfaea5F3404bbA20D3cC2F8c4b0A888f55A3C7313'), decimals: 18, cToken: 'cGHS', country: 'Ghana' },
  ZAR: { code: 'ZAR', token: getAddress('0x4c35853A3B4e647fD266f4De678dcC8fEC410bf6'), decimals: 18, cToken: 'cZAR', country: 'South Africa' },
  XOF: { code: 'XOF', token: getAddress('0x73F93dcC49cB8A239e2032663e9475dD5EF29A08'), decimals: 18, cToken: 'eXOF', country: 'West Africa (CFA)' },
  COP: { code: 'COP', token: getAddress('0x8A567e2aE79CA692Bd748aB832081C45de4041eA'), decimals: 18, cToken: 'cCOP', country: 'Colombia' },
  BRL: { code: 'BRL', token: getAddress('0xE8537a3d056DA446677B9E9d6c5dB704EaAb4787'), decimals: 18, cToken: 'cREAL', country: 'Brazil' },
  EUR: { code: 'EUR', token: getAddress('0xD8763CBa276a3738E6DE85b4b3bF5FDed6D6cA73'), decimals: 18, cToken: 'cEUR', country: 'Eurozone' },
  AUD: { code: 'AUD', token: getAddress('0x7175504C455076F15c04A2f90a8e352281F492F9'), decimals: 18, cToken: 'cAUD', country: 'Australia' },
  CAD: { code: 'CAD', token: getAddress('0xff4Ab19391af240c311c54200a492233052b6325'), decimals: 18, cToken: 'cCAD', country: 'Canada' },
  PHP: { code: 'PHP', token: getAddress('0x105D4a9306d2e55a71d2eB95B81553AE1Dc20D7B'), decimals: 18, cToken: 'PUSO', country: 'Philippines' },
};

export const supportedCurrencyList = (): string =>
  Object.values(CURRENCIES)
    .map((c) => `${c.country} (${c.code})`)
    .join(', ');

const brokerAbi = [
  { name: 'getExchangeProviders', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address[]' }] },
  {
    name: 'getAmountOut',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ type: 'address' }, { type: 'bytes32' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }],
    outputs: [{ type: 'uint256' }],
  },
] as const;

const bpmAbi = [
  {
    name: 'getExchanges',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { type: 'tuple[]', components: [{ name: 'exchangeId', type: 'bytes32' }, { name: 'assets', type: 'address[]' }] },
    ],
  },
] as const;

export interface Exchange {
  provider: Address;
  exchangeId: Hex;
}

// Cache the discovered cUSD<->token exchange per destination token.
const exchangeCache = new Map<Address, Exchange>();

/** Find (and cache) the Mento exchange that trades cUSD <-> `tokenOut`. */
export async function getExchange(tokenOut: Address): Promise<Exchange> {
  const key = getAddress(tokenOut);
  const cached = exchangeCache.get(key);
  if (cached) return cached;

  const providers = (await client.readContract({
    address: BROKER,
    abi: brokerAbi,
    functionName: 'getExchangeProviders',
  })) as Address[];

  for (const provider of providers) {
    let exchanges: { exchangeId: Hex; assets: Address[] }[];
    try {
      exchanges = (await client.readContract({ address: provider, abi: bpmAbi, functionName: 'getExchanges' })) as {
        exchangeId: Hex;
        assets: Address[];
      }[];
    } catch {
      continue;
    }
    for (const ex of exchanges) {
      const assets = ex.assets.map((a) => getAddress(a));
      if (assets.includes(CUSD) && assets.includes(key)) {
        const found: Exchange = { provider, exchangeId: ex.exchangeId };
        exchangeCache.set(key, found);
        return found;
      }
    }
  }
  throw new Error(`No Mento cUSD exchange found for ${key}`);
}

export interface Quote {
  currency: Currency;
  amountIn: bigint; // cUSD wei
  amountOut: bigint; // destination wei
  rate: number; // destination units per USD
  exchange: Exchange;
}

/** Live quote for `amountIn` (cUSD wei) -> the given destination currency. */
export async function quote(amountIn: bigint, code: string): Promise<Quote> {
  const currency = CURRENCIES[code];
  if (!currency) throw new Error(`Unsupported currency: ${code}`);
  const exchange = await getExchange(currency.token);
  const amountOut = (await client.readContract({
    address: BROKER,
    abi: brokerAbi,
    functionName: 'getAmountOut',
    args: [exchange.provider, exchange.exchangeId, CUSD, currency.token, amountIn],
  })) as bigint;

  // Both sides are 18 decimals, so out/in is unitless "destination per USD".
  const rate = Number(amountOut) / Number(amountIn);
  return { currency, amountIn, amountOut, rate, exchange };
}

/** Minimum acceptable output after slippage, in wei. */
export function applySlippage(amountOut: bigint, slippageBps: number): bigint {
  return (amountOut * BigInt(10_000 - slippageBps)) / 10_000n;
}
