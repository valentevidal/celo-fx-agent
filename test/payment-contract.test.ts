import assert from 'node:assert/strict';
import test from 'node:test';
import {
  encodePaymentReference,
  getPaymentRouterAddress,
  PAYMENT_REFUND_DELAY_SECONDS,
} from '../src/payment-contract';

test('encodes PAY references as deterministic bytes32 values', () => {
  const encoded = encodePaymentReference('PAY-ABC123');

  assert.match(encoded, /^0x[a-f0-9]{64}$/);
  assert.equal(encoded, encodePaymentReference(' pay-abc123 '));
});

test('contract payment refunds are delayed for 20 minutes', () => {
  assert.equal(PAYMENT_REFUND_DELAY_SECONDS, 20 * 60);
});

test('payment routers require an explicit chain-specific address', () => {
  const previousBase = process.env.PAYMENT_ROUTER_BASE_ADDRESS;
  const previousGeneric = process.env.PAYMENT_ROUTER_ADDRESS;
  delete process.env.PAYMENT_ROUTER_BASE_ADDRESS;
  process.env.PAYMENT_ROUTER_ADDRESS = '0x1234567890123456789012345678901234567890';

  try {
    assert.equal(getPaymentRouterAddress('base'), undefined);
  } finally {
    if (previousBase === undefined) delete process.env.PAYMENT_ROUTER_BASE_ADDRESS;
    else process.env.PAYMENT_ROUTER_BASE_ADDRESS = previousBase;
    if (previousGeneric === undefined) delete process.env.PAYMENT_ROUTER_ADDRESS;
    else process.env.PAYMENT_ROUTER_ADDRESS = previousGeneric;
  }
});
