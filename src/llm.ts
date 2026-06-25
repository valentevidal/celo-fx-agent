import { CURRENCIES } from './corridors';

// ---------------------------------------------------------------------------
// LLM-based intent extraction for the sender conversation flow
// ---------------------------------------------------------------------------

const LLM_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.z.ai/api/coding/paas/v4';
const LLM_API_KEY = process.env.OPENAI_API_KEY || '';
const LLM_MODEL = process.env.OPENAI_MODEL || 'glm-5.1';

export interface Intent {
  amount: number | null;
  toCurrency: string | null;
  recipientName: string | null;
  needsHelp: boolean;
  language: string;
  greeting: string;
}

export interface SendIntentDraft {
  amountUsd?: number;
  toCurrency?: string;
  recipientName?: string;
}

/**
 * Normalize free-text input meant as a name: trim and collapse whitespace.
 *
 * This is deliberately NOT name "validation" — there is no reliable way to
 * validate a name (people have short names, single letters, apostrophes,
 * hyphens, accents). The structured input form (To / Amount / Recipient
 * buttons) is where structure is enforced; free-text entry should accept what
 * the user typed. We only reject empty/whitespace-only input and absurdly long
 * strings (a paragraph pasted by accident).
 */
export function cleanName(text: string): string | undefined {
  const name = text.trim().replace(/\s+/g, ' ');
  if (!name || name.length > 80) return undefined;
  return name;
}

export function normalizeRecipientName(value?: string | null): string | undefined {
  if (!value) return undefined;
  return cleanName(value);
}

export function mergeIntentDraft(current: SendIntentDraft | undefined, intent: Intent): SendIntentDraft {
  const amountUsd = intent.amount ?? current?.amountUsd;
  const toCurrency = (intent.toCurrency || current?.toCurrency || '').toUpperCase() || undefined;
  const recipientName = normalizeRecipientName(intent.recipientName) || normalizeRecipientName(current?.recipientName);
  return { amountUsd, toCurrency, recipientName };
}

export function composeMissingDetailsPrompt(draft: SendIntentDraft): string {
  const missing: string[] = [];
  if (!draft.amountUsd) missing.push('amount in USD');
  if (!draft.toCurrency) missing.push('country');
  if (!draft.recipientName) missing.push('recipient name');
  if (!missing.length) return '';
  if (missing.length === 1) return `I still need the ${missing[0]}.`;
  return `I still need ${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}.`;
}

export function senderNameReply(context: Record<string, unknown> = {}): string {
  if (context.previousInputCouldNotBeUsed) {
    return "I didn't catch that — what name should your recipient see for this transfer?";
  }
  return "One last thing — what name should the receiver see from you? Your first name or a nickname is fine.";
}

export function transferDetailsReply(context: Record<string, unknown> = {}): string {
  const missing = (context.missing as string[] | undefined) || [];
  const reason = context.reason as string | undefined;

  if (reason === 'sender_started_over' || reason === 'sender_changing_transfer_details') {
    return "No problem — who are you sending to, how much (in USD), and what country are they in?";
  }
  if (missing.includes('recipientName') && !missing.includes('amountUsd')) {
    const amount = context.amountUsd as number | undefined;
    const country = context.country as string | undefined;
    if (amount && country) return `Got it! Who is receiving the $${amount} in ${country}?`;
    return "Who is this transfer going to? Just their name or nickname is fine.";
  }
  if (missing.includes('amountUsd')) {
    return "How much would you like to send (in USD)?";
  }
  if (context.senderName) {
    return `Got it, ${context.senderName}! Who are you sending to, how much (in USD), and what country are they in?`;
  }
  return "Who are you sending to, how much (in USD), and what country are they in?\n\nExample: _Send $50 to Amara in Nigeria_";
}

// ---------------------------------------------------------------------------
// Regex-based fallback parser — used whenever the LLM call is unavailable
// (missing/rate-limited key, network error). Handles the common phrasings:
// "$50 to Amara in Nigeria", "1 dollar Nigeria", "Toju", "1 usd".
// ---------------------------------------------------------------------------

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Demonyms/city names beyond the plain country/currency name — not Switch support data,
// just local-language convenience for the regex parser.
const STATIC_ALIASES: Record<string, string> = {
  naira: 'NGN', nigerian: 'NGN', lagos: 'NGN', abuja: 'NGN',
  cedi: 'GHS', cedis: 'GHS', ghanaian: 'GHS', accra: 'GHS',
  shilling: 'KES', shillings: 'KES', kenyan: 'KES', nairobi: 'KES',
  rand: 'ZAR', rands: 'ZAR', 'south african': 'ZAR', johannesburg: 'ZAR', 'cape town': 'ZAR',
  peso: 'COP', pesos: 'COP', colombian: 'COP', bogota: 'COP', 'bogotá': 'COP',
  real: 'BRL', reais: 'BRL', brazilian: 'BRL', 'sao paulo': 'BRL', 'são paulo': 'BRL', rio: 'BRL',
  euro: 'EUR', euros: 'EUR',
  australian: 'AUD', sydney: 'AUD', melbourne: 'AUD',
  canadian: 'CAD', toronto: 'CAD', vancouver: 'CAD',
  filipino: 'PHP', philippine: 'PHP', manila: 'PHP',
};

// Rebuilt on every call (cheap, dozens of entries) rather than once at import — CURRENCIES
// is refreshed live from Switch's coverage API after import, so a snapshot would go stale.
function buildAliasEntries(): Array<[string, string]> {
  const aliases: Record<string, string> = { ...STATIC_ALIASES };
  for (const currency of Object.values(CURRENCIES)) {
    aliases[currency.country.toLowerCase()] = currency.code;
    aliases[currency.code.toLowerCase()] = currency.code;
  }
  // Longest alias first so "south african" matches before "south africa" gets cut mid-phrase.
  return Object.entries(aliases).sort((a, b) => b[0].length - a[0].length);
}

const FILLER_WORDS = /\b(to|for|in|send|sending|money|please|the|dollar|dollars|usd|bucks)\b/gi;

export function ruleBasedExtract(userMessage: string, context: SendIntentDraft = {}): Intent {
  const text = userMessage.trim();

  const dollarMatch = text.match(/\$\s?(\d+(?:\.\d{1,2})?)/);
  const wordMatch = text.match(/(\d+(?:\.\d{1,2})?)\s*(?:usd|dollars?|bucks)\b/i);
  const bareMatch = text.match(/\b(\d+(?:\.\d{1,2})?)\b/);
  const amountMatch = dollarMatch || wordMatch || bareMatch;
  const amount = amountMatch ? parseFloat(amountMatch[1]) : null;

  let toCurrency: string | null = null;
  let matchedAlias = '';
  for (const [alias, code] of buildAliasEntries()) {
    if (new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'i').test(text)) {
      toCurrency = code;
      matchedAlias = alias;
      break;
    }
  }

  let remainder = text;
  if (amountMatch) remainder = remainder.replace(amountMatch[0], ' ');
  if (matchedAlias) remainder = remainder.replace(new RegExp(`\\b${escapeRegExp(matchedAlias)}\\b`, 'i'), ' ');
  remainder = remainder.replace(/\$/g, ' ').replace(FILLER_WORDS, ' ').replace(/\s+/g, ' ').trim();

  const recipientName = remainder && !/^\d+(\.\d+)?$/.test(remainder) ? cleanName(remainder) || null : null;

  const merged = mergeIntentDraft(context, {
    amount, toCurrency, recipientName, needsHelp: true, language: 'en', greeting: '',
  });
  const needsHelp = !merged.amountUsd || !merged.toCurrency || !merged.recipientName;

  return {
    amount,
    toCurrency,
    recipientName,
    needsHelp,
    language: 'en',
    greeting: needsHelp ? composeMissingDetailsPrompt(merged) : '',
  };
}

export async function extractIntent(userMessage: string, context: SendIntentDraft = {}): Promise<Intent> {
  try {
    const contextJson = JSON.stringify({
      amountUsd: context.amountUsd ?? null,
      toCurrency: context.toCurrency ?? null,
      recipientName: context.recipientName ?? null,
    });
    const response = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${LLM_API_KEY}`,
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          {
            role: 'system',
            content: `You are the live SettleySend bot persona: warm, calm, concise, and human.
Your users may not be tech-savvy, so avoid jargon and robotic phrasing.
Keep the conversation natural and short while collecting transfer details.

Current known transfer context (may be partial): ${contextJson}
If a value is missing in the latest user message but present in context, carry it forward in your extraction.

1. Detect the user's language (e.g., "en", "es", "fr", "sw", "zh", "pt", "ar").
2. Extract the amount in USD, target currency/country, and the recipient/person label if present.
3. CRITICAL: If the amount, country, OR recipient is missing, set needsHelp: true and provide a warm, 1-2 sentence greeting asking only for the missing info. Do not guess.
4. If all three are present, set needsHelp: false.
5. Do not ask the sender for relationship, purpose, source of funds, or a rigid comma-separated format. If extra checks are needed, they happen when the receiver claims.
6. Do not constrain the sender to a sample phrase. Interpret direct commands, sentence fragments, corrections, follow-up answers, names, nicknames, family labels, city names, country names, currency names, and ISO currency codes.

Return ONLY a valid JSON object with this exact schema:
{
  "amount": number | null,
  "toCurrency": string | null,
  "recipientName": string | null,
  "needsHelp": boolean,
  "language": string,
  "greeting": string
}`,
          },
          { role: 'user', content: userMessage },
        ],
        response_format: { type: 'json_object' },
      }),
    });
    if (!response.ok) {
      throw new Error(`LLM request failed with status ${response.status}`);
    }
    const data = await response.json();
    const raw = data.choices?.[0]?.message?.content || '{}';
    const match = raw.match(/\{[\s\S]*\}/);
    const llmResult = JSON.parse(match ? match[0] : raw);
    
    // If LLM missed the recipient name, try rule-based extraction as fallback
    if (!llmResult.recipientName) {
      const ruleResult = ruleBasedExtract(userMessage, context);
      if (ruleResult.recipientName) {
        llmResult.recipientName = ruleResult.recipientName;
      }
    }
    
    return llmResult;
  } catch (error) {
    console.error('LLM intent error, falling back to rule-based extraction:', error);
    return ruleBasedExtract(userMessage, context);
  }
}
