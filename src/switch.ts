import { type Claim } from './state';

const SWITCH_API_URL = process.env.SWITCH_API_URL || 'https://api.onswitch.xyz';
const SWITCH_SERVICE_KEY = process.env.SWITCH_SERVICE_KEY || '';
const SWITCH_ASSET = process.env.SWITCH_ASSET || 'base:usdc';

export interface RequirementField {
  path: string;
  regex?: string;
  hint?: string;
  example?: string;
  option?: Array<{ name: string; code: string }>;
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
      note?: string;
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
  raw: SwitchOfframpResponse;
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

export async function fetchSwitchRequirements(): Promise<RequirementField[]> {
  const params = new URLSearchParams({
    country: 'NG',
    currency: 'NGN',
    direction: 'OFFRAMP',
    channel: 'BANK',
  });
  const payload = await switchFetch<{ data?: RequirementField[] }>(`/requirement?${params.toString()}`, {
    method: 'GET',
  });
  return payload.data || [];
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

export function resolveBankCode(bank: string, requirements: RequirementField[]): string | undefined {
  const alias = bankAliasCode(bank);
  if (alias) return alias;

  const normalized = normalizeBankName(bank);
  const bankField = requirements.find((field) => field.path === 'bank_code');
  const option = bankField?.option?.find((candidate) => {
    const candidateName = normalizeBankName(candidate.name);
    return candidateName === normalized || candidateName.includes(normalized) || normalized.includes(candidateName);
  });
  return option?.code;
}

export async function initiateSwitchBankPayout(claim: Claim, bankDetails: ParsedBankDetails): Promise<SwitchPayoutOrder> {
  if (claim.currency !== 'NGN') {
    throw new Error('Switch bank payouts are currently configured for NGN only');
  }

  const requirements = await fetchSwitchRequirements();
  const bankCode = resolveBankCode(bankDetails.bank, requirements);
  if (!bankCode) {
    throw new Error(`Unsupported or unknown Nigerian bank: ${bankDetails.bank}`);
  }

  const beneficiary: SwitchBeneficiary = {
    bank_code: bankCode,
    account_number: bankDetails.accountNumber,
    holder_name: bankDetails.accountName,
    holder_type: 'INDIVIDUAL',
  };

  const raw = await switchFetch<SwitchOfframpResponse>('/offramp/initiate', {
    method: 'POST',
    body: JSON.stringify({
      country: 'NG',
      currency: 'NGN',
      amount: claim.amountUsd,
      asset: SWITCH_ASSET,
      narration: `Settley Send payout ${claim.code}`,
      channel: 'BANK',
      beneficiary,
    }),
  });

  const data = raw.data || {};
  const deposit = data.deposit || {};
  return {
    provider: 'switch',
    status: data.status || (raw.success ? 'initiated' : 'pending'),
    reference: data.reference || data.id,
    depositAddress: deposit.address,
    depositAmount: deposit.amount === undefined ? undefined : String(deposit.amount),
    depositAsset: deposit.asset,
    raw,
  };
}
