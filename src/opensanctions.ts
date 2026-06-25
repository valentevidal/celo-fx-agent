export interface OpenSanctionsPersonInput {
  fullName: string;
  dateOfBirth: string;
  countryOfResidence: string;
}

export interface OpenSanctionsMatchSummary {
  id: string;
  caption: string;
  score: number;
  topics: string[];
  datasets: string[];
}

export type OpenSanctionsDecision =
  | { kind: 'not_configured'; reason: string }
  | { kind: 'clear'; reason: string; matches: OpenSanctionsMatchSummary[] }
  | { kind: 'review'; reason: string; matches: OpenSanctionsMatchSummary[]; topMatch?: OpenSanctionsMatchSummary }
  | { kind: 'blocked'; reason: string; matches: OpenSanctionsMatchSummary[]; topMatch?: OpenSanctionsMatchSummary }
  | { kind: 'error'; reason: string };

const DEFAULT_API_URL = 'https://api.opensanctions.org';
const DEFAULT_DATASET = 'default';
const DEFAULT_MIN_SCORE = 0.7;

const BLOCKING_TOPICS = [
  'sanction',
  'crime',
  'wanted',
  'terror',
  'terrorism',
];

function apiKey(): string {
  return (process.env.OPENSANCTIONS_API_KEY || '').trim();
}

function minScore(): number {
  const configured = Number(process.env.OPENSANCTIONS_MIN_SCORE || DEFAULT_MIN_SCORE);
  return Number.isFinite(configured) ? configured : DEFAULT_MIN_SCORE;
}

function matchSummary(raw: any): OpenSanctionsMatchSummary {
  return {
    id: String(raw?.id || ''),
    caption: String(raw?.caption || ''),
    score: Number(raw?.score || 0),
    topics: Array.isArray(raw?.properties?.topics)
      ? raw.properties.topics.map((topic: unknown) => String(topic))
      : [],
    datasets: Array.isArray(raw?.datasets)
      ? raw.datasets.map((dataset: unknown) => String(dataset))
      : [],
  };
}

function isBlockingTopic(topic: string): boolean {
  const normalized = topic.toLowerCase();
  return BLOCKING_TOPICS.some((blocking) => normalized === blocking || normalized.startsWith(`${blocking}.`));
}

export async function screenPersonWithOpenSanctions(
  input: OpenSanctionsPersonInput,
): Promise<OpenSanctionsDecision> {
  const key = apiKey();
  if (!key) {
    return { kind: 'not_configured', reason: 'OPENSANCTIONS_API_KEY is not configured' };
  }

  const baseUrl = (process.env.OPENSANCTIONS_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');
  const dataset = process.env.OPENSANCTIONS_DATASET || DEFAULT_DATASET;
  const query = {
    schema: 'Person',
    properties: {
      name: [input.fullName],
      birthDate: [input.dateOfBirth],
      country: [input.countryOfResidence],
    },
  };

  try {
    const response = await fetch(`${baseUrl}/match/${encodeURIComponent(dataset)}`, {
      method: 'POST',
      headers: {
        authorization: `ApiKey ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        queries: { sender: query },
        limit: Number(process.env.OPENSANCTIONS_LIMIT || '5'),
      }),
    });

    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        kind: 'error',
        reason: typeof body?.message === 'string' ? body.message : `OpenSanctions HTTP ${response.status}`,
      };
    }

    const rawResults = body?.responses?.sender?.results;
    const matches = Array.isArray(rawResults)
      ? rawResults.map(matchSummary).filter((match) => match.score >= minScore())
      : [];

    if (matches.length === 0) {
      return { kind: 'clear', reason: 'no_confident_matches', matches: [] };
    }

    const topMatch = matches[0];
    const blockingMatch = matches.find((match) => match.topics.some(isBlockingTopic));
    if (blockingMatch) {
      return {
        kind: 'blocked',
        reason: `blocking_topic:${blockingMatch.topics.find(isBlockingTopic) || 'unknown'}`,
        matches,
        topMatch: blockingMatch,
      };
    }

    return {
      kind: 'review',
      reason: 'possible_watchlist_match',
      matches,
      topMatch,
    };
  } catch (error) {
    return {
      kind: 'error',
      reason: error instanceof Error ? error.message : 'OpenSanctions screening failed',
    };
  }
}
