import { type Claim } from './state';

const SWITCH_API_URL = process.env.SWITCH_API_URL || 'https://api.onswitch.xyz';
const SWITCH_SERVICE_KEY = process.env.SWITCH_SERVICE_KEY || '';
const SWITCH_ASSET = process.env.SWITCH_ASSET || 'base:usdc';

export interface RequirementField {
  path: string;
  regex?: string;
  hint?: string;
  example?: string;
  option?: Array<{ name: string; code?: string; value?: string }>;
}

export interface SwitchBeneficiary {
  bank_code?: string;
  account_number?: string;
  phone_number?: string;
  holder_name: string;
  holder_type: 'INDIVIDUAL' | 'BUSINESS';
}

export interface SwitchOfframpResponse {
  success?: boolean;
  message?: string;
  data?: {
    id?: string;
    reference?: string;
    status?: string;
    deposit?: {
      address?: string;
      amount?: number | string;
      asset?: string;
      note?: string | string[];
      expires_at?: string;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ParsedBankDetails {
  bank: string;
  accountNumber: string;
  accountName: string;
}

export interface ParsedMobileMoneyDetails {
  phoneNumber: string;
}

export interface SwitchPayoutOrder {
  provider: 'switch';
  status: string;
  reference?: string;
  depositAddress?: string;
  depositAmount?: string;
  depositAsset?: string;
  /** Reliable chain ID parsed from SWITCH_ASSET config (e.g. 'base') */
  depositChain: string;
  /** Reliable token symbol parsed from SWITCH_ASSET config (e.g. 'USDC') */
  depositToken: string;
  raw: SwitchOfframpResponse;
}

export interface SwitchInstitution {
  code: string;
  name: string;
  country: string;
}

const BANK_PAYOUT_EXAMPLES: Record<string, string> = {
  NGN: 'GTBank, 0123456789',
  KES: 'Equity Bank, 1234567890',
  TZS: 'CRDB Bank, 1234567890',
  ZAR: 'Standard Bank, 1234567890',
};

export function bankPayoutExample(currency: string): string {
  return BANK_PAYOUT_EXAMPLES[currency.trim().toUpperCase()] || 'Bank name, account number';
}

export interface SwitchCoverageEntry {
  /** ISO 3166-1 alpha-2 country code, e.g. "NG" */
  country: string;
  currency: string;
  /** Payout channels Switch actually supports for this corridor, e.g. ["BANK"], ["MOBILEMONEY"] */
  channel: string[];
  onramp: boolean;
}

let coverageCache: { entries: SwitchCoverageEntry[]; fetchedAt: number } | undefined;
const COVERAGE_CACHE_TTL_MS = 60 * 60 * 1000; // coverage changes rarely — avoid hitting Switch on every payout.

function normalizeCoverageEntries(raw: unknown): SwitchCoverageEntry[] {
  const entry = raw as Record<string, unknown> | null | undefined;
  const country = typeof entry?.country === 'string' ? entry.country.trim().toUpperCase() : undefined;
  const currencyRaw = entry?.currency;
  const currencies = Array.isArray(currencyRaw)
    ? currencyRaw.map((value) => String(value).trim().toUpperCase()).filter(Boolean)
    : typeof currencyRaw === 'string'
      ? [currencyRaw.trim().toUpperCase()].filter(Boolean)
      : [];
  if (!country || currencies.length === 0) return [];

  const channelRaw = entry?.channel ?? entry?.channels;
  const channel = Array.isArray(channelRaw)
    ? channelRaw.map((c) => String(c).toUpperCase())
    : typeof channelRaw === 'string'
      ? [channelRaw.toUpperCase()]
      : [];

  return currencies.map((currency) => ({ country, currency, channel, onramp: Boolean(entry?.onramp) }));
}

/**
 * Live payout coverage from Switch — which countries/currencies/channels it actually
 * supports. This is the source of truth (never a list we maintain ourselves); cached
 * in-memory since coverage changes rarely and shouldn't be re-fetched on every payout.
 */
export async function fetchSwitchCoverage(direction: 'offramp' | 'onramp' = 'offramp'): Promise<SwitchCoverageEntry[]> {
  const now = Date.now();
  if (coverageCache && now - coverageCache.fetchedAt < COVERAGE_CACHE_TTL_MS) {
    return coverageCache.entries;
  }
  try {
    const payload = await switchFetch<{ data?: unknown[] }>(`/coverage?direction=${direction}`, { method: 'GET' });
    const entries = (payload.data || [])
      .flatMap(normalizeCoverageEntries);
    coverageCache = { entries, fetchedAt: now };
    return entries;
  } catch (error) {
    if (coverageCache) return coverageCache.entries; // serve stale data rather than fail a payout over a transient Switch outage
    throw error;
  }
}

/** Test-only: clears the in-memory coverage cache so tests can simulate fresh fetches. */
export function __resetSwitchCoverageCacheForTests(): void {
  coverageCache = undefined;
}

/** Test-only: seeds the coverage cache with known entries so tests don't hit the network. */
export function __seedSwitchCoverageCacheForTests(entries: SwitchCoverageEntry[]): void {
  coverageCache = { entries, fetchedAt: Date.now() };
}

/** Test-only: marks the existing cache entry as stale without discarding its data. */
export function __expireSwitchCoverageCacheForTests(): void {
  if (coverageCache) coverageCache.fetchedAt = 0;
}

async function findCoverageEntry(currency: string): Promise<SwitchCoverageEntry | undefined> {
  const coverage = await fetchSwitchCoverage('offramp');
  return coverage.find((entry) => entry.currency === currency.toUpperCase());
}

/** Whether Switch currently supports a given payout channel for this currency. */
export async function supportsPayoutChannel(currency: string, channel: string): Promise<boolean> {
  const entry = await findCoverageEntry(currency);
  return Boolean(entry?.channel.includes(channel.toUpperCase()));
}

/** Resolves the live country + validates the channel for a currency, or throws with a clear reason. */
async function resolveOfframpCorridor(currency: string, channel: string): Promise<SwitchCoverageEntry> {
  const entry = await findCoverageEntry(currency);
  if (!entry) {
    throw new Error(`Switch does not support payouts in ${currency}`);
  }
  if (!entry.channel.includes(channel.toUpperCase())) {
    throw new Error(`Switch does not support ${channel} payouts for ${currency} (supports: ${entry.channel.join(', ') || 'none'})`);
  }
  return entry;
}

interface SwitchInstitutionLookupResponse {
  data?: {
    bank_code?: string;
    account_number?: string;
    account_name?: string;
    [key: string]: unknown;
  };
}

interface SwitchAsset {
  id: string;
  offramp_supported?: boolean;
}

function requireServiceKey(): string {
  if (!SWITCH_SERVICE_KEY) {
    throw new Error('SWITCH_SERVICE_KEY is not configured');
  }
  return SWITCH_SERVICE_KEY;
}

async function switchFetch<T>(path: string, init: RequestInit): Promise<T> {
  const response = await fetch(`${SWITCH_API_URL}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-service-key': requireServiceKey(),
      ...(init.headers || {}),
    },
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof body?.message === 'string' ? body.message : `Switch API HTTP ${response.status}`;
    throw new Error(message);
  }
  return body as T;
}

export async function fetchSwitchRequirements(country: string, currency: string, channel: string): Promise<RequirementField[]> {
  const params = new URLSearchParams({ country, currency, direction: 'OFFRAMP', channel });
  const payload = await switchFetch<{ data?: RequirementField[] }>(`/beneficiary/requirement?${params.toString()}`, {
    method: 'GET',
  });
  return payload.data || [];
}

export async function fetchSwitchInstitutions(country: string, currency: string, channel: string): Promise<SwitchInstitution[]> {
  const params = new URLSearchParams({ country, currency, channel });
  const payload = await switchFetch<{ data?: SwitchInstitution[] }>(`/institution?${params.toString()}`, {
    method: 'GET',
  });
  return payload.data || [];
}

export async function ensureSwitchAssetSupported(asset = SWITCH_ASSET): Promise<string> {
  const payload = await switchFetch<{ data?: SwitchAsset[] }>('/asset', { method: 'GET' });
  const assets = payload.data || [];
  const selected = assets.find((item) => item.id?.toLowerCase() === asset.toLowerCase());

  if (!selected) {
    throw new Error(`SWITCH_ASSET "${asset}" is not available on this Switch account`);
  }
  if (!selected.offramp_supported) {
    throw new Error(`SWITCH_ASSET "${asset}" does not support offramp payouts`);
  }
  return selected.id;
}

export interface SwitchCoverageEntry {
  currency: string;
  channel: string[];
  country?: string;
}

export async function fetchSwitchCoverage(direction: 'offramp' | 'onramp' = 'offramp'): Promise<SwitchCoverageEntry[]> {
  const payload = await switchFetch<{ data?: SwitchCoverageEntry[] | Record<string, SwitchCoverageEntry> }>(
    `/coverage?direction=${direction}`,
    { method: 'GET' }
  );
  const data = payload.data;
  if (!data) return [];

  // Handle both array and object response shapes
  if (Array.isArray(data)) {
    return data;
  }
  return Object.values(data);
}

function normalizeBankName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function bankAliasCode(bank: string): string | undefined {
  const normalized = normalizeBankName(bank);
  const aliases: Record<string, string> = {
    access: '000014',
    accessbank: '000014',
    ecobank: '000010',
    fcmb: '000003',
    fidelity: '000007',
    fidelitybank: '000007',
    firstbank: '000016',
    gtbank: '000013',
    guarantytrust: '000013',
    guarantytrustbank: '000013',
    gtb: '000013',
    kuda: '090267',
    moniepoint: '090405',
    opay: '100004',
    palmpay: '100033',
    polaris: '000008',
    sterling: '000001',
    uba: '000004',
    unionbank: '000018',
    wemabank: '000017',
    zenith: '000015',
    zenithbank: '000015',
  };
  return aliases[normalized];
}

function normalizeBankCode(code: string): string {
  return code.trim().replace(/\s+/g, '');
}

export function resolveBankCode(
  bank: string,
  requirements: RequirementField[],
  institutions: SwitchInstitution[] = [],
): string | undefined {
  const trimmed = bank.trim();
  if (/^\d{3,}$/.test(trimmed)) {
    return normalizeBankCode(trimmed);
  }

  const normalized = normalizeBankName(trimmed);
  const institution = institutions.find((candidate) => {
    const candidateName = normalizeBankName(candidate.name);
    return candidateName === normalized || candidateName.includes(normalized) || normalized.includes(candidateName);
  });
  if (institution?.code) {
    return normalizeBankCode(institution.code);
  }

  const alias = bankAliasCode(trimmed);
  if (alias) return normalizeBankCode(alias);

  const bankField = requirements.find((field) => field.path === 'bank_code' || field.path.endsWith('.bank_code'));
  const option = bankField?.option?.find((candidate) => {
    const candidateName = normalizeBankName(candidate.name);
    return candidateName === normalized || candidateName.includes(normalized) || normalized.includes(candidateName);
  });
  const optionCode = option?.code || option?.value;
  if (optionCode) {
    return normalizeBankCode(optionCode);
  }
  return undefined;
}

async function lookupSwitchInstitutionAccount(country: string, beneficiary: SwitchBeneficiary): Promise<SwitchInstitutionLookupResponse['data']> {
  const payload = await switchFetch<SwitchInstitutionLookupResponse>('/institution/lookup', {
    method: 'POST',
    body: JSON.stringify({
      country,
      beneficiary: {
        account_number: beneficiary.account_number,
        bank_code: beneficiary.bank_code,
      },
    }),
  });
  return payload.data;
}

export async function lookupBankAccount(
  bank: string,
  accountNumber: string,
  currency: string,
): Promise<{ name?: string; bankCode?: string } | undefined> {
  const entry = await resolveOfframpCorridor(currency, 'BANK');
  const [requirements, institutions] = await Promise.all([
    fetchSwitchRequirements(entry.country, entry.currency, 'BANK'),
    fetchSwitchInstitutions(entry.country, entry.currency, 'BANK'),
  ]);
  const bankCode = resolveBankCode(bank, requirements, institutions);
  if (!bankCode) return undefined;
  const lookup = await lookupSwitchInstitutionAccount(entry.country, {
    bank_code: bankCode,
    account_number: accountNumber.replace(/\D/g, ''),
    holder_name: '',
    holder_type: 'INDIVIDUAL',
  }).catch(() => undefined);
  return {
    name: lookup?.account_name ? String(lookup.account_name) : undefined,
    bankCode: lookup?.bank_code ? String(lookup.bank_code) : bankCode,
  };
}

export async function initiateSwitchBankPayout(claim: Claim, bankDetails: ParsedBankDetails): Promise<SwitchPayoutOrder> {
  const entry = await resolveOfframpCorridor(claim.currency, 'BANK');

  const accountNumber = bankDetails.accountNumber.replace(/\D/g, '');
  if (accountNumber.length < 8) {
    throw new Error('Invalid bank account number format');
  }

  const [asset, requirements, institutions] = await Promise.all([
    ensureSwitchAssetSupported(),
    fetchSwitchRequirements(entry.country, entry.currency, 'BANK'),
    fetchSwitchInstitutions(entry.country, entry.currency, 'BANK'),
  ]);

  const bankCode = resolveBankCode(bankDetails.bank, requirements, institutions);
  if (!bankCode) {
    throw new Error(`Unsupported or unknown bank: ${bankDetails.bank}`);
  }

  const beneficiary: SwitchBeneficiary = {
    bank_code: bankCode,
    account_number: accountNumber,
    holder_name: bankDetails.accountName || 'Recipient',
    holder_type: 'INDIVIDUAL',
  };

  const lookup = await lookupSwitchInstitutionAccount(entry.country, beneficiary).catch(() => undefined);
  if (lookup?.bank_code) {
    beneficiary.bank_code = String(lookup.bank_code);
  }
  if (lookup?.account_number && String(lookup.account_number) !== accountNumber) {
    throw new Error('Account lookup mismatch: account number verification failed');
  }
  if (lookup?.account_name) {
    beneficiary.holder_name = String(lookup.account_name);
  }

  const raw = await switchFetch<SwitchOfframpResponse>('/offramp/initiate', {
    method: 'POST',
    body: JSON.stringify({
      country: entry.country,
      currency: entry.currency,
      amount: claim.amountUsd,
      asset,
      narration: `Settley Send payout ${claim.code}`,
      channel: 'BANK',
      beneficiary,
    }),
  });

  const data = raw.data || {};
  const deposit = data.deposit || {};

  // Parse chain and token from our own config — don't trust Switch's asset string format
  const [configChain, configTokenRaw] = SWITCH_ASSET.toLowerCase().split(':');
  const configToken = (configTokenRaw || configChain).toUpperCase();

  // Switch may return amount as display (1.0) or raw units (1000000).
  // Normalise to display: if the number is suspiciously large (> 100k), treat as raw 6-decimal units.
  let depositAmountDisplay: string | undefined;
  if (deposit.amount !== undefined) {
    const raw_amt = parseFloat(String(deposit.amount));
    if (!isNaN(raw_amt) && raw_amt > 0) {
      depositAmountDisplay = raw_amt > 100_000
        ? String(raw_amt / 1_000_000)
        : String(raw_amt);
    }
  }

  return {
    provider: 'switch',
    status: data.status || (raw.success ? 'initiated' : 'pending'),
    reference: data.reference || data.id,
    depositAddress: typeof deposit.address === 'string' ? deposit.address : undefined,
    depositAmount: depositAmountDisplay,
    depositAsset: typeof deposit.asset === 'string' ? deposit.asset : SWITCH_ASSET,
    depositChain: configChain,
    depositToken: configToken,
    raw,
  };
}

export async function initiateSwitchMobileMoneyPayout(claim: Claim, details: ParsedMobileMoneyDetails): Promise<SwitchPayoutOrder> {
  const entry = await resolveOfframpCorridor(claim.currency, 'MOBILEMONEY');
  const asset = await ensureSwitchAssetSupported();

  const beneficiary: SwitchBeneficiary = {
    phone_number: details.phoneNumber,
    holder_name: 'Recipient',
    holder_type: 'INDIVIDUAL',
  };

  const raw = await switchFetch<SwitchOfframpResponse>('/offramp/initiate', {
    method: 'POST',
    body: JSON.stringify({
      country: entry.country,
      currency: entry.currency,
      amount: claim.amountUsd,
      asset,
      narration: `Settley Send payout ${claim.code}`,
      channel: 'MOBILEMONEY',
      beneficiary,
    }),
  });

  const data = raw.data || {};
  const deposit = data.deposit || {};
  const [configChain, configTokenRaw] = SWITCH_ASSET.toLowerCase().split(':');
  const configToken = (configTokenRaw || configChain).toUpperCase();

  let depositAmountDisplay: string | undefined;
  if (deposit.amount !== undefined) {
    const raw_amt = parseFloat(String(deposit.amount));
    if (!isNaN(raw_amt) && raw_amt > 0) {
      depositAmountDisplay = raw_amt > 100_000 ? String(raw_amt / 1_000_000) : String(raw_amt);
    }
  }

  return {
    provider: 'switch',
    status: data.status || (raw.success ? 'initiated' : 'pending'),
    reference: data.reference || data.id,
    depositAddress: typeof deposit.address === 'string' ? deposit.address : undefined,
    depositAmount: depositAmountDisplay,
    depositAsset: typeof deposit.asset === 'string' ? deposit.asset : SWITCH_ASSET,
    depositChain: configChain,
    depositToken: configToken,
    raw,
  };
}
