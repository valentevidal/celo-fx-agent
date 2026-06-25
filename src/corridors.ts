import { fetchSwitchCoverage } from './switch';

export interface Currency {
  code: string;
  country: string;
}

// Fallback only — used until the first live refreshCurrencies() call completes (or if
// Switch is unreachable at startup). Overwritten with Switch's real coverage once fetched;
// never treated as our own list of "supported" corridors.
export const CURRENCIES: Record<string, Currency> = {
  NGN: { code: 'NGN', country: 'Nigeria' },
};

const SWITCH_CHANNEL = (process.env.SWITCH_CHANNEL || 'BANK').trim().toUpperCase();

function livePayoutCurrencyAllowlist(): Set<string> {
  return new Set(
    (process.env.LIVE_PAYOUT_CURRENCIES || process.env.SETTLEY_LIVE_PAYOUT_CURRENCIES || 'NGN')
      .split(',')
      .map((currency) => currency.trim().toUpperCase())
      .filter(Boolean),
  );
}

let regionNames: Intl.DisplayNames | undefined;
function countryNameFromIso2(iso2: string): string {
  regionNames ??= new Intl.DisplayNames(['en'], { type: 'region' });
  try {
    return regionNames.of(iso2) || iso2;
  } catch {
    return iso2;
  }
}

/** Repopulate CURRENCIES from Switch's live offramp coverage. Call at startup and periodically. */
export async function refreshCurrencies(): Promise<void> {
  const coverage = await fetchSwitchCoverage().catch(() => []);
  if (coverage.length === 0) return; // Switch unreachable — keep whatever data we already have.

  const liveCurrencies = livePayoutCurrencyAllowlist();
  const next: Record<string, Currency> = {};
  for (const key of Object.keys(CURRENCIES)) delete CURRENCIES[key];
  for (const entry of coverage) {
    if (!liveCurrencies.has(entry.currency)) continue;
    if (!entry.channel.map((channel) => channel.toUpperCase()).includes(SWITCH_CHANNEL)) continue;
    next[entry.currency] = { code: entry.currency, country: countryNameFromIso2(entry.country) };
  }
  for (const [code, currency] of Object.entries(next)) CURRENCIES[code] = currency;
}

export const supportedCurrencyList = (): string =>
  Object.values(CURRENCIES)
    .map((currency) => `${currency.country} (${currency.code})`)
    .join(', ');

// Switch's per-corridor minimum payout amount (USD). Not exposed by the
// /coverage endpoint, so tracked here from Switch's docs rather than fetched
// live. NGN allows $1 minimum; ZAR's bank channel requires $100 minimum;
// every other corridor defaults to $10. Re-verify against Switch's docs if a
// payout starts getting rejected for being under these floors.
const MIN_PAYOUT_USD_OVERRIDES: Record<string, number> = {
  NGN: 1,
  ZAR: 100,
};
const DEFAULT_MIN_PAYOUT_USD = 10;

export function minPayoutUsd(currencyCode: string): number {
  return MIN_PAYOUT_USD_OVERRIDES[currencyCode.toUpperCase()] ?? DEFAULT_MIN_PAYOUT_USD;
}
