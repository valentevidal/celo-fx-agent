import { randomBytes } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { config, ADMIN_AUTH_CONFIGURED, apiCorsHeaders } from './config';

/** Build the /pay deep link a sender follows to fund a transfer. */
export function paymentUrl(code: string, amount: number, opts: { apiBase?: string; botUsername?: string } = {}): string {
  const params = new URLSearchParams({ code, amount: String(amount) });
  if (opts.apiBase) params.set('api', opts.apiBase);
  if (opts.botUsername) params.set('bot', opts.botUsername);
  const baseUrl = config.DAPP_URL.endsWith('/') ? config.DAPP_URL.slice(0, -1) : config.DAPP_URL;
  return `${baseUrl}/pay?${params.toString()}`;
}

/** Random PAY-<hex> reference for a pending payment claim. */
export function createPaymentReference(): string {
  return `PAY-${randomBytes(8).toString('hex').toUpperCase()}`;
}

export function parseBasicAuthHeader(header?: string): { username: string; password: string } | undefined {
  if (!header || !header.startsWith('Basic ')) return undefined;
  const encoded = header.slice('Basic '.length).trim();
  if (!encoded) return undefined;
  try {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const sepIndex = decoded.indexOf(':');
    if (sepIndex < 0) return undefined;
    return {
      username: decoded.slice(0, sepIndex),
      password: decoded.slice(sepIndex + 1),
    };
  } catch {
    return undefined;
  }
}

export function isAuthorizedAdminRequest(authHeader?: string): boolean {
  if (!ADMIN_AUTH_CONFIGURED) return false;
  const parsed = parseBasicAuthHeader(authHeader);
  if (!parsed) return false;
  return parsed.username === config.ADMIN_USERNAME && parsed.password === config.ADMIN_PASSWORD;
}

/**
 * Read and return the full request body as a Buffer. Replaces the repeated
 * `req.on('data')` Promise-chunk pattern that was copy-pasted across routes.
 */
export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Write a JSON response with CORS headers. Replaces repeated writeHead/end pairs. */
export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', ...apiCorsHeaders });
  res.end(JSON.stringify(body));
}

/**
 * Admin auth guard for an HTTP route. Writes a 401 and returns false if the
 * request is not authorized; returns true otherwise. Use as:
 *   if (!requireAdmin(req, res)) return;
 */
export function requireAdmin(req: IncomingMessage, res: ServerResponse): boolean {
  if (ADMIN_AUTH_CONFIGURED && isAuthorizedAdminRequest(req.headers.authorization)) {
    return true;
  }
  sendJson(res, 401, { error: 'Unauthorized' });
  return false;
}
