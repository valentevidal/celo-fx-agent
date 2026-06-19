# Landing page fintech completeness — design

> Brainstorming output · 2026-06-17 · branch `feat/landing-rhythm-redesign`
> Priority order confirmed with founder: **convert senders → help both sides → look legit** (legitimacy mandatory, sequenced last).

## Problem

As a cross-border remittance product, the landing page converts well but is missing what fintech users (and partners/regulators/investors) expect:

1. **No way to see a quote** — the #1 remittance conversion lever (Wise's hero *is* a calculator). A `<$0.01` stat exists but no estimator.
2. **Sender-only** — receivers landing with a `STL-` code have no door.
3. **No FAQ** for the 5 questions every sender asks.
4. **Payout speed unstated** — "when does it arrive, and what happens to unclaimed funds."
5. **Compliance posture invisible on the landing** — 11 policy sections exist in `legal.html` but none surface on the landing beyond one footer link.
6. **Monolithic legal page** — footer links (`#terms`, `#privacy`, …) all resolve to one wall of text. Fintech users expect separable, deep-linkable docs. The page has **no brand logo** and reads like a template.
7. **"Trust & Safety" is weak** — good *compliance* copy, but it does not foreground *how money is protected*. Settley has real protections (onchain escrow, 5-min expiry, exact-amount match, tx-hash reuse protection) that are stronger than most apps' claims yet invisible.

## Decisions (all confirmed)

| # | Decision | Choice |
|---|---|---|
| 1 | Approach | **Full face** — estimator + help + legitimacy |
| 2 | Estimator rate source | **Shared `/api/rates` endpoint + page-embedded static fallback** |
| 3 | Receiver claim door | **Dual CTA in hero** |
| 4 | Legitimacy surface | **5-card band** deep-linking to legal anchors |
| 5 | Strong security story | **Dedicated `trust.html`** |

## Design

### Section 1 — Send estimator (conversion)

**Location:** directly below the corridor marquee, before "How your money moves."

**Inputs:** amount (USD, mono/tabular) + receive corridor (dropdown of 11, with flags).

**Output:**
- You send: `$50.00`
- Fee: `< $0.01` (truthful, hardcoded — the anchor)
- They receive (illustrative): `~78,500 NGN`
- Disclaimer: `Illustrative rate — confirmed before you pay in Telegram`
- Note: `No fees for the receiver`

**Rate sourcing (what scales):**
- New endpoint `GET /api/rates` returns the 11 corridor rates as `{ code, country, rate }[]`, calling the **existing** `estimateUsdRate` / corridor logic (`src/index.ts` staticFallbackRates + `src/corridors.ts` CURRENCIES). Single source of truth shared with the bot.
- Landing fetches `/api/rates` with a 3s timeout. On success → live-ish rates. On failure/timeout → embedded static copy of `staticFallbackRates` (NGN 1360, KES 129, GHS 11.1, ZAR 16.2, XOF 566, COP 3500, BRL 5.08, EUR 0.86, AUD 1.42, CAD 1.4, PHP 60.8).
- Honest label persists either way — even a live landing rate is not the locked quote (that happens in the bot).

**Visual:** white card, concentric radii, Inter + mono, forest-green receive amount. Sibling of the demo card, not a foreign widget.

### Section 2 — Help

**2a. Receiver claim door (dual CTA in hero).**
Two buttons near the top of the hero: "I'm sending money" (default, existing Telegram send link) / "I have a claim code" (routes to `https://t.me/settleysendbot?start=claim`). Serves the receiver conversion path currently lost.

**2b. FAQ** (after payout rails, before CTA). Five questions, drawn from real policies:
- Do I need a crypto wallet to send? → **Yes, for now.** You pay with USDT or USDC from an EVM wallet on Celo, Arbitrum, or Base. Bank-funded sending is coming soon.
- Does my recipient need crypto? → No. They choose how to receive — bank account (where supported) or crypto wallet.
- What if they don't claim? → Held safely onchain until claimed; reconcile from Telegram.
- Can I cancel? → Until payout, from Telegram.
- What if I send the wrong amount? → Return to Telegram for reconciliation.
Format: stacked Q/A, Inter, card language, no jargon.

**2c. Payout speed on rail cards.** One line each: wallet = "seconds, anywhere"; bank = "minutes to hours, corridor-dependent." Kills the ambiguity.

### Section 3 — Legitimacy

**3a. Legitimacy band** (between stats and CTA). Five compact cards, each = line icon + short label + one line, deep-linking to the relevant `legal.html` anchor:
- AML & sanctions screening → `legal.html#aml-cft` / `#sanctions`
- KYC on onboarding → `legal.html#kyc-cdd`
- Regulatory status & licenses → `legal.html#licenses`
- Transparent fees & FX → `legal.html#fees-fx`
- Complaints & error resolution → `legal.html#complaints`

**3b. Dedicated `trust.html` — "How your money is protected."** The strong security page. Leads with concrete protections pulled from real source/`design.md`:
- **Held safely onchain** until claimed — no middleman holds your funds (escrow/settlement model).
- **Onchain-verified** — every payment trackable on the blockchain; explorer links in the bot.
- **5-minute payment link expiry** — links can't be reused or left open.
- **Exact-amount matching** — only the precise amount confirms; mismatches route to reconciliation.
- **tx-hash reuse protection** — a confirmed payment can't be double-claimed.
- **Receiver chooses payout** — funds only move when the recipient acts.
Matches the `index.html`/`pay.html` design system (Inter + mono, forest-green, card language, concentric radii). Footer "Trust & Safety" links here.

### Change A — Split + scope legal destinations
- `legal.html` stays as the long-form legal index (do not break existing links).
- Footer + legitimacy band links resolve to **distinct, scoped anchors** so each topic lands at its focused section, not a wall of text.

### Change B — Brand on every page
- Add the Settley logo + wordmark to `legal.html` and `trust.html` headers (pay.html already has it). Reuse the `pay-header` pattern (logo left, contextual element right). Consistent brand presence across all product surfaces.

### Change C — Footer rebuilt with make-interfaces-feel-better principles
The footer link list becomes proper tappable controls:
- Grouped visually: **Product / Legal / Support**.
- Hit area ≥ 40px (skill #16), optical alignment (#2), scale(0.96) on press (#12), focus-visible outlines.
- `transition-property` specific (#14), no `transition: all`.
- Each link → its scoped target (Trust → `trust.html`, Terms → `legal.html#terms`, Privacy → `legal.html#privacy`, etc.), not all to the same monolithic page.

## What is NOT changing
- Brand colors, type stack (Inter + SF Mono; Georgia reserved for big landing headlines), copy voice.
- The 6-scene demo animation, the corridor marquee, the network logos, the route diagram, the stats.
- The bot, the payout logic, the rate source of truth.
- Never claim licenses/regulation we don't have — the existing `legal.html#licenses` honesty ("do not interpret as licensed/regulated…") is preserved and linked.

## Honesty guardrails (non-negotiable)
- Estimator receive amount is always labeled illustrative; fee is always the truthful anchor.
- Legitimacy band describes policies that exist; it does not claim approvals we lack.
- `trust.html` describes protections the code actually enforces, verified against `src/`.

## Out of scope (YAGNI)
- No live FX websocket, no account/dashboard on the landing, no blog, no comparison tables vs competitors.
- No moving the footer to a SPA router — static anchors only.

## Files touched (implementation outline)
- `public/index.html` — estimator, dual CTA, FAQ, rail speed lines, legitimacy band, rebuilt footer.
- `public/trust.html` — new.
- `public/legal.html` — brand header; anchor scoping verified.
- `src/index.ts` — new `GET /api/rates` route (reuses existing rate logic).
- `docs/plans/2026-06-17-landing-fintech-completeness-design.md` — this doc.

## Next step
Transition to `writing-plans` to produce the implementation plan.
