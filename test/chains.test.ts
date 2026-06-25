import assert from 'node:assert/strict';
import test from 'node:test';
import { getConfiguredEvmEscrowWallet, requireEvmEscrowWallet, isTreasuryTopupWallet } from '../src/chains';

test('EVM escrow wallet has no hard-coded fallback', () => {
  assert.equal(getConfiguredEvmEscrowWallet(''), undefined);
  assert.equal(getConfiguredEvmEscrowWallet(undefined), undefined);
});

test('EVM escrow wallet accepts only a valid configured address', () => {
  assert.equal(getConfiguredEvmEscrowWallet('not-an-address'), undefined);
  assert.equal(
    getConfiguredEvmEscrowWallet('0x39E0248AfCE7021396CA604f18f3B47Affa25c06'),
    '0x39e0248afce7021396ca604f18f3b47affa25c06',
  );
});

test('transaction paths fail closed when the EVM escrow wallet is missing', () => {
  assert.throws(() => requireEvmEscrowWallet('base'), /EVM_ESCROW_WALLET is not configured/);
});

test('treasury top-up wallets are opt-in via env, never hardcoded, case-insensitive', () => {
  const allowlist = '0xAbCd000000000000000000000000000000000001,0x0000000000000000000000000000000000000002';
  assert.equal(
    isTreasuryTopupWallet('0xabcd000000000000000000000000000000000001', allowlist),
    true,
  );
  assert.equal(
    isTreasuryTopupWallet('0x0000000000000000000000000000000000000002', allowlist),
    true,
  );
  assert.equal(
    isTreasuryTopupWallet('0x0000000000000000000000000000000000000099', allowlist),
    false,
  );
});

test('treasury top-up allowlist defaults to empty — nothing is trusted unless configured', () => {
  assert.equal(isTreasuryTopupWallet('0x0000000000000000000000000000000000000001', ''), false);
  assert.equal(isTreasuryTopupWallet('0x0000000000000000000000000000000000000001', undefined), false);
});
