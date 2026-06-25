import { fetchSwitchCoverage } from './switch';

export interface Currency {
  code: string;
  country: string;
}

// Fallback only — used until the first live refreshCurrencies() call completes (or if
// Switch is unreachable at startup). Overwritten with Switch's real coverage once fetched;
// never treated as our own list of "supported" corridors.
export const CURRENCIES: Record<string, Currency> = {
  KES: { code: 'KES', country: 'Kenya' },
  NGN: { code: 'NGN', country: 'Nigeria' },
};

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

  for (const key of Object.keys(CURRENCIES)) delete CURRENCIES[key];
  for (const entry of coverage) {
    if (entry.channel.length === 0) continue;
    CURRENCIES[entry.currency] = { code: entry.currency, country: countryNameFromIso2(entry.country) };
  }
}

export const supportedCurrencyList = (): string =>
  Object.values(CURRENCIES)
    .map((currency) => `${currency.country} (${currency.code})`)
    .join(', ');
