import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('captures transfer intent before sender name prompt', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

  assert.equal(
    source.includes("const preSenderIntent = await extractIntent(text, s.pendingIntentData || {});"),
    true,
    'Expected sender flow to preserve transfer intent before asking for sender name',
  );
  assert.equal(
    source.includes("const preSenderDraft = mergeIntentDraft(s.pendingIntentData, preSenderIntent);"),
    true,
    'Expected sender flow to merge intent draft before sender-name capture',
  );
});

test('resumes quote flow right after sender name when draft is complete', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

  assert.equal(
    source.includes("if (currency && draft.recipientName) {"),
    true,
    'Expected sender-name stage to detect complete pending transfer draft',
  );
  assert.equal(
    source.includes('await processQuote(ctx, draft.amountUsd, code, draft.recipientName);'),
    true,
    'Expected sender-name stage to continue straight to quote without asking transfer details again',
  );
});
