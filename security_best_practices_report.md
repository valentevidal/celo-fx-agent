# Security Best Practices Report

Generated: 2026-06-26

Fix status updated: 2026-06-26

## Fix Status

Fixed in this pass:

- H-1: Admin Basic Auth exfiltration through attacker-controlled API base.
- H-1b: Payment page deposit-address API override through attacker-controlled `api` query parameter.
- H-2: Payment page `bot` query parameter rendered through `innerHTML`.
- M-1: Wildcard default API CORS and shared public/admin CORS headers.
- M-2: Baseline static deployment security headers for `public/`.
- M-3: `/api/payment-address` state mutation over GET.
- L-1: Deployed `public/` pages and generated blog templates loading third-party Google Fonts.
- L-2: Admin Basic Auth header stored in browser session storage.

Remaining follow-up:

- L-1: Non-public `docs/` and `video/` artifacts still load CDN scripts if they are ever deployed.
- Strong `script-src` CSP is still a larger frontend refactor because current pages use inline scripts.

## Executive Summary

This repository is a TypeScript/Node service with a custom HTTP server, Telegraf bot flows, Supabase persistence, and static browser pages. The OpenAI `security-best-practices` skill was applied using the closest matching references: JavaScript/TypeScript web server guidance and generic browser JavaScript frontend guidance.

No Better Auth instance exists in this repo, so Better Auth-specific guidance is not applicable. `npm audit --omit=dev` returned `0 vulnerabilities`.

The highest-risk issues found are in the browser admin and payment pages: the admin UI can send Basic Auth credentials to an attacker-controlled API base URL, and the payment page can interpolate an attacker-controlled `bot` query parameter into HTML. The server also ships permissive default CORS and lacks visible security header/CSP coverage in app code or static hosting config.

During remediation, the same class of URL-trust bug was also closed on the public payment page: arbitrary `?api=` overrides are now ignored unless they resolve to a trusted Settley/local development API origin.

## High Severity

### H-1: Admin Basic Auth credentials can be exfiltrated through attacker-controlled API base

- Rule ID: JS-URL-001, JS-STORAGE-001, EXPRESS-CORS-001
- Severity: High
- Location: `public/admin.html`, `getApiBase` and admin fetch calls, lines 1470-1478, 1722-1724, 1810-1819
- Evidence:

```html
1470 function getApiBase() {
1471   const params = new URLSearchParams(window.location.search);
1472   const fromQuery = (params.get('api') || '').trim();
1473   if (fromQuery) return fromQuery.replace(/\/+$/, '');
...
1722 const url = `${apiBase}/api/admin/users${params.toString() ? `?${params}` : ''}`;
1724 const res = await fetch(url, { headers: { accept: 'application/json', authorization: state.authHeader } });
...
1816 state.authHeader = toBasicAuth(username, password);
1818 localStorage.setItem('settley_admin_api_base', state.apiBase);
1819 sessionStorage.setItem('settley_admin_basic_auth', state.authHeader);
```

- Impact: A malicious link such as `/admin.html?api=https://attacker.example` can cause the admin page to send the `Authorization: Basic ...` header to an attacker-controlled origin after the admin signs in. That exposes admin credentials for a finance-critical dashboard.
- Fix: Remove query-controlled API base for production/admin, or allowlist exact trusted API origins before any credentialed request. Do not persist the Basic Auth header in `sessionStorage`; keep it in memory only or replace Basic Auth with a server-managed admin session.
- Mitigation: Restrict admin page access at the edge, add a strict CSP `connect-src` allowlist, and rotate admin credentials after fixing.
- False positive notes: This is exploitable if an admin can be induced to open a crafted admin URL and enter credentials. The current code explicitly accepts arbitrary `api` query values.

### H-2: Payment page interpolates attacker-controlled `bot` parameter into `innerHTML`

- Rule ID: JS-XSS-001, JS-URL-002
- Severity: High
- Location: `public/pay.html`, payment link setup and status rendering, lines 533-551, 726-731, 927-930
- Evidence:

```html
533 const params = new URLSearchParams(window.location.search);
536 const botUsername = params.get('bot') || 'settleysendbot';
550 const telegramStartLink = `https://t.me/${botUsername}?start=send`;
551 helpLink.href = telegramStartLink;
...
731 depositStatus.innerHTML = `Payment link expired. <a href="${telegramStartLink}">Request a new transfer link</a>.`;
...
930 depositStatus.innerHTML = `Waiting for payment… <a href="${telegramStartLink}">Return to Telegram</a> if this takes too long.`;
```

- Impact: An attacker can craft a payment URL with a malicious `bot` value containing quotes or markup and have it parsed through `innerHTML` on the SettleySend origin. This can execute script in a user’s browser, exposing payment-page state or redirecting users during a payment flow.
- Fix: Validate `botUsername` against Telegram username syntax (`/^[A-Za-z0-9_]{5,32}$/`) before use, build anchors with `document.createElement`, and set text via `textContent` instead of interpolating user-controlled values into HTML.
- Mitigation: Add CSP and Trusted Types for browser pages to reduce the impact of any remaining HTML sinks.
- False positive notes: The `helpLink.href` property assignment is less risky than the `innerHTML` interpolations; the issue is the later HTML parsing of the query-derived string.

## Medium Severity

### M-1: API CORS defaults to wildcard and is applied to admin responses

- Rule ID: EXPRESS-CORS-001
- Severity: Medium
- Location: `src/config.ts` and `src/http-helpers.ts`, lines 16, 41-46, 91-97, 110-116
- Evidence:

```ts
16 API_CORS_ORIGIN: process.env.API_CORS_ORIGIN || '*',
...
42 export const apiCorsHeaders = {
43   'access-control-allow-origin': config.API_CORS_ORIGIN,
44   'access-control-allow-methods': 'GET,POST,OPTIONS',
45   'access-control-allow-headers': 'content-type,authorization',
46 };
...
91 export function sendJson(res: ServerResponse, status: number, body: unknown): void {
92   res.writeHead(status, {
95     'x-content-type-options': 'nosniff',
96     ...apiCorsHeaders,
97   });
```

- Impact: Any origin can read non-credentialed API responses by default, and admin endpoints also advertise permissive CORS headers. This does not combine with `Access-Control-Allow-Credentials`, but it widens browser access to operational data and makes future credentialed changes riskier.
- Fix: Make CORS explicit and least-privilege. Default to the production frontend/admin origins, reject unknown origins, and avoid applying public CORS headers to admin routes unless required.
- Mitigation: Configure equivalent allowlists at Fly/Cloudflare if app-level changes are delayed.
- False positive notes: Because Basic Auth is sent via an explicit `Authorization` header, wildcard CORS alone does not let arbitrary sites read admin responses without credentials. The issue is broad default exposure and unsafe posture for admin APIs.

### M-2: Security headers and CSP are not visible in app or static hosting config

- Rule ID: EXPRESS-HEADERS-001, JS-CSP-001, JS-SUPPLY-001
- Severity: Medium
- Location: `src/server.ts` 81-104, `src/http/public-routes.ts` 17-22, `public/*.html`
- Evidence:

```ts
81 res.writeHead(200, { 'content-type': 'application/json' });
...
103 res.writeHead(404, { 'content-type': 'application/json' });
```

```ts
17 async function servePublicHtml(res: ServerResponse, fileName: string): Promise<void> {
18   const html = await readFile(join(process.cwd(), 'public', fileName), 'utf8');
19   res.writeHead(200, {
20     'content-type': 'text/html; charset=utf-8',
21     'cache-control': 'no-store',
22   });
```

The repo scan found no `Content-Security-Policy`, `X-Frame-Options`, `frame-ancestors`, or `Referrer-Policy` header configuration in `src/`, `functions/`, `wrangler.toml`, or `fly.toml`.

- Impact: Without CSP and framing/referrer controls, any DOM XSS issue has a larger blast radius, and clickjacking/referrer leakage protections depend entirely on external hosting configuration not present in the repo.
- Fix: Add security headers at the serving layer. At minimum, set CSP with a tight `script-src`, `frame-ancestors 'none'` or the intended allowlist, `Referrer-Policy`, and `X-Content-Type-Options: nosniff`.
- Mitigation: If these are configured in Cloudflare Pages/Fly outside the repo, document and verify them with runtime header checks.
- False positive notes: Headers may exist at the CDN/edge, but they are not visible in this repository.

### M-3: Public GET endpoint mutates payment claim state

- Rule ID: EXPRESS-CSRF-001, EXPRESS-INPUT-001
- Severity: Medium
- Location: `src/http/public-routes.ts`, `/api/payment-address`, lines 75-123
- Evidence:

```ts
75 if (req.method === 'GET' && path === '/api/payment-address') {
...
104 if (selection.claimUpdates) {
105   const updated = await updatePendingPaymentAsset(
106     claim.code,
107     selection.claimUpdates.sourceChain,
108     selection.claimUpdates.sourceToken,
109   );
...
116 logVaultAddress({
117   code: claim.code,
118   vaultAddress: selection.response.depositAddress,
119   chain: selection.response.chain as any,
120   token: selection.response.token,
121   senderChatId: claim.senderChatId || undefined,
122 }).catch(() => {});
```

- Impact: A GET request can alter a pending claim’s selected chain/token and create vault audit rows. If a claim code leaks, third-party pages, crawlers, or prefetchers could trigger state transitions before the payer intentionally selects a rail.
- Fix: Use POST for state-changing payment-address selection, validate `Origin`/`Referer` or require a non-secret per-link nonce, and keep GET endpoints read-only.
- Mitigation: Keep the current funded/expired mutation guard, ensure codes are high entropy, and avoid exposing PAY codes in referrers.
- False positive notes: This is not classic cookie CSRF because the endpoint is unauthenticated. The risk is state mutation through a bearer-like public claim code in a GET URL.

## Low Severity

### L-1: Third-party frontend resources are not pinned with SRI

- Rule ID: JS-SUPPLY-001, JS-SRI-001
- Severity: Low
- Location: `docs/pay.html`, `video/index.html`, `video/linkedin/index.html`, and Google Fonts links in `public/*.html`
- Evidence:

```html
docs/pay.html:7  <script src="https://cdn.tailwindcss.com"></script>
docs/pay.html:8  <script src="https://cdn.jsdelivr.net/npm/ethers@6.9.0/dist/ethers.umd.min.js"></script>
video/index.html:215  <script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>
```

- Impact: Third-party scripts execute with first-party origin privileges. If a CDN asset changes or is compromised, the page inherits that compromise. Google Fonts stylesheet links also lack SRI, though stylesheets are typically lower risk than scripts.
- Fix: Remove unused deployed demo pages, self-host critical JS, or pin CDN assets with SRI and `crossorigin`.
- Mitigation: Restrict allowed script sources via CSP.
- False positive notes: `docs/pay.html` and `video/*` may be archival or non-production. Confirm whether these files are deployed.

### L-2: Admin Basic Auth header is stored in browser session storage

- Rule ID: JS-STORAGE-001
- Severity: Low by itself; higher when combined with H-1 or XSS
- Location: `public/admin.html`, lines 1381-1385, 1816-1819
- Evidence:

```js
1381 const state = {
1384   authHeader: sessionStorage.getItem('settley_admin_basic_auth') || '',
...
1816 state.authHeader = toBasicAuth(username, password);
1819 sessionStorage.setItem('settley_admin_basic_auth', state.authHeader);
```

- Impact: Any XSS on the admin origin or browser extension with page access can read and reuse the admin Basic Auth header during the browser session.
- Fix: Keep the header only in memory, or replace Basic Auth with a short-lived, HttpOnly, SameSite admin session cookie plus CSRF protection for state-changing routes.
- Mitigation: Use CSP/Trusted Types and segregate admin onto a tightly controlled origin.
- False positive notes: `sessionStorage` is cleared when the tab/session ends; it still remains readable by same-origin script.

## Positive Findings

- `npm audit --omit=dev` returned `0 vulnerabilities`.
- Request body reads use a bounded helper with `DEFAULT_MAX_BODY_BYTES = 256 * 1024` in `src/http-helpers.ts`.
- Admin route comparisons use timing-safe digest comparison in `src/http-helpers.ts`.
- The MoonPay signing endpoint validates target host against an allowlist before signing in `src/http/moonpay-routes.ts`.
- The blog build path uses `sanitize-html` after Markdown rendering in `build-blog.js`.
- No production Node inspector flags or `insecureHTTPParser` usage were found.
- No raw SQL string construction or `child_process` command execution paths were found in app source.

## Recommended Fix Order

1. Fix H-1: remove or allowlist admin `api` base and stop storing Basic Auth headers.
2. Fix H-2: validate `bot` and replace payment-page `innerHTML` link construction with DOM APIs.
3. Tighten CORS defaults and split public/admin CORS behavior.
4. Add documented security headers/CSP at the app or edge.
5. Convert `/api/payment-address` rail selection from GET mutation to POST.
6. Remove, self-host, or SRI-pin third-party script assets that are still deployed.
