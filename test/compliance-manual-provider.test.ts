import assert from 'node:assert/strict';
import test from 'node:test';
import { manualProvider } from '../src/compliance/providers/manual';
import { getActiveProvider, registerProvider } from '../src/compliance/provider';

test('manual provider queues a named subject for review', async () => {
  const result = await manualProvider.submit({ chatId: 1, fullName: 'Ada Okafor' });
  assert.equal(result.status, 'pending');
  assert.equal(result.tier, 'basic');
  assert.equal(result.provider, 'manual');
});

test('manual provider rejects a subject with no name on file', async () => {
  const result = await manualProvider.submit({ chatId: 1 });
  assert.equal(result.status, 'rejected');
  assert.equal(result.tier, 'unverified');
});

test('getActiveProvider defaults to manual when COMPLIANCE_PROVIDER is unset', () => {
  delete process.env.COMPLIANCE_PROVIDER;
  assert.equal(getActiveProvider().name, 'manual');
});

test('getActiveProvider resolves a provider registered for a future vendor', () => {
  registerProvider('fake-vendor', { name: 'fake-vendor', submit: async () => ({ status: 'approved', tier: 'enhanced', provider: 'fake-vendor' }) });
  process.env.COMPLIANCE_PROVIDER = 'fake-vendor';
  assert.equal(getActiveProvider().name, 'fake-vendor');
  delete process.env.COMPLIANCE_PROVIDER;
});

test('getActiveProvider throws on an unknown provider key', () => {
  process.env.COMPLIANCE_PROVIDER = 'does-not-exist';
  assert.throws(() => getActiveProvider());
  delete process.env.COMPLIANCE_PROVIDER;
});
