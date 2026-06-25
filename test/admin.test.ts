import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test, { mock } from 'node:test';
import { buildAdminDashboard, buildAdminReconciliation } from '../src/admin';
import { type Claim } from '../src/state';

function claim(overrides: Partial<Claim>): Claim {
  return {
    id: overrides.id || 'CLAIM-1',
    code: overrides.code || 'CLAIM-1',
    senderChatId: overrides.senderChatId || 1,
    senderName: overrides.senderName,
    amountUsd: overrides.amountUsd ?? 50,
    sourceChain: overrides.sourceChain || 'celo',
    sourceToken: overrides.sourceToken || 'USDT',
    sourceTxHash: overrides.sourceTxHash || '0xtx',
    currency: overrides.currency || 'NGN',
    country: overrides.country || 'Nigeria',
    expectedLocalAmount: overrides.expectedLocalAmount,
    rate: overrides.rate,
    status: overrides.status || 'funded',
    paymentLink: overrides.paymentLink || 'https://example.com/pay',
    createdAt: overrides.createdAt || Date.now(),
    expiresAt: overrides.expiresAt || Date.now() + 60_000,
    payoutMethod: overrides.payoutMethod,
    payoutDetails: overrides.payoutDetails,
  };
}

test('buildAdminDashboard aggregates sender and receiver profiles', () => {
  const now = Date.UTC(2026, 5, 15, 12, 0, 0);
  const oneHour = 60 * 60 * 1000;
  const oneDay = 24 * oneHour;

  const dashboard = buildAdminDashboard([
    claim({
      id: 'A',
      code: 'A',
      senderChatId: 1001,
      senderName: 'Temisan',
      amountUsd: 200,
      status: 'settled',
      createdAt: now - oneHour,
      payoutMethod: 'bank',
      payoutDetails: { accountName: 'Ada Okafor', accountNumber: '0123456789' },
    }),
    claim({
      id: 'B',
      code: 'B',
      senderChatId: 1001,
      senderName: 'Temisan',
      amountUsd: 50,
      status: 'pending',
      createdAt: now - (2 * oneHour),
    }),
    claim({
      id: 'C',
      code: 'C',
      senderChatId: 1002,
      senderName: 'Wale',
      amountUsd: 80,
      status: 'paying',
      country: 'Kenya',
      createdAt: now - oneDay,
      payoutMethod: 'wallet',
      payoutDetails: { address: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e' },
    }),
    claim({
      id: 'D',
      code: 'D',
      senderChatId: 1003,
      senderName: 'Amaka',
      amountUsd: 120,
      status: 'settled',
      country: 'Kenya',
      createdAt: now - (10 * oneDay),
      payoutMethod: 'wallet',
      payoutDetails: { address: '0x742D35cC6634c0532925a3B844Bc454E4438F44E' },
    }),
  ], now);

  assert.equal(dashboard.totalClaims, 4);
  assert.equal(dashboard.unpaidOrders, 1); // claim B: pending, never paid
  assert.equal(dashboard.stats.totalSenders, 3);
  assert.equal(dashboard.stats.totalReceivers, 2);
  assert.equal(dashboard.stats.totalUsers, 5);
  assert.equal(dashboard.stats.activeUsers7d, 4);
  assert.equal(dashboard.stats.newUsersToday, 2);

  const senderTemisan = dashboard.users.find((user) => user.id === 'sender:1001');
  assert.ok(senderTemisan);
  // Claim B was never paid for — it must not inflate transfers/volume.
  assert.equal(senderTemisan?.totalTransfers, 1);
  assert.equal(senderTemisan?.totalVolumeUsd, 200);
  assert.equal(senderTemisan?.unpaidOrders, 1);
  assert.equal(senderTemisan?.settledTransfers, 1);
  assert.equal(senderTemisan?.statusCounts.pending, 1);

  const walletReceiver = dashboard.users.find((user) => user.id.startsWith('receiver:wallet:'));
  assert.ok(walletReceiver);
  assert.equal(walletReceiver?.totalTransfers, 2);
  assert.equal(walletReceiver?.totalVolumeUsd, 200);
  assert.equal(walletReceiver?.countries.includes('Kenya'), true);
});

test('unpaid orders (pending or expired) never inflate transfer/volume metrics', () => {
  const dashboard = buildAdminDashboard([
    claim({ id: 'E1', code: 'E1', senderChatId: 2001, amountUsd: 1000, status: 'pending' }),
    claim({ id: 'E2', code: 'E2', senderChatId: 2001, amountUsd: 1000, status: 'expired' }),
    claim({ id: 'E3', code: 'E3', senderChatId: 2001, amountUsd: 25, status: 'funded' }),
  ]);

  assert.equal(dashboard.unpaidOrders, 2);
  const sender = dashboard.users.find((user) => user.id === 'sender:2001');
  assert.equal(sender?.totalTransfers, 1);
  assert.equal(sender?.totalVolumeUsd, 25);
  assert.equal(sender?.unpaidOrders, 2);
});

test('buildAdminReconciliation separates claim-backed escrow from unmatched balance', () => {
  const reconciliation = buildAdminReconciliation([
    claim({
      id: 'STL-A',
      code: 'STL-A',
      amountUsd: 1,
      status: 'delivering',
      payoutDetails: { generatedFromPaymentCode: 'PAY-A' },
    }),
    claim({
      id: 'PAY-A',
      code: 'PAY-A',
      amountUsd: 1,
      status: 'claimed',
      payoutDetails: { generatedClaimCode: 'STL-A' },
    }),
    claim({
      id: 'PAY-B',
      code: 'PAY-B',
      amountUsd: 1,
      status: 'claimed',
      payoutDetails: { generatedClaimCode: 'STL-MISSING' },
    }),
  ], [
    {
      chainId: 'celo',
      chainName: 'Celo',
      token: 'USDC',
      balanceUsd: 1,
      balanceUnits: '1000000',
      status: 'ok',
    },
    {
      chainId: 'celo',
      chainName: 'Celo',
      token: 'USDT',
      balanceUsd: 1,
      balanceUnits: '1000000',
      status: 'ok',
    },
  ]);

  assert.equal(reconciliation.generatedClaimCodes, 1);
  assert.equal(reconciliation.openReceiverClaimsUsd, 1);
  assert.equal(reconciliation.escrowBalanceUsd, 2);
  assert.equal(reconciliation.unmatchedEscrowUsd, 1);
  assert.deepEqual(reconciliation.receiverClaimCodes, ['STL-A']);
  assert.deepEqual(reconciliation.missingGeneratedClaimCodes, ['STL-MISSING']);
});

test('admin route can approve a pending compliance profile', async () => {
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD = 'secret';
  process.env.TELEGRAM_BOT_TOKEN ||= 'test-telegram-token';

  const statusUpdates: any[] = [];
  mock.module('../src/state', {
    namedExports: {
      getAllClaims: async () => [],
      updateClaimStatus: async () => undefined,
      getClaim: async () => undefined,
      getUnmatchedDeposits: async () => [],
      updateComplianceStatus: async (chatId: number, status: string, updates: any) => {
        statusUpdates.push({ chatId, status, updates });
        return true;
      },
    },
  });
  mock.module('../src/recovery', {
    namedExports: {
      RefundValidationError: class RefundValidationError extends Error {},
      refundClaimToPayer: async () => ({ recipient: '', txHashes: [] }),
      refundDepositToSender: async () => ({}),
      findUnmatchedDeposit: async () => undefined,
      issueClaimFromDeposit: async () => ({}),
    },
  });

  const { handleAdminRoute } = await import('../src/http/admin-routes');
  const body = JSON.stringify({ chatId: 42, status: 'approved', reviewer: 'ops' });
  const req = Readable.from([Buffer.from(body)]) as any;
  req.method = 'POST';
  req.headers = {
    authorization: `Basic ${Buffer.from('admin:secret').toString('base64')}`,
  };
  const res: any = {
    statusCode: 0,
    body: '',
    writeHead(statusCode: number) {
      this.statusCode = statusCode;
    },
    end(payload = '') {
      this.body = String(payload);
    },
  };

  const handled = await handleAdminRoute(
    req,
    res,
    '/api/admin/compliance/review',
    new URL('https://example.com/api/admin/compliance/review'),
    {
      fetchAdminEscrowBalances: async () => [],
      getBotUsername: async () => 'settleysendbot',
    },
  );

  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(statusUpdates, [{
    chatId: 42,
    status: 'approved',
    updates: {
      reviewedBy: 'ops',
      reviewedAt: statusUpdates[0].updates.reviewedAt,
      riskReason: undefined,
    },
  }]);
  assert.equal(JSON.parse(res.body).updated, true);
});

test('a shortfall on one rail stays visible even when another rail has a surplus', () => {
  // This is the exact shape of the 2026-06-24 incident: Base USDC owed $25
  // against a $16 balance, while Celo USDC sat on an unrelated surplus.
  // An aggregate-only number would have shown a comfortable total and
  // hidden the fact that Base specifically couldn't pay out.
  const reconciliation = buildAdminReconciliation([
    claim({
      id: 'STL-BASE', code: 'STL-BASE', amountUsd: 25,
      sourceChain: 'base', sourceToken: 'USDC', status: 'funded',
    }),
  ], [
    { chainId: 'base', chainName: 'Base', token: 'USDC', balanceUsd: 16, balanceUnits: '16000000', status: 'ok' },
    { chainId: 'celo', chainName: 'Celo', token: 'USDC', balanceUsd: 100, balanceUnits: '100000000', status: 'ok' },
  ]);

  // Aggregate must reveal the deficit, not clamp it to zero.
  assert.equal(reconciliation.escrowBalanceUsd, 116);
  assert.equal(reconciliation.openObligationsUsd, 25);
  assert.equal(reconciliation.unmatchedEscrowUsd, 91);

  const baseRail = reconciliation.balances.find((b) => b.chainId === 'base' && b.token === 'USDC');
  const celoRail = reconciliation.balances.find((b) => b.chainId === 'celo' && b.token === 'USDC');
  assert.equal(baseRail?.obligationsUsd, 25);
  assert.equal(baseRail?.netUsd, -9); // short by $9 — this is the number that matters
  assert.equal(celoRail?.obligationsUsd, 0);
  assert.equal(celoRail?.netUsd, 100);
});
