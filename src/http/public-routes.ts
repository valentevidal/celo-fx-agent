import type { IncomingMessage, ServerResponse } from 'http';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { estimateUsdToCurrency, staticFallbackRates } from '../fx';
import { CURRENCIES } from '../corridors';
import { getClaim, updateClaimStatus, updatePendingPaymentAsset, logVaultAddress } from '../state';
import { RequestBodyTooLargeError, readBody, sendJson } from '../http-helpers';
import { getDepositFactoryAddress } from '../deposit-address';
import { resolvePaymentAddressSelection } from '../payment-address';
import { buildPayConfig } from '../pay-config';

const PUBLIC_HTML_ROUTES: Record<string, string> = {
  '/onramp-demo': 'onramp-demo.html',
  '/onramp-demo.html': 'onramp-demo.html',
};

async function servePublicHtml(res: ServerResponse, fileName: string): Promise<void> {
  const html = await readFile(join(process.cwd(), 'public', fileName), 'utf8');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(html);
}

/**
 * Public (unauthenticated) routes: health check, payment-status polling, FX
 * rates. Returns true if the request was handled (router should stop); false
 * to fall through to the next handler.
 */
export async function handlePublicRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  url: URL,
): Promise<boolean> {
  // Health check
  if (req.method === 'GET' && (path === '/' || path === '/healthz')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'settley-send' }));
    return true;
  }

  const publicHtmlFile = PUBLIC_HTML_ROUTES[path];
  if (req.method === 'GET' && publicHtmlFile) {
    await servePublicHtml(res, publicHtmlFile);
    return true;
  }

  // API endpoint for frontend payment page polling
  if (req.method === 'GET' && path === '/api/status') {
    const code = url.searchParams.get('code');
    if (!code) {
      sendJson(res, 400, { error: 'Missing code parameter' });
      return true;
    }
    let claim = await getClaim(code);
    if (!claim) {
      sendJson(res, 404, { error: 'Claim not found' });
      return true;
    }
    if (claim.status === 'pending' && claim.expiresAt < Date.now()) {
      await updateClaimStatus(code, 'expired');
      claim = (await getClaim(code)) ?? claim;
    }
    sendJson(res, 200, {
      status: claim.status,
      sourceChain: claim.sourceChain,
      sourceToken: claim.sourceToken,
      sourceTxHash: claim.sourceTxHash,
    });
    return true;
  }

  if (req.method === 'POST' && path === '/api/payment-address') {
    let body: { code?: string; chain?: string; token?: string };
    try {
      body = JSON.parse((await readBody(req)).toString());
    } catch (error) {
      sendJson(res, error instanceof RequestBodyTooLargeError ? 413 : 400, {
        error: error instanceof RequestBodyTooLargeError ? 'Request body too large' : 'Invalid JSON body',
      });
      return true;
    }

    const code = String(body.code || '').trim();
    if (!code) {
      sendJson(res, 400, { error: 'Missing code parameter' });
      return true;
    }

    const claim = await getClaim(code);
    if (!claim) {
      sendJson(res, 404, { error: 'Claim not found' });
      return true;
    }

    try {
      const requestedChain = typeof body.chain === 'string' ? body.chain : undefined;
      const requestedToken = typeof body.token === 'string' ? body.token : undefined;
      const targetChain = (requestedChain || claim.sourceChain).trim().toLowerCase();
      const factoryAddress = getDepositFactoryAddress(targetChain as any);
      if (!factoryAddress) {
        sendJson(res, 503, { error: 'Copy-address payments are not active for this network yet' });
        return true;
      }

      const selection = await resolvePaymentAddressSelection({
        claim,
        factoryAddress,
        requestedChain,
        requestedToken,
      });
      if (selection.claimUpdates) {
        const updated = await updatePendingPaymentAsset(
          claim.code,
          selection.claimUpdates.sourceChain,
          selection.claimUpdates.sourceToken,
        );
        if (!updated) {
          sendJson(res, 409, { error: 'Payment network can no longer be changed for this link' });
          return true;
        }
      }
      // Persist vault address the moment it's shown to a user — audit trail.
      logVaultAddress({
        code: claim.code,
        vaultAddress: selection.response.depositAddress,
        chain: selection.response.chain as any,
        token: selection.response.token,
        senderChatId: claim.senderChatId || undefined,
      }).catch(() => {}); // fire-and-forget; never block the payment response
      sendJson(res, 200, selection.response);
    } catch (error: any) {
      sendJson(res, 400, { error: error.message || 'Payment address unavailable' });
    }
    return true;
  }

  // Chain/token/router config for the pay page — env-driven, no addresses
  // hardcoded in the frontend.
  if (req.method === 'GET' && path === '/api/pay-config') {
    sendJson(res, 200, buildPayConfig());
    return true;
  }

  // Public FX rates for the landing-page estimator.
  // Returns the corridor currencies with USD rates from the same source
  // the bot uses (live FX API → static fallback). One source of truth.
  if (req.method === 'GET' && path === '/api/rates') {
    const fetchedAt = Date.now();
    const rates = await Promise.all(
      Object.values(CURRENCIES).map(async (c) => {
        try {
          const { rate } = await estimateUsdToCurrency(c.code);
          return { code: c.code, country: c.country, rate };
        } catch {
          return { code: c.code, country: c.country, rate: staticFallbackRates[c.code] ?? 0 };
        }
      })
    );
    sendJson(res, 200, { fetchedAt, base: 'USD', rates });
    return true;
  }

  return false;
}
