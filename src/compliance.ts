import { createHash, createHmac } from 'crypto';
import type { ComplianceProfile } from './state';

export const KYC_THRESHOLD_USD = Number(process.env.KYC_THRESHOLD_USD || '200');
export const MINIMUM_SENDER_AGE = Number(process.env.MINIMUM_SENDER_AGE || '18');

export type ComplianceDecision =
  | { kind: 'allow' }
  | { kind: 'collect_identity' }
  | { kind: 'pending_review' }
  | { kind: 'block'; reason: string };

const DEFAULT_RESTRICTED_COUNTRIES = ['CU', 'IR', 'KP', 'SY'];

const COUNTRY_ALIASES: Record<string, string> = {
  gb: 'GB',
  uk: 'GB',
  'united kingdom': 'GB',
  greatbritain: 'GB',
  us: 'US',
  usa: 'US',
  'united states': 'US',
  nigeria: 'NG',
  iran: 'IR',
  cuba: 'CU',
  syria: 'SY',
  'north korea': 'KP',
  dprk: 'KP',
};

function restrictedCountries(): Set<string> {
  const configured = (process.env.COMPLIANCE_BLOCKED_COUNTRIES || '')
    .split(',')
    .map((country) => country.trim().toUpperCase())
    .filter(Boolean);
  return new Set(configured.length ? configured : DEFAULT_RESTRICTED_COUNTRIES);
}

export function normalizeCountryCode(input: string): string | undefined {
  const value = input.trim();
  if (!value) return undefined;
  if (/^[A-Za-z]{2}$/.test(value)) return value.toUpperCase();
  const compact = value.toLowerCase().replace(/\s+/g, ' ');
  return COUNTRY_ALIASES[compact] || COUNTRY_ALIASES[compact.replace(/[^a-z]/g, '')];
}

export function isRestrictedCountry(countryCode: string): boolean {
  return restrictedCountries().has(countryCode.trim().toUpperCase());
}

export function parseDateOfBirth(input: string): string | undefined {
  const value = input.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return undefined;
  if (parsed.toISOString().slice(0, 10) !== value) return undefined;
  if (parsed.getTime() > Date.now()) return undefined;
  return value;
}

export function ageAt(dateOfBirth: string, now = new Date()): number {
  const [year, month, day] = dateOfBirth.split('-').map(Number);
  let age = now.getUTCFullYear() - year;
  const currentMonth = now.getUTCMonth() + 1;
  const currentDay = now.getUTCDate();
  if (currentMonth < month || (currentMonth === month && currentDay < day)) age--;
  return age;
}

export function isAdult(dateOfBirth: string, now = new Date()): boolean {
  return ageAt(dateOfBirth, now) >= MINIMUM_SENDER_AGE;
}

export function idNumberFingerprint(idNumber: string): { idNumberHash: string; idNumberLast4: string } {
  const normalized = idNumber.trim().replace(/\s+/g, '').toUpperCase();
  const pepper = process.env.COMPLIANCE_ID_PEPPER || '';
  const idNumberHash = pepper
    ? createHmac('sha256', pepper).update(normalized).digest('hex')
    : createHash('sha256').update(normalized).digest('hex');
  return {
    idNumberHash,
    idNumberLast4: normalized.slice(-4),
  };
}

export function evaluateTransferCompliance(
  amountUsd: number,
  profile: ComplianceProfile | undefined,
): ComplianceDecision {
  if (profile?.status === 'blocked') {
    return { kind: 'block', reason: profile.riskReason || 'blocked' };
  }
  if (profile?.countryOfResidence && isRestrictedCountry(profile.countryOfResidence)) {
    return { kind: 'block', reason: 'restricted_jurisdiction' };
  }
  if (profile?.dateOfBirth && !isAdult(profile.dateOfBirth)) {
    return { kind: 'block', reason: 'underage' };
  }
  if (amountUsd <= KYC_THRESHOLD_USD) {
    return { kind: 'allow' };
  }
  if (!profile) {
    return { kind: 'collect_identity' };
  }
  if (profile.status === 'approved') {
    return { kind: 'allow' };
  }
  if (profile.status === 'rejected') {
    return { kind: 'block', reason: profile.riskReason || 'kyc_rejected' };
  }
  return { kind: 'pending_review' };
}
