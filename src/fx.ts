// USD → local currency conversion. Tries the live ExchangeRate-API first,
// with a static fallback table when the API is unreachable.

const FX_API_URL = process.env.FX_API_URL || 'https://open.er-api.com/v6/latest/USD';
const FX_CACHE_MS = Number(process.env.FX_CACHE_MS || 30 * 60 * 1000);

// Conservative static rates used only when the live API fails. Kept roughly
// current; never the source of truth for a quote.
export const staticFallbackRates: Record<string, number> = {
  AUD: 1.42,
  BRL: 5.08,
  CAD: 1.4,
  COP: 3500,
  CDF: 2800,
  EUR: 0.86,
  ETB: 130,
  GHS: 11.1,
  GMD: 72,
  GNF: 8650,
  KES: 129,
  LRD: 200,
  MWK: 1735,
  NAD: 18,
  NGN: 1360,
  PHP: 60.8,
  RWF: 1445,
  SLE: 23,
  SZL: 18,
  TZS: 2600,
  UGX: 3600,
  XAF: 566,
  XOF: 566,
  ZAR: 16.2,
  ZMW: 22.6,
};

let fxCache: { fetchedAt: number; rates: Record<string, number> } | undefined;

/** Live USD→code rate from ExchangeRate-API (cached for FX_CACHE_MS). */
export async function getUsdRate(code: string): Promise<{ rate: number; source: string }> {
  const now = Date.now();
  if (!fxCache || now - fxCache.fetchedAt > FX_CACHE_MS) {
    const response = await fetch(FX_API_URL);
    if (!response.ok) throw new Error(`FX API HTTP ${response.status}`);

    const payload = await response.json() as {
      result?: string;
      conversion_rates?: Record<string, number>;
      rates?: Record<string, number>;
    };
    const rates = payload.conversion_rates || payload.rates;
    if (payload.result && payload.result !== 'success') throw new Error(`FX API result ${payload.result}`);
    if (!rates || typeof rates !== 'object') throw new Error('FX API response missing rates');

    fxCache = { fetchedAt: now, rates };
  }

  const rate = fxCache.rates[code];
  if (!Number.isFinite(rate) || rate <= 0) throw new Error(`FX API missing ${code}`);
  return { rate, source: 'ExchangeRate-API (https://www.exchangerate-api.com)' };
}

/** Live rate, falling back to a static estimate if the API is down. */
export async function estimateUsdToCurrency(code: string): Promise<{ rate: number; source: string }> {
  try {
    return await getUsdRate(code);
  } catch (error) {
    console.warn('FX API quote failed, using static fallback:', error);
    const rate = staticFallbackRates[code];
    if (!Number.isFinite(rate) || rate <= 0) throw new Error(`No fallback FX rate for ${code}`);
    return { rate, source: 'fallback estimate' };
  }
}
