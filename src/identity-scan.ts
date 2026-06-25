import { createWorker } from 'tesseract.js';

export interface DocumentScanResult {
  matched: boolean;
  confidence: number; // fraction of name tokens found in the extracted text
}

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const MATCH_THRESHOLD = 0.6;

/**
 * Local OCR (tesseract.js) check that the uploaded ID photo's text contains
 * the tokens of the typed full name. Free and runs in-process — good enough
 * to catch an obviously wrong/garbled document, not a liveness or
 * fraud-detection check. The image buffer is never persisted by callers.
 */
export async function scanDocumentAgainstName(imageBuffer: Buffer, fullName: string): Promise<DocumentScanResult> {
  const nameTokens = normalize(fullName).split(' ').filter((t) => t.length > 1);
  if (nameTokens.length === 0) return { matched: false, confidence: 0 };

  const worker = await createWorker('eng');
  let text = '';
  try {
    const { data } = await worker.recognize(imageBuffer);
    text = data.text;
  } finally {
    await worker.terminate();
  }

  const docText = normalize(text);
  const matchedTokens = nameTokens.filter((t) => docText.includes(t));
  const confidence = matchedTokens.length / nameTokens.length;
  return { matched: confidence >= MATCH_THRESHOLD, confidence };
}
