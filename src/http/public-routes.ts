import type { IncomingMessage, ServerResponse } from 'http';
import { estimateUsdToCurrency, staticFallbackRates } from '../fx';
import { CURRENCIES } from '../corridors';
import { getClaim, updateClaimStatus } from '../state';
import { sendJson } from '../http-helpers';
import { getDepositFactoryAddress } from '../deposit-address';
import { buildPaymentAddress } from '../payment-address';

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

  if (req.method === 'GET' && path === '/api/payment-address') {
    const code = url.searchParams.get('code');
    if (!code) {
      sendJson(res, 400, { error: 'Missing code parameter' });
      return true;
    }

    const claim = await getClaim(code);
    if (!claim) {
      sendJson(res, 404, { error: 'Claim not found' });
      return true;
    }

    const factoryAddress = getDepositFactoryAddress('base');
    if (!factoryAddress) {
      sendJson(res, 503, { error: 'Copy-address payments are not active yet' });
      return true;
    }

    try {
      sendJson(res, 200, buildPaymentAddress({ claim, factoryAddress }));
    } catch (error: any) {
      sendJson(res, 400, { error: error.message || 'Payment address unavailable' });
    }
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
