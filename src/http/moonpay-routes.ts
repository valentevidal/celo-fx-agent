import type { IncomingMessage, ServerResponse } from 'http';
import { createHmac } from 'crypto';
import { config } from '../config';
import { sendJson } from '../http-helpers';
import { getOnrampSettlementAsset } from '../settlement-asset';

const ALLOWED_MOONPAY_SIGN_HOSTS = new Set([
  'buy.moonpay.com',
  'sell.moonpay.com',
  'buy-sandbox.moonpay.com',
  'sell-sandbox.moonpay.com',
]);

/**
 * MoonPay on-ramp routes: exposes the publishable key for the demo page and
 * signs widget URLs with the secret key (HMAC-SHA256 over the URL's query
 * string, base64-encoded) so the secret never reaches client code. Mirrors
 * MoonPay's own reference signing server. Returns true if the request was
 * handled (router should stop); false to fall through to the next handler.
 */
export async function handleMoonpayRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  url: URL,
): Promise<boolean> {
  if (req.method === 'GET' && path === '/api/moonpay/config') {
    const settlementAsset = getOnrampSettlementAsset();
    sendJson(res, 200, {
      apiKey: config.MOONPAY_API_KEY,
      configured: Boolean(config.MOONPAY_API_KEY && config.MOONPAY_SECRET_KEY),
      settlementChain: settlementAsset.chain,
      settlementToken: settlementAsset.token,
      networkLabel: settlementAsset.networkLabel,
      currencyCode: settlementAsset.moonpayCurrencyCode,
    });
    return true;
  }

  if (req.method === 'GET' && path === '/api/moonpay/sign-url') {
    const target = url.searchParams.get('url');
    if (!target) {
      sendJson(res, 400, { error: 'Missing url parameter' });
      return true;
    }
    if (!config.MOONPAY_SECRET_KEY) {
      sendJson(res, 503, { error: 'MoonPay on-ramp is not configured yet' });
      return true;
    }
    let parsedTarget: URL;
    try {
      parsedTarget = new URL(target);
    } catch {
      sendJson(res, 400, { error: 'Invalid url parameter' });
      return true;
    }
    if (!ALLOWED_MOONPAY_SIGN_HOSTS.has(parsedTarget.hostname.toLowerCase())) {
      sendJson(res, 400, { error: 'Unsupported MoonPay URL host' });
      return true;
    }
    const signature = createHmac('sha256', config.MOONPAY_SECRET_KEY).update(parsedTarget.search).digest('base64');
    sendJson(res, 200, { signature });
    return true;
  }

  return false;
}
