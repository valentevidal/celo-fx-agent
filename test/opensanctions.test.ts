import assert from 'node:assert/strict';
import test from 'node:test';
import { screenPersonWithOpenSanctions, screenWalletAddress } from '../src/opensanctions';

const originalFetch = globalThis.fetch;
const originalKey = process.env.OPENSANCTIONS_API_KEY;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) {
    delete process.env.OPENSANCTIONS_API_KEY;
  } else {
    process.env.OPENSANCTIONS_API_KEY = originalKey;
  }
  delete process.env.OPENSANCTIONS_MIN_SCORE;
});

test('OpenSanctions screening returns clear when there are no confident matches', async () => {
  process.env.OPENSANCTIONS_API_KEY = 'test-key';
  globalThis.fetch = (async () => new Response(JSON.stringify({
    responses: { sender: { results: [] } },
  }), { status: 200 })) as typeof fetch;

  const result = await screenPersonWithOpenSanctions({
    fullName: 'Jane Sender',
    dateOfBirth: '1990-05-20',
    countryOfResidence: 'GB',
  });

  assert.equal(result.kind, 'clear');
});

test('OpenSanctions screening blocks direct sanctions hits', async () => {
  process.env.OPENSANCTIONS_API_KEY = 'test-key';
  globalThis.fetch = (async () => new Response(JSON.stringify({
    responses: {
      sender: {
        results: [{
          id: 'NK-sanctioned',
          caption: 'Jane Sender',
          score: 0.94,
          datasets: ['us_ofac_sdn'],
          properties: { topics: ['sanction'] },
        }],
      },
    },
  }), { status: 200 })) as typeof fetch;

  const result = await screenPersonWithOpenSanctions({
    fullName: 'Jane Sender',
    dateOfBirth: '1990-05-20',
    countryOfResidence: 'GB',
  });

  assert.equal(result.kind, 'blocked');
  assert.equal(result.topMatch?.id, 'NK-sanctioned');
  assert.match(result.reason, /sanction/);
});

test('OpenSanctions screening sends non-blocking watchlist hits to manual review', async () => {
  process.env.OPENSANCTIONS_API_KEY = 'test-key';
  globalThis.fetch = (async () => new Response(JSON.stringify({
    responses: {
      sender: {
        results: [{
          id: 'NK-pep',
          caption: 'Jane Sender',
          score: 0.91,
          datasets: ['pep_source'],
          properties: { topics: ['role.pep'] },
        }],
      },
    },
  }), { status: 200 })) as typeof fetch;

  const result = await screenPersonWithOpenSanctions({
    fullName: 'Jane Sender',
    dateOfBirth: '1990-05-20',
    countryOfResidence: 'GB',
  });

  assert.equal(result.kind, 'review');
  assert.equal(result.topMatch?.id, 'NK-pep');
});

test('OpenSanctions screening fails closed when provider errors', async () => {
  process.env.OPENSANCTIONS_API_KEY = 'test-key';
  globalThis.fetch = (async () => new Response(JSON.stringify({ message: 'bad gateway' }), { status: 502 })) as typeof fetch;

  const result = await screenPersonWithOpenSanctions({
    fullName: 'Jane Sender',
    dateOfBirth: '1990-05-20',
    countryOfResidence: 'GB',
  });

  assert.equal(result.kind, 'error');
});

test('OpenSanctions wallet screening returns clear only on explicit no-match response', async () => {
  process.env.OPENSANCTIONS_API_KEY = 'test-key';
  globalThis.fetch = (async () => new Response(JSON.stringify({
    responses: { wallet: { results: [] } },
  }), { status: 200 })) as typeof fetch;

  const result = await screenWalletAddress('0x1234567890abcdef1234567890abcdef12345678');

  assert.equal(result.kind, 'clear');
  assert.equal(result.matched, false);
});

test('OpenSanctions wallet screening fails closed when not configured', async () => {
  delete process.env.OPENSANCTIONS_API_KEY;

  const result = await screenWalletAddress('0x1234567890abcdef1234567890abcdef12345678');

  assert.equal(result.kind, 'not_configured');
  assert.equal(result.matched, false);
});

test('OpenSanctions wallet screening sends non-blocking matches to review', async () => {
  process.env.OPENSANCTIONS_API_KEY = 'test-key';
  globalThis.fetch = (async () => new Response(JSON.stringify({
    responses: {
      wallet: {
        results: [{
          id: 'wallet-pep',
          caption: 'Wallet Holder',
          score: 0.91,
          datasets: ['pep_source'],
          properties: { topics: ['role.pep'] },
        }],
      },
    },
  }), { status: 200 })) as typeof fetch;

  const result = await screenWalletAddress('0x1234567890abcdef1234567890abcdef12345678');

  assert.equal(result.kind, 'review');
  assert.equal(result.topMatch?.id, 'wallet-pep');
});
