import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildPayConfig } from '../src/pay-config';

test('pay config exposes router/factory addresses only when explicitly configured', () => {
  const previousBaseRouter = process.env.PAYMENT_ROUTER_BASE_ADDRESS;
  const previousBaseFactory = process.env.DEPOSIT_FACTORY_BASE_ADDRESS;
  const previousArbitrumRouter = process.env.PAYMENT_ROUTER_ARBITRUM_ADDRESS;
  const previousPublicRails = process.env.PUBLIC_PAYMENT_RAILS;
  delete process.env.PAYMENT_ROUTER_ARBITRUM_ADDRESS;
  process.env.PUBLIC_PAYMENT_RAILS = 'base:usdc';
  process.env.PAYMENT_ROUTER_BASE_ADDRESS = '0x1234567890123456789012345678901234567890';
  process.env.DEPOSIT_FACTORY_BASE_ADDRESS = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';

  try {
    const config = buildPayConfig();

    assert.equal(config.chains.base.paymentRouter, '0x1234567890123456789012345678901234567890');
    assert.equal(config.chains.base.depositFactory, '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd');
    assert.deepEqual(config.chains.base.tokens.map((t) => t.symbol), ['USDC']);

    assert.equal(config.chains.arbitrum, undefined);
  } finally {
    if (previousBaseRouter === undefined) delete process.env.PAYMENT_ROUTER_BASE_ADDRESS;
    else process.env.PAYMENT_ROUTER_BASE_ADDRESS = previousBaseRouter;
    if (previousBaseFactory === undefined) delete process.env.DEPOSIT_FACTORY_BASE_ADDRESS;
    else process.env.DEPOSIT_FACTORY_BASE_ADDRESS = previousBaseFactory;
    if (previousArbitrumRouter === undefined) delete process.env.PAYMENT_ROUTER_ARBITRUM_ADDRESS;
    else process.env.PAYMENT_ROUTER_ARBITRUM_ADDRESS = previousArbitrumRouter;
    if (previousPublicRails === undefined) delete process.env.PUBLIC_PAYMENT_RAILS;
    else process.env.PUBLIC_PAYMENT_RAILS = previousPublicRails;
  }
});

test('pay config hides rails unless they are explicitly live', () => {
  const previous = process.env.PAYMENT_ROUTER_CELO_ADDRESS;
  const previousRails = process.env.PUBLIC_PAYMENT_RAILS;
  delete process.env.PAYMENT_ROUTER_CELO_ADDRESS;
  const previousFactory = process.env.DEPOSIT_FACTORY_CELO_ADDRESS;
  delete process.env.DEPOSIT_FACTORY_CELO_ADDRESS;
  process.env.PUBLIC_PAYMENT_RAILS = 'base:usdc';

  try {
    const config = buildPayConfig();
    assert.equal(config.chains.celo, undefined);
    assert.equal(config.chains.arbitrum, undefined);
    assert.deepEqual(Object.keys(config.chains), ['base']);
  } finally {
    if (previous !== undefined) process.env.PAYMENT_ROUTER_CELO_ADDRESS = previous;
    if (previousFactory !== undefined) process.env.DEPOSIT_FACTORY_CELO_ADDRESS = previousFactory;
    if (previousRails === undefined) delete process.env.PUBLIC_PAYMENT_RAILS;
    else process.env.PUBLIC_PAYMENT_RAILS = previousRails;
  }
});

test('pay page visibly fails closed when rail configuration cannot load', () => {
  const html = readFileSync(new URL('../public/pay.html', import.meta.url), 'utf8');
  assert.match(html, /networkHint\.classList\.add\('danger'\)/);
  assert.match(html, /We couldn't load payment network settings/);
});
