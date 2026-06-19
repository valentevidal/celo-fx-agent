import assert from 'node:assert/strict';
import test from 'node:test';
import { encodePaymentReference, PAYMENT_REFUND_DELAY_SECONDS } from '../src/payment-contract';

test('encodes PAY references as deterministic bytes32 values', () => {
  const encoded = encodePaymentReference('PAY-ABC123');

  assert.match(encoded, /^0x[a-f0-9]{64}$/);
  assert.equal(encoded, encodePaymentReference(' pay-abc123 '));
});

test('contract payment refunds are delayed for 20 minutes', () => {
  assert.equal(PAYMENT_REFUND_DELAY_SECONDS, 20 * 60);
});
