import type { IncomingMessage, ServerResponse } from 'http';
import { ALL_CHAINS, EVM_CHAINS, type ChainId } from '../chains';
import { ADMIN_AUTH_CONFIGURED, adminApiCorsHeaders } from '../config';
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
import { importDepositTx, getVaultAddressFromTx, findPaymentRefForVault } from '../deposit-import';
import { sweepDepositAddress, refundVaultToAddress } from '../deposit-sweep';
import { getDepositFactoryAddress, readDepositAddress } from '../deposit-address';
import { ingestTxHashDeposit } from '../scanner';
import {
  RequestBodyTooLargeError, readBody, sendJson, requireAdmin, isAuthorizedAdminRequest,
} from '../http-helpers';
import { isDeterministicPaymentAsset } from '../settlement-asset';

function sendAdminJson(res: ServerResponse, status: number, body: unknown): void {
  sendJson(res, status, body, adminApiCorsHeaders);
}

/** Functions the admin routes need but can't import (they live in index.ts). */
export interface AdminRouteDeps {
  fetchAdminEscrowBalances: () => Promise<AdminEscrowBalance[]>;
  getBotUsername: () => Promise<string>;
  /** Send a Telegram message to a sender notifying them of their new claim code. */
  botNotifySender?: (chatId: number, code: string, claimLink: string, amountUsd: number, chain: string) => Promise<void>;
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
      sendAdminJson(res, 503, { error: 'Admin route is disabled until ADMIN_USERNAME and ADMIN_PASSWORD are configured' });
      return true;
    }
        if (!isAuthorizedAdminRequest(req.headers.authorization)) {
          res.writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': 'Basic realm="Settley Send Admin", charset="UTF-8"',
            ...adminApiCorsHeaders,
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

    sendAdminJson(res, 200, {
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

    sendAdminJson(res, 200, { claims: rows, total: rows.length });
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
    sendAdminJson(res, 200, { recovered: reset.length, codes: reset });
    return true;
  }

  // ── /api/admin/compliance/review ──
  if (req.method === 'POST' && path === '/api/admin/compliance/review') {
    if (!requireAdmin(req, res)) return true;
    let body: { chatId?: number; status?: string; reviewer?: string; reason?: string };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch (error) {
      sendAdminJson(res, error instanceof RequestBodyTooLargeError ? 413 : 400, {
        error: error instanceof RequestBodyTooLargeError ? 'Request body too large' : 'Invalid JSON body',
      });
      return true;
    }

    const chatId = Number(body.chatId);
    if (!Number.isFinite(chatId) || chatId <= 0) {
      sendAdminJson(res, 400, { error: 'chatId is required' });
      return true;
    }
    if (!['approved', 'rejected', 'blocked'].includes(body.status || '')) {
      sendAdminJson(res, 400, { error: 'status must be approved, rejected, or blocked' });
      return true;
    }

    const updated = await updateComplianceStatus(chatId, body.status as ComplianceStatus, {
      reviewedBy: body.reviewer || 'admin',
      reviewedAt: new Date().toISOString(),
      riskReason: body.reason,
    });
    if (!updated) {
      sendAdminJson(res, 404, { error: 'Compliance profile not found' });
      return true;
    }

    sendAdminJson(res, 200, { updated: true, chatId, status: body.status });
    return true;
  }

  // ── /api/admin/refund ──
  if (req.method === 'POST' && path === '/api/admin/refund') {
    if (!requireAdmin(req, res)) return true;
    let body: { code?: string; recipientAddress?: string };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch (error) {
      sendAdminJson(res, error instanceof RequestBodyTooLargeError ? 413 : 400, {
        error: error instanceof RequestBodyTooLargeError ? 'Request body too large' : 'Invalid JSON body',
      });
      return true;
    }
    const { code, recipientAddress } = body;
    if (!code) {
      sendAdminJson(res, 400, { error: 'code is required' });
      return true;
    }
    const claim = await getClaim(code);
    if (!claim) {
      sendAdminJson(res, 404, { error: 'Claim not found' });
      return true;
    }

    try {
      const { recipient, txHashes } = await refundClaimToPayer(claim, {
        recipientOverride: recipientAddress,
        source: 'admin',
      });
      sendAdminJson(res, 200, { code, refunded: true, recipient, txHashes });
    } catch (e: any) {
      console.error(`Admin refund failed for ${code}:`, e.shortMessage || e.message);
      const status = e instanceof RefundValidationError ? 400 : 502;
      sendAdminJson(res, status, { error: 'Refund execution failed', detail: e.shortMessage || e.message });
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
    sendAdminJson(res, 200, { deposits: enriched });
    return true;
  }

  // ── /api/admin/deposits/import-tx ──
  if (req.method === 'POST' && path === '/api/admin/deposits/import-tx') {
    if (!requireAdmin(req, res)) return true;
    let body: { txHash?: string };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch (error) {
      sendAdminJson(res, error instanceof RequestBodyTooLargeError ? 413 : 400, {
        error: error instanceof RequestBodyTooLargeError ? 'Request body too large' : 'Invalid JSON body',
      });
      return true;
    }
    if (!body.txHash) {
      sendAdminJson(res, 400, { error: 'txHash is required' });
      return true;
    }

    try {
      const result = await importDepositTx(body.txHash);
      if (result.status === 'not_imported') {
        sendAdminJson(res, 404, result);
      } else if (result.status === 'blocked') {
        sendAdminJson(res, 409, result);
      } else {
        sendAdminJson(res, 200, result);
      }
    } catch (e: any) {
      console.error(`Admin tx import failed for ${body.txHash}:`, e.shortMessage || e.message);
      sendAdminJson(res, 502, { error: 'Transaction import failed', detail: e.shortMessage || e.message });
    }
    return true;
  }

  // ── /api/admin/refund-deposit ──
  if (req.method === 'POST' && path === '/api/admin/refund-deposit') {
    if (!requireAdmin(req, res)) return true;
    let body: { txHash?: string; logIndex?: number | null };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch (error) {
      sendAdminJson(res, error instanceof RequestBodyTooLargeError ? 413 : 400, {
        error: error instanceof RequestBodyTooLargeError ? 'Request body too large' : 'Invalid JSON body',
      });
      return true;
    }
    if (!body.txHash) {
      sendAdminJson(res, 400, { error: 'txHash is required' });
      return true;
    }
    if (!Object.prototype.hasOwnProperty.call(body, 'logIndex')) {
      sendAdminJson(res, 400, { error: 'logIndex is required' });
      return true;
    }

    const depositRow = await findUnmatchedDeposit(body.txHash, body.logIndex ?? null);
    if (!depositRow) {
      sendAdminJson(res, 404, { error: 'Unmatched deposit not found for this tx hash and log index' });
      return true;
    }

    try {
      const result = await refundDepositToSender(depositRow, { source: 'admin' });
      sendAdminJson(res, 200, { refunded: true, txHash: body.txHash, ...result });
    } catch (e: any) {
      console.error(`Admin deposit refund failed for ${body.txHash}:`, e.shortMessage || e.message);
      sendAdminJson(res, 502, { error: 'Refund execution failed', detail: e.shortMessage || e.message });
    }
    return true;
  }

  // ── /api/admin/deposits/ingest ──
  // Fetch a tx from the chain and insert it into the deposits ledger so it
  // shows up in the orphaned-deposits view even if the scanner cursor skipped it.
  if (req.method === 'POST' && path === '/api/admin/deposits/ingest') {
    if (!requireAdmin(req, res)) return true;
    let body: { txHash?: string; chainId?: string };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch (error) {
      sendAdminJson(res, error instanceof RequestBodyTooLargeError ? 413 : 400, {
        error: error instanceof RequestBodyTooLargeError ? 'Request body too large' : 'Invalid JSON body',
      });
      return true;
    }
    if (!body.txHash) {
      sendAdminJson(res, 400, { error: 'txHash is required' });
      return true;
    }
    const chains: ChainId[] = body.chainId
      ? [body.chainId as ChainId]
      : ['base', 'celo', 'arbitrum'];
    const allRows: Array<{ chain: string; token: string; amountUsd: number }> = [];
    for (const chainId of chains) {
      const rows = await ingestTxHashDeposit(chainId, body.txHash);
      allRows.push(...rows.map((r) => ({ chain: r.chain, token: r.token, amountUsd: r.amountUsd })));
    }
    if (!allRows.length) {
      sendAdminJson(res, 404, { error: 'No matching transfers to the escrow wallet found in this tx on any configured chain' });
      return true;
    }
    sendAdminJson(res, 200, { ingested: allRows.length, deposits: allRows });
    return true;
  }

  // ── /api/admin/deposits/issue-claim ──
  if (req.method === 'POST' && path === '/api/admin/deposits/issue-claim') {
    if (!requireAdmin(req, res)) return true;
    let body: { txHash?: string; logIndex?: number | null; senderChatId?: number };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch (error) {
      sendAdminJson(res, error instanceof RequestBodyTooLargeError ? 413 : 400, {
        error: error instanceof RequestBodyTooLargeError ? 'Request body too large' : 'Invalid JSON body',
      });
      return true;
    }
    if (!body.txHash) {
      sendAdminJson(res, 400, { error: 'txHash is required' });
      return true;
    }

    // If logIndex is known, look up that exact deposit row.
    // Otherwise auto-ingest the tx from the chain and use the first ingested row's logIndex.
    let depositRow = body.logIndex !== undefined
      ? await findUnmatchedDeposit(body.txHash, body.logIndex ?? null)
      : undefined;

    if (!depositRow) {
      for (const chainId of ['base', 'celo', 'arbitrum'] as ChainId[]) {
        const ingested = await ingestTxHashDeposit(chainId, body.txHash);
        if (ingested.length > 0) {
          depositRow = await findUnmatchedDeposit(body.txHash, ingested[0].logIndex ?? null);
          break;
        }
      }
    }
    if (!depositRow) {
      sendAdminJson(res, 404, { error: 'Deposit not found — tx hash not in ledger and no matching transfer found on chain' });
      return true;
    }

    const botUsername = await deps.getBotUsername();
    const senderChatId = Number(body.senderChatId) || 0;
    const result = await issueClaimFromDeposit(depositRow, {
      senderChatId,
      claimLink: (code) => `https://t.me/${botUsername}?start=claim_${code}`,
      source: 'admin',
    });

    // Notify the sender on Telegram if a chat ID was supplied.
    if (senderChatId && deps.botNotifySender) {
      await deps.botNotifySender(senderChatId, result.code, result.claimLink, result.amountUsd, result.chain)
        .catch(() => { /* don't fail the request if Telegram DM fails */ });
    }

    sendAdminJson(res, 200, { issued: true, ...result });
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

    sendAdminJson(res, 200, { chains, vaults, total: vaults.length });
    return true;
  }

  // ── /api/admin/deposits/vault-action ──
  // Sweep or refund funds from an unrecognized deterministic deposit vault.
  // The vault's payment reference is auto-detected from PAY claims, or the
  // admin can supply it explicitly.
  if (req.method === 'POST' && path === '/api/admin/deposits/vault-action') {
    if (!requireAdmin(req, res)) return true;
    let body: { txHash?: string; logIndex?: number | null; action?: string; paymentReference?: string; recipientAddress?: string };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch (error) {
      sendAdminJson(res, error instanceof RequestBodyTooLargeError ? 413 : 400, {
        error: error instanceof RequestBodyTooLargeError ? 'Request body too large' : 'Invalid JSON body',
      });
      return true;
    }
    if (!body.txHash) { sendAdminJson(res, 400, { error: 'txHash is required' }); return true; }
    if (body.action !== 'sweep' && body.action !== 'refund') {
      sendAdminJson(res, 400, { error: 'action must be "sweep" or "refund"' });
      return true;
    }
    if (!Object.prototype.hasOwnProperty.call(body, 'logIndex')) {
      sendAdminJson(res, 400, { error: 'logIndex is required' });
      return true;
    }
    const logIndex = body.logIndex ?? null;

    const depositRow = await findUnmatchedDeposit(body.txHash, logIndex);
    if (!depositRow) {
      sendAdminJson(res, 404, { error: 'Unmatched deposit not found for this tx + logIndex' });
      return true;
    }

    const chainId = depositRow.chain as ChainId;
    const factory = getDepositFactoryAddress(chainId);
    if (!factory) {
      sendAdminJson(res, 422, { error: 'Deposit factory not configured for this chain', chain: chainId });
      return true;
    }

    // Resolve vault address from the tx receipt.
    const vaultAddress = await getVaultAddressFromTx({ chainId, txHash: body.txHash, logIndex });
    if (!vaultAddress) {
      sendAdminJson(res, 422, { error: 'Could not decode vault address from tx receipt' });
      return true;
    }

    // Resolve payment reference — admin-supplied or auto-detected.
    let paymentReference = body.paymentReference?.trim() || undefined;
    if (!paymentReference) {
      paymentReference = await findPaymentRefForVault({
        chainId,
        tokenSymbol: depositRow.token,
        vaultAddress,
      });
    }
    if (!paymentReference) {
      sendAdminJson(res, 422, {
        error: 'Could not find a PAY claim matching this vault. Supply paymentReference explicitly.',
        vaultAddress,
      });
      return true;
    }

    try {
      if (body.action === 'sweep') {
        const result = await sweepDepositAddress({
          chainId,
          factoryAddress: factory,
          paymentReference,
          tokenSymbol: depositRow.token,
        });
        if (result.status !== 'swept') {
          sendAdminJson(res, 502, { error: result.reason || result.error || 'Sweep did not complete', detail: result });
        } else {
          sendAdminJson(res, 200, { action: 'sweep', paymentReference, sweepTxHash: result.txHash });
        }
      } else {
        const recipientAddress = (body.recipientAddress?.trim() || depositRow.from_address) as `0x${string}`;
        const result = await refundVaultToAddress({
          chainId,
          factoryAddress: factory,
          paymentReference,
          tokenSymbol: depositRow.token,
          recipientAddress,
        });
        if (result.status !== 'refunded') {
          sendAdminJson(res, 502, { error: result.reason || result.error || 'Refund did not complete', detail: result });
        } else {
          sendAdminJson(res, 200, { action: 'refund', paymentReference, refundTxHash: result.txHash, recipient: recipientAddress });
        }
      }
    } catch (e: any) {
      console.error('vault-action failed:', e.shortMessage || e.message);
      sendAdminJson(res, 502, { error: 'Vault action failed', detail: e.shortMessage || e.message });
    }
    return true;
  }

  return false;
}
