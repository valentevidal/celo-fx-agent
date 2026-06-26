import type { IncomingMessage, ServerResponse } from 'http';
import { ALL_CHAINS, EVM_CHAINS } from '../chains';
import { ADMIN_AUTH_CONFIGURED, apiCorsHeaders } from '../config';
import { buildAdminDashboard, isValidClaimStatus, type AdminEscrowBalance } from '../admin';
import { parseWalletTransferPlan } from '../payout';
import {
  getAllClaims, updateClaimStatus, getClaim, getUnmatchedDeposits, updateComplianceStatus,
  getVaultAuditByAddress, getAllVaultAudits,
  type ComplianceStatus,
} from '../state';
import {
  refundClaimToPayer, refundDepositToSender, findUnmatchedDeposit,
  issueClaimFromDeposit, RefundValidationError,
} from '../recovery';
import { readBody, sendJson, requireAdmin, isAuthorizedAdminRequest } from '../http-helpers';
import { getDepositFactoryAddress, readDepositAddress } from '../deposit-address';
import { isDeterministicPaymentAsset } from '../settlement-asset';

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
    }));

    sendJson(res, 200, { claims: rows, total: rows.length });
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

  // ── /api/admin/compliance/review ──
  if (req.method === 'POST' && path === '/api/admin/compliance/review') {
    if (!requireAdmin(req, res)) return true;
    let body: { chatId?: number; status?: string; reviewer?: string; reason?: string };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }

    const chatId = Number(body.chatId);
    if (!Number.isFinite(chatId) || chatId <= 0) {
      sendJson(res, 400, { error: 'chatId is required' });
      return true;
    }
    if (!['approved', 'rejected', 'blocked'].includes(body.status || '')) {
      sendJson(res, 400, { error: 'status must be approved, rejected, or blocked' });
      return true;
    }

    const updated = await updateComplianceStatus(chatId, body.status as ComplianceStatus, {
      reviewedBy: body.reviewer || 'admin',
      reviewedAt: new Date().toISOString(),
      riskReason: body.reason,
    });
    if (!updated) {
      sendJson(res, 404, { error: 'Compliance profile not found' });
      return true;
    }

    sendJson(res, 200, { updated: true, chatId, status: body.status });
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
    // For any deposit that went to a vault address (not the escrow wallet),
    // look up who created that vault so it's surfaced inline.
    const enriched = await Promise.all(deposits.map(async (d: any) => {
      if (!d.vault_address) return { ...d, vaultAudit: null };
      const audit = await getVaultAuditByAddress(d.vault_address);
      return { ...d, vaultAudit: audit ?? null };
    }));
    sendJson(res, 200, { deposits: enriched });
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

  // ── /api/admin/vaults ──
  if (req.method === 'GET' && path === '/api/admin/vaults') {
    if (!requireAdmin(req, res)) return true;

    // Chain config: factory + escrow per EVM chain
    const chains = EVM_CHAINS.map((chain) => ({
      chain: chain.id,
      chainId: chain.chainId,
      factoryAddress: getDepositFactoryAddress(chain.id) || null,
      escrowWallet: chain.escrowWallet || null,
      tokens: chain.tokens.map((t) => ({ symbol: t.symbol, address: t.address, decimals: t.decimals })),
    }));

    // Primary: vault_audit table — every address we ever showed to a user.
    const auditRows = await getAllVaultAudits();

    // Secondary: for PAY claims that haven't been viewed yet (no audit row),
    // compute their vault address on demand so nothing is invisible.
    const claims = await getAllClaims();
    const auditCodes = new Set(auditRows.map((r: any) => r.code));
    const unseenClaims = claims.filter(
      (c) => c.code.startsWith('PAY-') && !auditCodes.has(c.code),
    );

    const computed = await Promise.all(unseenClaims.map(async (claim) => {
      const factory = getDepositFactoryAddress(claim.sourceChain);
      let vaultAddress: string | null = null;
      if (factory && isDeterministicPaymentAsset(claim.sourceChain, claim.sourceToken)) {
        try {
          vaultAddress = await readDepositAddress({
            chainId: claim.sourceChain,
            factory,
            paymentReference: claim.code,
          });
        } catch { /* leave null */ }
      }
      return {
        code: claim.code,
        status: claim.status,
        chain: claim.sourceChain,
        token: claim.sourceToken,
        amountUsd: claim.amountUsd,
        createdAt: claim.createdAt,
        expiresAt: claim.expiresAt,
        senderChatId: claim.senderChatId || null,
        vaultAddress,
        source: 'computed',
      };
    }));

    const vaults = [
      ...auditRows.map((r: any) => ({
        code: r.code,
        status: claims.find((c) => c.code === r.code)?.status ?? 'unknown',
        chain: r.chain,
        token: r.token,
        amountUsd: claims.find((c) => c.code === r.code)?.amountUsd ?? null,
        createdAt: new Date(r.created_at).getTime(),
        expiresAt: claims.find((c) => c.code === r.code)?.expiresAt ?? null,
        senderChatId: r.sender_chat_id,
        vaultAddress: r.vault_address,
        source: 'audit',
      })),
      ...computed,
    ];

    sendJson(res, 200, { chains, vaults, total: vaults.length });
    return true;
  }

  return false;
}
