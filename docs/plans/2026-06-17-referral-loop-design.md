# Referral loop — design

> 2026-06-17 · Growth · branch TBD
> Goal: turn every successful transfer into a 2-user acquisition event.

## Why this first

Remittance is trust-dominant. People send real money to family — they won't try a new tool from an ad, but they will try it because someone they trust used it and the money arrived. Settley's structural advantage: every send is already a two-person event (sender pays, receiver claims). A referral loop captures both sides at the moment of highest trust — when the product just worked.

## Decisions (all confirmed)

| # | Decision | Choice |
|---|---|---|
| 1 | Reward | Flat $2 credit each side (sender + new user) |
| 2 | Trigger | Granted when the new user's first transfer SETTLES (receiver paid out) |
| 3 | Cap | Soft cap: full credit for first 10 referrals, then $1 each. No hard ceiling. |

## How it works

### The loop

```
1. Sender A completes a transfer
2. Receiver B gets a claim code with a referral tag:
   "Want to send money this easily? Get $2 off your first send."
   → Claim code URL includes ?ref=SENDER_A_CODE
3. B (or anyone who sees the tag) taps the link → starts their own transfer
   → Their session records the referrer (A)
4. B's transfer settles (receiver paid out)
   → A gets $2 credit (referral reward)
   → B gets $2 credit (welcome reward)
5. B is now a sender with their own referral tag → loop repeats
```

### Referral codes

- Every Telegram user gets a personal referral code on first interaction: `REF-` + 6 random bytes hex.
- Stored on the user's session / a new `referrals` table.
- Shared via: claim code URL (`?ref=REF-XXXX`), Telegram deep link (`t.me/settleysendbot?start=ref_REF-XXXX`), landing page CTA.

### Credit mechanics

- Credit is **fee credit**, not withdrawable cash. It can only offset future send fees.
- Since the fee is already <$0.01, $2 credit effectively covers hundreds of sends — but the *perceived* value ("$2 off!") is what drives adoption.
- Credit is applied automatically on the next send — no manual redemption.
- Credit expires after 90 days (prevents stale liability).

### Fraud prevention

- Credit granted only on **settled** send (real money moved end-to-end).
- Referrer and referee must be **different Telegram accounts** (chat_id check).
- One referral per new user (can't refer the same person twice).
- Soft cap at 10 full-credit referrals discourages farm accounts.
- All grants logged with timestamp + both chat_ids for audit.

## Data model

### New table: `referrals`

| Column | Type | Notes |
|---|---|---|
| `code` | TEXT PK | `REF-XXXXXX` — the referrer's personal code |
| `telegram_chat_id` | BIGINT | The user who owns this code |
| `created_at` | TIMESTAMPTZ | |

### New table: `referral_events`

| Column | Type | Notes |
|---|---|---|
| `id` | BIGSERIAL PK | |
| `referrer_code` | TEXT | The REF- code that was used |
| `referred_chat_id` | BIGINT | The new user who was referred |
| `status` | TEXT | `pending` → `completed` → `credited` |
| `settled_claim_code` | TEXT | The claim that triggered the credit (nullable until settled) |
| `credit_granted_referrer` | NUMERIC | Amount credited to referrer (nullable) |
| `credit_granted_referred` | NUMERIC | Amount credited to new user (nullable) |
| `created_at` | TIMESTAMPTZ | |
| `settled_at` | TIMESTAMPTZ | Nullable |

### Credit storage

Credit balances stored on the **session** or a lightweight `user_credits` table:

| Column | Type | Notes |
|---|---|---|
| `telegram_chat_id` | BIGINT PK | |
| `credit_usd` | NUMERIC(14,4) | Available credit balance |
| `total_earned_usd` | NUMERIC(14,4) | Lifetime (for display) |
| `referral_count` | INT | Completed referrals (for cap logic) |
| `updated_at` | TIMESTAMPTZ | |

## Integration points

### 1. Bot start (`/start ref_REF-XXXX`)
- Parse the ref code from the start payload.
- Create a `referral_events` row: `status: pending`, `referred_chat_id: <new user>`, `referrer_code: <code>`.
- If the referrer code doesn't exist or matches the user's own code → silently ignore (no error to user).

### 2. Claim code delivery (receiver gets the code)
- The claim code message includes a referral line: *"Want to send money this easily? Your friend gets $2 and so do you."*
- The shareable link includes `?ref=SENDER_REF_CODE`.

### 3. On settle (Switch webhook or wallet payout confirmed)
- Check if the sender (who funded this claim) has a `pending` referral event.
- If yes and it's their first settled send:
  - Grant $2 credit to the referrer (or $1 if past soft cap).
  - Grant $2 credit to the new user.
  - Mark event `completed` → `credited`.
  - DM both parties: *"You've got $2 credit!"*

### 4. On new send (quote step)
- Check user's credit balance.
- If balance > 0: *"You have $X credit — this send is free."* Apply automatically.

### 5. Landing page
- New section: *"Get $2 when you send."* with the referral explanation.
- The Telegram CTA includes the ref param: `t.me/settleysendbot?start=ref_REF-DEMO`.

## Messaging (plain & human, matching the landing voice)

- **Claim code message (to receiver):** "Here's your claim code: STL-XXXX. Want to send money this easily too? Get $2 off your first send →"
- **Referrer credit notification:** "Your friend just sent their first transfer with Settley. You've got $2 credit for your next send."
- **New user credit notification:** "Welcome! You've got $2 credit — your next send is on us."
- **On send with credit:** "You have $2.00 credit. This send is free."

## What is NOT changing
- The fee model, the scanner, the payout logic, the claim flow.
- Credit does NOT change the onchain payment amount — it's a display/marketing-offset only. The sender still pays the real amount onchain; the "credit" is a conceptual reward tracked in the DB.
- No cash withdrawal of credit. It's fee-offset only.

## Out of scope
- Tiered referrals (referrer-of-referrer chains).
- Referral analytics dashboard (follow-up).
- Landing page share widgets (follow-up).

## Files

| File | Change |
|---|---|
| `supabase/migrations/...referrals.sql` | NEW — referrals + referral_events + user_credits tables |
| `src/state.ts` | Referral CRUD, credit grant/check functions |
| `src/index.ts` | Parse ref on start, grant on settle, apply on quote, messaging |
| `public/index.html` | Referral CTA section |
| `public/trust.html` | (no change — credit is fee-offset, not a deposit) |
