export interface Currency {
  code: string;
  country: string;
}

export const CURRENCY_CATALOG: Record<string, Currency> = {
  KES: { code: 'KES', country: 'Kenya' },
  NGN: { code: 'NGN', country: 'Nigeria' },
  GHS: { code: 'GHS', country: 'Ghana' },
  ZAR: { code: 'ZAR', country: 'South Africa' },
  XOF: { code: 'XOF', country: 'West Africa (CFA)' },
  COP: { code: 'COP', country: 'Colombia' },
  BRL: { code: 'BRL', country: 'Brazil' },
  EUR: { code: 'EUR', country: 'Eurozone' },
  AUD: { code: 'AUD', country: 'Australia' },
  CAD: { code: 'CAD', country: 'Canada' },
  PHP: { code: 'PHP', country: 'Philippines' },
};

function configuredLiveCurrencyCodes(input = process.env.LIVE_PAYOUT_CURRENCIES || 'NGN'): string[] {
  return input
    .split(',')
    .map((code) => code.trim().toUpperCase())
    .filter((code) => !!CURRENCY_CATALOG[code]);
}

export function buildLiveCurrencies(input?: string): Record<string, Currency> {
  const codes = configuredLiveCurrencyCodes(input);
  const live: Record<string, Currency> = {};
  for (const code of codes.length ? codes : ['NGN']) {
    live[code] = CURRENCY_CATALOG[code];
  }
  return live;
}

export const CURRENCIES: Record<string, Currency> = buildLiveCurrencies();

export const supportedCurrencyList = (): string =>
  Object.values(CURRENCIES)
    .map((currency) => `${currency.country} (${currency.code})`)
    .join(', ');
