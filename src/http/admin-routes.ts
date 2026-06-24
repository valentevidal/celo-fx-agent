import type { IncomingMessage, ServerResponse } from 'http';
import { ALL_CHAINS } from '../chains';
import { ADMIN_AUTH_CONFIGURED, apiCorsHeaders } from '../config';
import { buildAdminDashboard, isValidClaimStatus, type AdminEscrowBalance } from '../admin';
import { parseWalletTransferPlan } from '../payout';
import {
  getAllClaims, updateClaimStatus, getClaim, getUnmatchedDeposits,
  markClaimFundedFromPending, reviveExpiredToFunded, matchDeposit,
} from '../state';
import {
  refundClaimToPayer, refundDepositToSender, findUnmatchedDeposit,
  issueClaimFromDeposit, RefundValidationError,
} from '../recovery';
import { scanForPaymentClaim, paymentScanPayoutDetails } from '../payment-scan';
import { readBody, sendJson, requireAdmin, isAuthorizedAdminRequest } from '../http-helpers';

/** Functions the admin routes need but can't import (they live in index.ts). */
export interface AdminRouteDeps {
  fetchAdminEscrowBalances: () => Promise<AdminEscrowBalance[]>;
  getBotUsername: () => Promise<string>;
}

/**
 * All /api/admin/* routes. Every route is admin-auth-protected via requireAdmin
 * and writes JSON via sendJson. Returns true if handled (router stops), false
 * to fall through.
 *
 * Note: the /api/admin/users route keeps its richer 503-vs-401 behavior
 * (503 when admin creds are unconfigured, 401 + WWW-Authenticate when
 * configured but wrong) so browsers prompt for Basic auth correctly.
 */
export async function handleAdminRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  url: URL,
  deps: AdminRouteDeps,
): Promise<boolean> {
  if (!path.startsWith('/api/admin/')) return false;

  // ── /api/admin/users ──
  if (req.method === 'GET' && path === '/api/admin/users') {
    // Special-cased auth: 503 when unconfigured (so the dashboard can show a
    // setup hint), 401 + WWW-Authenticate when configured but unauthorized.
    if (!ADMIN_AUTH_CONFIGURED) {
      sendJson(res, 503, { error: 'Admin route is disabled until ADMIN_USERNAME and ADMIN_PASSWORD are configured' });
      return true;
    }
    if (!isAuthorizedAdminRequest(req.headers.authorization)) {
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate': 'Basic realm="Settley Send Admin", charset="UTF-8"',
        ...apiCorsHeaders,
      });
      res.end(JSON.stringify({ error: 'Unauthorized admin request' }));
      return true;
    }
    const role = (url.searchParams.get('role') || '').toLowerCase();
    const status = (url.searchParams.get('status') || '').toLowerCase();
    const search = (url.searchParams.get('search') || '').trim().toLowerCase();
    const limit = Number(url.searchParams.get('limit') || 0);

    let claims = await getAllClaims();
    if (status && isValidClaimStatus(status)) {
      claims = claims.filter((claim) => claim.status === status);
    }

    const escrowBalances = await deps.fetchAdminEscrowBalances();
    const dashboard = buildAdminDashboard(claims, Date.now(), escrowBalances);
    let users = dashboard.users;

    if (role === 'sender') {
      users = users.filter((user) => user.role === 'sender' || user.role === 'both');
    } else if (role === 'receiver') {
      users = users.filter((user) => user.role === 'receiver' || user.role === 'both');
    }

    if (search) {
      users = users.filter((user) =>
        user.label.toLowerCase().includes(search)
        || user.id.toLowerCase().includes(search)
        || user.countries.some((country) => country.toLowerCase().includes(search))
      );
    }

    if (Number.isFinite(limit) && limit > 0) {
      users = users.slice(0, limit);
    }

    sendJson(res, 200, {
      ...dashboard,
      escrowWallets: ALL_CHAINS.map((chain) => ({
        id: chain.id,
        name: chain.name,
        address: chain.escrowWallet || '',
      })),
      filteredUsers: users.length,
      users,
      filters: {
        role: role || null,
        status: status || null,
        search: search || null,
        limit: Number.isFinite(limit) && limit > 0 ? limit : null,
      },
    });
    return true;
  }

  // ── /api/admin/claims ──
  if (req.method === 'GET' && path === '/api/admin/claims') {
    if (!requireAdmin(req, res)) return true;
    const status = (url.searchParams.get('status') || '').toLowerCase();
    const limit = Number(url.searchParams.get('limit') || 200);

    let claims = await getAllClaims();
    if (status && isValidClaimStatus(status)) {
      claims = claims.filter((claim) => claim.status === status);
    }
    claims = claims
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Number.isFinite(limit) && limit > 0 ? limit : 200);

    const rows = claims.map((claim) => ({
      code: claim.code,
      status: claim.status,
      amountUsd: claim.amountUsd,
      chain: claim.sourceChain,
      token: claim.sourceToken,
      payerWallet: claim.payoutDetails?.payer || '',
      createdAt: claim.createdAt,
      refundable: parseWalletTransferPlan(claim.payoutDetails).length > 0
        && !['refunded', 'refund_pending', 'refunding'].includes(claim.status),
      // Deterministic-deposit-vault diagnostics — set when a payment was
      // detected in a per-claim vault but the sweep into escrow stalled.
      // See paymentScanPayoutDetails() in payment-scan.ts.
      paymentReviewReason: claim.payoutDetails?.paymentReviewReason || '',
      depositAddress: claim.payoutDetails?.depositAddress || '',
      sweepStatus: claim.payoutDetails?.sweepStatus || '',
      sweepReason: claim.payoutDetails?.sweepReason || '',
      sweepError: claim.payoutDetails?.sweepError || '',
      sweepReviewAt: claim.payoutDetails?.sweepReviewAt || '',
    }));

    sendJson(res, 200, { claims: rows, total: rows.length });
    return true;
  }

  // ── /api/admin/claims/retry-sweep ──
  // Forces an immediate re-check of a stuck claim instead of waiting on the
  // 10s background poller. Re-runs the same deposit-vault sweep the poller
  // attempts; if the sweep still can't complete, returns the concrete
  // reason (missing/mismatched operator key, failed tx, etc.) instead of
  // the generic "needs operator review" message senders see.
  if (req.method === 'POST' && path === '/api/admin/claims/retry-sweep') {
    if (!requireAdmin(req, res)) return true;
    let body: { code?: string };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (!body.code) {
      sendJson(res, 400, { error: 'code is required' });
      return true;
    }

    const claim = await getClaim(body.code);
    if (!claim) {
      sendJson(res, 404, { error: 'Claim not found' });
      return true;
    }
    if (claim.status !== 'pending' && claim.status !== 'expired') {
      sendJson(res, 400, { error: `Claim is "${claim.status}", not awaiting a payment sweep` });
      return true;
    }

    const paymentScan = await scanForPaymentClaim(claim, {
      expectedPayer: claim.payoutDetails?.payer,
    });
    const scanDetails = paymentScanPayoutDetails(paymentScan);

    if (paymentScan.blockedReason) {
      await updateClaimStatus(claim.code, claim.status, {
        payoutDetails: {
          ...(claim.payoutDetails || {}),
          ...scanDetails,
          sweepReviewAt: new Date().toISOString(),
        },
      });
      sendJson(res, 200, {
        resolved: false,
        code: claim.code,
        blockedReason: paymentScan.blockedReason,
        ...scanDetails,
      });
      return true;
    }

    const match = paymentScan.scan.match;
    if ((match.outcome !== 'funded' && match.outcome !== 'overpayment') || !match.payer || !match.txHashes.length) {
      sendJson(res, 200, { resolved: false, code: claim.code, outcome: match.outcome });
      return true;
    }

    const resultChain = match.chain || paymentScan.scan.chains[0] || claim.sourceChain;
    const resultToken = match.token || claim.sourceToken || 'USDC';
    const resultTxHash = match.txHashes.join(',');
    const payoutDetails = {
      ...(claim.payoutDetails || {}),
      payer: match.payer,
      tokenSummary: match.tokenSummary || resultToken,
      refundTransfers: JSON.stringify(match.matchedTransfers.map((t) => ({
        token: t.token, amount: t.amount.toString(), decimals: t.decimals, txHash: t.txHash,
      }))),
      ...scanDetails,
    };

    const funded = claim.status === 'pending'
      ? await markClaimFundedFromPending(claim.code, resultChain, resultToken, resultTxHash, payoutDetails)
      : await reviveExpiredToFunded(claim.code, resultChain, resultToken, resultTxHash, payoutDetails);

    if (!funded) {
      sendJson(res, 200, { resolved: false, code: claim.code, outcome: match.outcome, reason: 'fund_write_conflict' });
      return true;
    }

    for (const t of match.matchedTransfers) {
      await matchDeposit(t.txHash, t.logIndex ?? null, claim.code);
    }

    sendJson(res, 200, {
      resolved: true,
      code: claim.code,
      chain: resultChain,
      token: resultToken,
      txHash: resultTxHash,
    });
    return true;
  }

  // ── /api/admin/recover-stuck ──
  if (req.method === 'POST' && path === '/api/admin/recover-stuck') {
    if (!requireAdmin(req, res)) return true;
    const allClaims = await getAllClaims();
    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    const stale = allClaims.filter((c) => {
      if (c.status === 'paying' && !c.payoutDetails?.depositTxHash) return true;
      if (c.status === 'refunding' && c.createdAt < oneHourAgo) return true;
      return false;
    });
    const reset: string[] = [];
    for (const c of stale) {
      await updateClaimStatus(c.code, 'funded', {
        payoutMethod: undefined,
        payoutDetails: {
          ...(c.payoutDetails || {}),
          priorStaleRef: c.payoutDetails?.providerReference || '',
          staleResetAt: new Date().toISOString(),
        },
      });
      reset.push(c.code);
    }
    sendJson(res, 200, { recovered: reset.length, codes: reset });
    return true;
  }

  // ── /api/admin/refund ──
  if (req.method === 'POST' && path === '/api/admin/refund') {
    if (!requireAdmin(req, res)) return true;
    let body: { code?: string; recipientAddress?: string };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const { code, recipientAddress } = body;
    if (!code) {
      sendJson(res, 400, { error: 'code is required' });
      return true;
    }
    const claim = await getClaim(code);
    if (!claim) {
      sendJson(res, 404, { error: 'Claim not found' });
      return true;
    }

    try {
      const { recipient, txHashes } = await refundClaimToPayer(claim, {
        recipientOverride: recipientAddress,
        source: 'admin',
      });
      sendJson(res, 200, { code, refunded: true, recipient, txHashes });
    } catch (e: any) {
      console.error(`Admin refund failed for ${code}:`, e.shortMessage || e.message);
      const status = e instanceof RefundValidationError ? 400 : 502;
      sendJson(res, status, { error: 'Refund execution failed', detail: e.shortMessage || e.message });
    }
    return true;
  }

  // ── /api/admin/deposits ──
  if (req.method === 'GET' && path === '/api/admin/deposits') {
    if (!requireAdmin(req, res)) return true;
    const deposits = await getUnmatchedDeposits(100);
    sendJson(res, 200, { deposits });
    return true;
  }

  // ── /api/admin/refund-deposit ──
  if (req.method === 'POST' && path === '/api/admin/refund-deposit') {
    if (!requireAdmin(req, res)) return true;
    let body: { txHash?: string; logIndex?: number | null };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (!body.txHash) {
      sendJson(res, 400, { error: 'txHash is required' });
      return true;
    }

    const depositRow = await findUnmatchedDeposit(body.txHash);
    if (!depositRow) {
      sendJson(res, 404, { error: 'Unmatched deposit not found for this tx hash' });
      return true;
    }

    try {
      const result = await refundDepositToSender(depositRow, { source: 'admin' });
      sendJson(res, 200, { refunded: true, txHash: body.txHash, ...result });
    } catch (e: any) {
      console.error(`Admin deposit refund failed for ${body.txHash}:`, e.shortMessage || e.message);
      sendJson(res, 502, { error: 'Refund execution failed', detail: e.shortMessage || e.message });
    }
    return true;
  }

  // ── /api/admin/deposits/issue-claim ──
  if (req.method === 'POST' && path === '/api/admin/deposits/issue-claim') {
    if (!requireAdmin(req, res)) return true;
    let body: { txHash?: string };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (!body.txHash) {
      sendJson(res, 400, { error: 'txHash is required' });
      return true;
    }

    const depositRow = await findUnmatchedDeposit(body.txHash);
    if (!depositRow) {
      sendJson(res, 404, { error: 'Unmatched deposit not found for this tx hash' });
      return true;
    }

    const botUsername = await deps.getBotUsername();
    const result = await issueClaimFromDeposit(depositRow, {
      senderChatId: 0,
      claimLink: (code) => `https://t.me/${botUsername}?start=claim_${code}`,
      source: 'admin',
    });

    sendJson(res, 200, { issued: true, ...result });
    return true;
  }

  return false;
}
