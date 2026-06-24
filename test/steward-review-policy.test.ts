import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const policy = require('../scripts/steward-review-policy.cjs');

test('classifies payment-critical files', () => {
  assert.equal(policy.touchesPaymentCritical([{ filename: 'src/deposit-sweep.ts' }]), true);
  assert.equal(policy.touchesPaymentCritical([{ filename: 'public/index.html' }]), false);
});

test('accepts confirmation only from the repository owner', () => {
  const comments = [
    { user: { login: 'someone' }, body: 'Confirmed' },
    { user: { login: 'temisangerrard' }, body: 'not yet' },
  ];
  assert.equal(policy.hasOwnerConfirmation(comments, 'temisangerrard'), false);
  assert.equal(policy.hasOwnerConfirmation([
    ...comments,
    { user: { login: 'temisangerrard' }, body: 'LGTM' },
  ], 'temisangerrard'), true);
});

test('accepts only a current-SHA Hermes verdict', () => {
  const comments = [
    { body: '<!-- hermes-review {"sha":"old","verdict":"approve"} -->' },
    { body: '<!-- hermes-review {"sha":"current","verdict":"changes_requested"} -->' },
  ];
  assert.deepEqual(policy.findHermesVerdict(comments, 'current'), {
    sha: 'current',
    verdict: 'changes_requested',
  });
  assert.equal(policy.findHermesVerdict(comments, 'missing'), undefined);
});

test('requires successful named checks', () => {
  assert.equal(policy.requiredChecksGreen([
    { name: 'review', conclusion: 'success' },
    { name: 'Verify deployability', conclusion: 'success' },
  ]), true);
  assert.equal(policy.requiredChecksGreen([
    { name: 'review', conclusion: 'success' },
    { name: 'Verify deployability', conclusion: null },
  ]), false);
  assert.equal(policy.requiredChecksGreen([
    { name: 'review', conclusion: 'success' },
  ]), false);
});
