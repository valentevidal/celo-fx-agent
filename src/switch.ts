import { type Claim } from './state';

const SWITCH_API_URL = process.env.SWITCH_API_URL || 'https://api.onswitch.xyz';
const SWITCH_SERVICE_KEY = process.env.SWITCH_SERVICE_KEY || '';
const SWITCH_ASSET = process.env.SWITCH_ASSET || 'base:usdc';
const SWITCH_COUNTRY = process.env.SWITCH_COUNTRY || 'NG';
const SWITCH_CURRENCY = process.env.SWITCH_CURRENCY || 'NGN';
const SWITCH_CHANNEL = process.env.SWITCH_CHANNEL || 'BANK';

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

function normalizeCoverageEntry(raw: unknown): SwitchCoverageEntry | undefined {
  const entry = raw as Record<string, unknown> | null | undefined;
  const country = typeof entry?.country === 'string' ? entry.country.trim().toUpperCase() : undefined;
  const currency = typeof entry?.currency === 'string' ? entry.currency.trim().toUpperCase() : undefined;
  if (!country || !currency) return undefined;

  const channelRaw = entry?.channel ?? entry?.channels;
  const channel = Array.isArray(channelRaw)
    ? channelRaw.map((c) => String(c).toUpperCase())
    : typeof channelRaw === 'string'
      ? [channelRaw.toUpperCase()]
      : [];

  return { country, currency, channel, onramp: Boolean(entry?.onramp) };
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
      .map(normalizeCoverageEntry)
      .filter((entry): entry is SwitchCoverageEntry => Boolean(entry));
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

/** Test-only: marks the existing cache entry as stale without discarding its data. */
export function __expireSwitchCoverageCacheForTests(): void {
  if (coverageCache) coverageCache.fetchedAt = 0;
}

async function resolveSwitchCountry(currency: string): Promise<string> {
  const upper = currency.trim().toUpperCase();
  const coverage = await fetchSwitchCoverage().catch(() => []);
  const match = coverage.find((entry) => entry.currency === upper);
  if (match) return match.country;
  // Configured default corridor still applies even if the coverage fetch itself failed.
  if (upper === SWITCH_CURRENCY.toUpperCase()) return SWITCH_COUNTRY;
  throw new Error(`Unsupported or unknown currency for Switch payout: ${upper}`);
}

const BANK_EXAMPLE: Record<string, string> = {
  NGN: 'GTBank, 0123456789',
  KES: 'Equity Bank, 1234567890',
};

/** Currency-appropriate "bank name, account number" example for the payout prompt. Cosmetic only — not a support gate. */
export function bankPayoutExample(currency: string): string {
  return BANK_EXAMPLE[currency.trim().toUpperCase()] || 'your bank name, 0123456789';
}

export interface RequirementField {
  path: string;
  regex?: string;
  hint?: string;
  example?: string;
  option?: Array<{ name: string; code?: string; value?: string }>;
}

export interface SwitchBeneficiary {
  bank_code: string;
  account_number: string;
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

export async function fetchSwitchRequirements(currency: string = SWITCH_CURRENCY): Promise<RequirementField[]> {
  const params = new URLSearchParams({
    country: await resolveSwitchCountry(currency),
    currency: currency.toUpperCase(),
    direction: 'OFFRAMP',
    channel: SWITCH_CHANNEL,
  });
  const payload = await switchFetch<{ data?: RequirementField[] }>(`/beneficiary/requirement?${params.toString()}`, {
    method: 'GET',
  });
  return payload.data || [];
}

export async function fetchSwitchInstitutions(currency: string = SWITCH_CURRENCY): Promise<SwitchInstitution[]> {
  const params = new URLSearchParams({
    country: await resolveSwitchCountry(currency),
    currency: currency.toUpperCase(),
    channel: SWITCH_CHANNEL,
  });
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
  currency: string = SWITCH_CURRENCY,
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

  // Bank-name aliases below are Nigerian bank codes — only consult them for the NGN corridor.
  if (currency.trim().toUpperCase() === 'NGN') {
    const alias = bankAliasCode(trimmed);
    if (alias) return normalizeBankCode(alias);
  }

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

async function lookupSwitchInstitutionAccount(
  beneficiary: SwitchBeneficiary,
  currency: string = SWITCH_CURRENCY,
): Promise<SwitchInstitutionLookupResponse['data']> {
  const payload = await switchFetch<SwitchInstitutionLookupResponse>('/institution/lookup', {
    method: 'POST',
    body: JSON.stringify({
      country: await resolveSwitchCountry(currency),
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
  currency: string = SWITCH_CURRENCY,
): Promise<{ name?: string; bankCode?: string } | undefined> {
  const [requirements, institutions] = await Promise.all([
    fetchSwitchRequirements(currency),
    fetchSwitchInstitutions(currency),
  ]);
  const bankCode = resolveBankCode(bank, requirements, institutions, currency);
  if (!bankCode) return undefined;
  const lookup = await lookupSwitchInstitutionAccount({
    bank_code: bankCode,
    account_number: accountNumber.replace(/\D/g, ''),
    holder_name: '',
    holder_type: 'INDIVIDUAL',
  }, currency).catch(() => undefined);
  return {
    name: lookup?.account_name ? String(lookup.account_name) : undefined,
    bankCode: lookup?.bank_code ? String(lookup.bank_code) : bankCode,
  };
}

export async function initiateSwitchBankPayout(claim: Claim, bankDetails: ParsedBankDetails): Promise<SwitchPayoutOrder> {
  // No pre-built allow-list of supported currencies — Switch's own API is the
  // source of truth. We resolve the country and call Switch live; if this
  // corridor genuinely isn't supported, Switch's response carries that error.
  const currency = claim.currency.trim().toUpperCase();
  const country = await resolveSwitchCountry(currency);

  const accountNumber = bankDetails.accountNumber.replace(/\D/g, '');
  if (accountNumber.length < 8) {
    throw new Error('Invalid bank account number format');
  }

  const [asset, requirements, institutions] = await Promise.all([
    ensureSwitchAssetSupported(),
    fetchSwitchRequirements(currency),
    fetchSwitchInstitutions(currency),
  ]);

  const bankCode = resolveBankCode(bankDetails.bank, requirements, institutions, currency);
  if (!bankCode) {
    throw new Error(`Unsupported or unknown bank: ${bankDetails.bank}`);
  }

  const beneficiary: SwitchBeneficiary = {
    bank_code: bankCode,
    account_number: accountNumber,
    holder_name: bankDetails.accountName || 'Recipient',
    holder_type: 'INDIVIDUAL',
  };

  const lookup = await lookupSwitchInstitutionAccount(beneficiary, currency).catch(() => undefined);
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
      country,
      currency,
      amount: claim.amountUsd,
      asset,
      narration: `Settley Send payout ${claim.code}`,
      channel: SWITCH_CHANNEL,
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