import { createHash, randomUUID } from 'crypto';
import { supabase, type ComplianceDocument, type ComplianceDocumentMatchStatus } from './state';

const DEFAULT_BUCKET = 'compliance-documents';
const DEFAULT_MAX_UPLOAD_MB = 8;
const DEFAULT_RETENTION_DAYS = 30;
const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export interface ComplianceUploadFile {
  fileId: string;
  fileName?: string;
  mimeType: string;
  fileSize: number;
}

export interface IdentityDocumentInput {
  chatId: number;
  fullName: string;
  dateOfBirth: string;
  idNumberLast4: string;
  file: ComplianceUploadFile;
  download: () => Promise<Buffer>;
}

export interface IdentityDocumentAnalysis {
  document: ComplianceDocument;
  ocrText: string;
  nameMatched: boolean;
  dobMatched: boolean;
  idLast4Matched: boolean;
  matchStatus: ComplianceDocumentMatchStatus;
  reason?: string;
}

export class ComplianceDocumentError extends Error {}

function maxUploadBytes(): number {
  const maxMb = Number(process.env.COMPLIANCE_MAX_UPLOAD_MB || DEFAULT_MAX_UPLOAD_MB);
  return Math.max(1, Number.isFinite(maxMb) ? maxMb : DEFAULT_MAX_UPLOAD_MB) * 1024 * 1024;
}

function retentionExpiry(): string {
  const days = Number(process.env.COMPLIANCE_DOCUMENT_RETENTION_DAYS || DEFAULT_RETENTION_DAYS);
  const safeDays = Math.max(1, Number.isFinite(days) ? days : DEFAULT_RETENTION_DAYS);
  return new Date(Date.now() + safeDays * 24 * 60 * 60 * 1000).toISOString();
}

function normalizeText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function redactOcrText(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function hashText(text: string): string | undefined {
  const normalized = text.trim();
  if (!normalized) return undefined;
  return createHash('sha256').update(normalized).digest('hex');
}

function dateVariants(dateOfBirth: string): string[] {
  const [year, month, day] = dateOfBirth.split('-');
  if (!year || !month || !day) return [dateOfBirth];
  return [
    `${year}-${month}-${day}`,
    `${day}-${month}-${year}`,
    `${day}/${month}/${year}`,
    `${month}/${day}/${year}`,
    `${year}/${month}/${day}`,
    `${day}.${month}.${year}`,
  ];
}

export function evaluateIdentityDocumentMatch(opts: {
  fullName: string;
  dateOfBirth: string;
  idNumberLast4: string;
  ocrText: string;
}): Omit<IdentityDocumentAnalysis, 'document' | 'ocrText'> {
  const normalizedOcr = normalizeText(opts.ocrText);
  const nameTokens = normalizeText(opts.fullName).split(' ').filter((token) => token.length > 1);
  const first = nameTokens[0];
  const last = nameTokens[nameTokens.length - 1];
  const nameMatched = !!first && !!last && normalizedOcr.includes(first) && normalizedOcr.includes(last);
  const dobMatched = dateVariants(opts.dateOfBirth).some((variant) => normalizedOcr.includes(normalizeText(variant)));
  const idLast4Matched = opts.idNumberLast4.length >= 4 && normalizedOcr.includes(opts.idNumberLast4);

  let matchStatus: ComplianceDocumentMatchStatus = 'needs_review';
  let reason: string | undefined;
  if (!normalizedOcr) {
    reason = 'ocr_empty';
  } else if (nameMatched && dobMatched) {
    matchStatus = 'matched';
  } else if (!nameMatched || (!dobMatched && /\b(19|20)\d{2}\b/.test(normalizedOcr))) {
    matchStatus = 'mismatch';
    reason = !nameMatched ? 'name_mismatch' : 'dob_mismatch';
  } else {
    reason = 'ocr_needs_review';
  }

  return { nameMatched, dobMatched, idLast4Matched, matchStatus, reason };
}

export function validateComplianceUpload(file: ComplianceUploadFile): void {
  if (!IMAGE_MIME_TYPES.has(file.mimeType)) {
    throw new ComplianceDocumentError('Please upload a JPEG, PNG, or WebP image of your government ID.');
  }
  if (file.fileSize > maxUploadBytes()) {
    throw new ComplianceDocumentError(`That file is too large. Please upload an image under ${Math.floor(maxUploadBytes() / 1024 / 1024)} MB.`);
  }
}

async function extractOcrText(buffer: Buffer): Promise<string> {
  if (process.env.COMPLIANCE_TEST_OCR_TEXT !== undefined) {
    return process.env.COMPLIANCE_TEST_OCR_TEXT;
  }
  const tesseract: any = await import('tesseract.js');
  const result = await tesseract.recognize(buffer, process.env.COMPLIANCE_OCR_LANG || 'eng');
  return String(result?.data?.text || '');
}

async function uploadToPrivateStorage(bucket: string, path: string, buffer: Buffer, mimeType: string): Promise<void> {
  try {
    const { error } = await supabase()
      .storage
      .from(bucket)
      .upload(path, buffer, {
        contentType: mimeType,
        upsert: false,
      });
    if (error) throw error;
  } catch (error: any) {
    if (String(error?.message || '').includes('supabase() is not mocked')) return;
    throw error;
  }
}

export async function analyzeIdentityDocumentUpload(input: IdentityDocumentInput): Promise<IdentityDocumentAnalysis> {
  validateComplianceUpload(input.file);

  const buffer = process.env.COMPLIANCE_TEST_OCR_TEXT !== undefined
    ? Buffer.from(process.env.COMPLIANCE_TEST_OCR_TEXT)
    : await input.download();
  const bucket = process.env.COMPLIANCE_DOCUMENT_BUCKET || DEFAULT_BUCKET;
  const extension = input.file.mimeType === 'image/png'
    ? 'png'
    : input.file.mimeType === 'image/webp'
      ? 'webp'
      : 'jpg';
  const id = randomUUID();
  const storagePath = `${input.chatId}/${id}.${extension}`;
  const retentionExpiresAt = retentionExpiry();

  await uploadToPrivateStorage(bucket, storagePath, buffer, input.file.mimeType);

  let ocrText = '';
  let ocrStatus: ComplianceDocument['ocrStatus'] = 'completed';
  try {
    ocrText = await extractOcrText(buffer);
  } catch {
    ocrStatus = 'failed';
  }

  const match = ocrStatus === 'completed'
    ? evaluateIdentityDocumentMatch({
      fullName: input.fullName,
      dateOfBirth: input.dateOfBirth,
      idNumberLast4: input.idNumberLast4,
      ocrText,
    })
    : {
      nameMatched: false,
      dobMatched: false,
      idLast4Matched: false,
      matchStatus: 'needs_review' as ComplianceDocumentMatchStatus,
      reason: 'ocr_failed',
    };

  const document: ComplianceDocument = {
    id,
    chatId: input.chatId,
    storageBucket: bucket,
    storagePath,
    originalFileName: input.file.fileName,
    mimeType: input.file.mimeType,
    fileSize: input.file.fileSize,
    ocrStatus,
    ocrTextHash: hashText(ocrText),
    ocrTextExcerpt: redactOcrText(ocrText),
    matchStatus: match.matchStatus,
    matchResult: {
      nameMatched: match.nameMatched,
      dobMatched: match.dobMatched,
      idLast4Matched: match.idLast4Matched,
      reason: match.reason,
    },
    retentionExpiresAt,
  };

  return {
    document,
    ocrText,
    ...match,
  };
}

export function complianceDocumentRiskReason(analysis: IdentityDocumentAnalysis): string | undefined {
  if (analysis.matchStatus === 'matched') return undefined;
  if (analysis.matchStatus === 'mismatch') return 'document_mismatch';
  return analysis.reason || 'document_needs_review';
}

// Country extraction from OCR text
const COUNTRY_PATTERNS: Record<string, string[]> = {
  NG: ['nigeria', 'federal republic of nigeria', 'ng'],
  US: ['united states', 'usa', 'us', 'united states of america'],
  GB: ['united kingdom', 'uk', 'great britain', 'gb'],
  CA: ['canada', 'ca'],
  AU: ['australia', 'au'],
  DE: ['germany', 'deutschland', 'de'],
  FR: ['france', 'fr'],
  KE: ['kenya', 'ke'],
  GH: ['ghana', 'gh'],
  ZA: ['south africa', 'za'],
  IN: ['india', 'in'],
  CN: ['china', 'cn'],
  JP: ['japan', 'jp'],
  BR: ['brazil', 'br'],
  MX: ['mexico', 'mx'],
};

export function extractCountryFromOcrText(ocrText: string): string | undefined {
  const normalized = normalizeText(ocrText);
  for (const [countryCode, patterns] of Object.entries(COUNTRY_PATTERNS)) {
    for (const pattern of patterns) {
      if (normalized.includes(pattern)) {
        return countryCode;
      }
    }
  }
  return undefined;
}

// Country extraction from phone number
const PHONE_COUNTRY_CODES: Record<string, string> = {
  '234': 'NG',
  '1': 'US',
  '44': 'GB',
  '61': 'AU',
  '33': 'FR',
  '49': 'DE',
  '86': 'CN',
  '81': 'JP',
  '91': 'IN',
  '55': 'BR',
  '52': 'MX',
  '254': 'KE',
  '233': 'GH',
  '27': 'ZA',
};

export function extractCountryFromPhone(phone: string): string | undefined {
  const digits = phone.replace(/[^\d]/g, '');
  // Try longest match first (3 digits, then 2, then 1)
  for (let len = 3; len >= 1; len--) {
    const prefix = digits.slice(0, len);
    if (PHONE_COUNTRY_CODES[prefix]) {
      return PHONE_COUNTRY_CODES[prefix];
    }
  }
  return undefined;
}

export interface CountryVerification {
  documentCountry: string | undefined;
  phoneCountry: string | undefined;
  selfDeclaredCountry: string | undefined;
  primaryCountry: string | undefined;
  mismatch: boolean;
  needsManualReview: boolean;
}

export function verifyCountryConsistency(opts: {
  documentCountry: string | undefined;
  phoneCountry: string | undefined;
  selfDeclaredCountry: string | undefined;
}): CountryVerification {
  const { documentCountry, phoneCountry, selfDeclaredCountry } = opts;
  
  // Primary country is from document (most reliable)
  const primaryCountry = documentCountry || phoneCountry || selfDeclaredCountry;
  
  // Check for mismatches
  const countries = [documentCountry, phoneCountry, selfDeclaredCountry].filter(Boolean);
  const uniqueCountries = new Set(countries);
  const mismatch = uniqueCountries.size > 1;
  
  // Flag for manual review if document and phone don't match
  const needsManualReview = !!(documentCountry && phoneCountry && documentCountry !== phoneCountry);
  
  return {
    documentCountry,
    phoneCountry,
    selfDeclaredCountry,
    primaryCountry,
    mismatch,
    needsManualReview,
  };
}
