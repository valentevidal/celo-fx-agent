import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress } from 'viem';
import { depositSalt } from '../src/deposit-address';
import { buildDepositSweepRequest, sweepDepositAddress } from '../src/deposit-sweep';

test('builds factory sweep request for the payment reference and token', () => {
  const factory = getAddress('0x1234567890123456789012345678901234567890');
  const request = buildDepositSweepRequest({
    chainId: 'base',
    factoryAddress: factory,
    paymentReference: 'pay-abc',
    tokenSymbol: 'USDC',
  });

  assert.equal(request.address, factory);
  assert.equal(request.functionName, 'sweep');
  assert.deepEqual(request.args, [
    depositSalt('pay-abc'),
    getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
  ]);
});

test('skips sweep when the operator key is not configured', async () => {
  const result = await sweepDepositAddress({
    chainId: 'base',
    factoryAddress: getAddress('0x1234567890123456789012345678901234567890'),
    paymentReference: 'PAY-ABC',
    tokenSymbol: 'USDC',
    privateKey: '',
  });

  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'missing_operator_key');
});

test('writes sweep transaction through injected clients', async () => {
  const writes: unknown[] = [];
  const result = await sweepDepositAddress({
    chainId: 'base',
    factoryAddress: getAddress('0x1234567890123456789012345678901234567890'),
    paymentReference: 'PAY-ABC',
    tokenSymbol: 'USDC',
    privateKey: '',
    clients: {
      walletClient: {
        writeContract: async (request: unknown) => {
          writes.push(request);
          return '0xsweeptx';
        },
      },
      publicClient: {
        waitForTransactionReceipt: async ({ hash }: { hash: string }) => ({ hash, status: 'success' }),
      },
    },
  });

  assert.equal(result.status, 'swept');
  assert.equal(result.txHash, '0xsweeptx');
  assert.equal(writes.length, 1);
});
