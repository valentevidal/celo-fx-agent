# Deployment Rule
Production is split by surface:
- Backend bot runtime stays on Fly and continues deploying from GitHub Actions.
- Frontend payment/landing pages are deployed to Cloudflare Pages via Wrangler.

## Backend (Fly)
- Pull requests and pushes run install, TypeScript, Fly config validation, and Docker build checks.
- Pushes to `main` deploy backend to Fly after checks pass.
- Deploy uses `--ha=false` because this Telegram bot is a single webhook receiver.
- Keep one warm machine in `fly.toml` to avoid webhook cold-start delays.

### Required GitHub secret
```text
FLY_API_TOKEN
```

Create and set it:
```bash
flyctl tokens create deploy -a celo-fx-agent -x 999999h
```

## Frontend (Cloudflare Pages)
- Cloudflare is the source of truth for `public/` deployments.
- Pushes/merges to `main` auto-deploy frontend through `.github/workflows/cloudflare-pages-cd.yml`.
- Deploy from the repo root with:
```bash
npm run cf:deploy:prod
```
- Use preview deploys during iteration with:
```bash
npm run cf:deploy
```
- Ensure the payment page has backend API access by setting:
  - `DAPP_URL=https://settleysend.com` in the Fly backend env so Telegram buttons open the Cloudflare Pages payment page
  - `PAY_API_BASE_URL` in backend env so generated pay links include `?api=...`
  - `API_CORS_ORIGIN` in backend env for cross-origin `/api/status` polling from Cloudflare
- Production payment links should look like:
```text
https://settleysend.com/pay?code=PAY-...&amount=25&api=https%3A%2F%2Fcelo-fx-agent.fly.dev
```
- Admin entrypoint:
  - Point `admin.settleysend.com` to the same Cloudflare Pages project.
  - `public/_redirects` routes `admin.settleysend.com/` to `admin.html`.
  - Admin page sign-in should use backend API base `https://celo-fx-agent.fly.dev` (or your Fly hostname).

### Required GitHub secrets (Cloudflare deploy workflow)
```text
CLOUDFLARE_API_TOKEN
CLOUDFLARE_ACCOUNT_ID
```

## Admin API credentials (backend)
Set these on Fly secrets so `/api/admin/users` is protected by HTTP basic auth:
```text
ADMIN_USERNAME
ADMIN_PASSWORD
```
Set your own strong values for both secrets in Fly; do not commit real credentials.

Runtime secrets such as `TELEGRAM_BOT_TOKEN`, `OPENAI_API_KEY`, and `WEBHOOK_SECRET` stay in Fly secrets, not in committed files.

## Switch payout partner secrets (backend)
To enable live bank payout creation through Onswitch, set these Fly secrets:
```text
SWITCH_SERVICE_KEY
SWITCH_API_URL
SWITCH_ASSET
SWITCH_COUNTRY
SWITCH_CURRENCY
SWITCH_CHANNEL
```
Typical production values are:
- `SWITCH_API_URL=https://api.onswitch.xyz`
- `SWITCH_ASSET=base:usdc`
- `SWITCH_COUNTRY=NG`
- `SWITCH_CURRENCY=NGN`
- `SWITCH_CHANNEL=BANK`
