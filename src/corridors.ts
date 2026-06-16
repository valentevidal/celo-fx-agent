export interface Currency {
  code: string;
  country: string;
}

export const CURRENCIES: Record<string, Currency> = {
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

export const supportedCurrencyList = (): string =>
  Object.values(CURRENCIES)
    .map((currency) => `${currency.country} (${currency.code})`)
    .join(', ');
