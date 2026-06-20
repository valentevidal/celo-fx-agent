import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateComplianceGate, type ComplianceGateConfig } from '../src/compliance/gate';
import type { VerificationRecord } from '../src/compliance/types';

function config(overrides: Partial<ComplianceGateConfig> = {}): ComplianceGateConfig {
  return { thresholdUsd: 300, enforcement: 'block', ...overrides };
}

function record(overrides: Partial<VerificationRecord> = {}): VerificationRecord {
  return {
    chatId: 1,
    tier: 'basic',
    status: 'pending',
    provider: 'manual',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

test('allows transfers below the threshold regardless of verification state', () => {
  const result = evaluateComplianceGate(299, undefined, config());
  assert.equal(result.allowed, true);
  assert.equal(result.flagged, false);
  assert.equal(result.reason, 'below_threshold');
});

test('allows at/above threshold once the sender is approved', () => {
  const result = evaluateComplianceGate(300, record({ status: 'approved' }), config());
  assert.equal(result.allowed, true);
  assert.equal(result.flagged, false);
  assert.equal(result.reason, 'verified');
});

test('blocks unverified senders at/above threshold in "block" mode', () => {
  const result = evaluateComplianceGate(300, undefined, config({ enforcement: 'block' }));
  assert.equal(result.allowed, false);
  assert.equal(result.flagged, true);
  assert.equal(result.reason, 'unverified_above_threshold');
});

test('blocks pending (not yet approved) senders in "block" mode', () => {
  const result = evaluateComplianceGate(300, record({ status: 'pending' }), config({ enforcement: 'block' }));
  assert.equal(result.allowed, false);
});

test('blocks rejected senders in "block" mode', () => {
  const result = evaluateComplianceGate(300, record({ status: 'rejected' }), config({ enforcement: 'block' }));
  assert.equal(result.allowed, false);
});

test('"warn" mode allows but flags unverified senders above threshold', () => {
  const result = evaluateComplianceGate(500, undefined, config({ enforcement: 'warn' }));
  assert.equal(result.allowed, true);
  assert.equal(result.flagged, true);
  assert.equal(result.reason, 'unverified_above_threshold');
});

test('"off" mode allows and does not flag, even above threshold', () => {
  const result = evaluateComplianceGate(500, undefined, config({ enforcement: 'off' }));
  assert.equal(result.allowed, true);
  assert.equal(result.flagged, false);
  assert.equal(result.reason, 'enforcement_off');
});
