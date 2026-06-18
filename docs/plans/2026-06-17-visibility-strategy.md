# Visibility strategy — sharing-first growth (pre-rewards)

> 2026-06-17 · Growth · branch TBD
> Goal: drive new users through visibility, not giveaways.
> Rewards program parked until volume justifies CAC.

## Why visibility first

You can't buy trust in remittance — and you shouldn't try to before you have visibility. The right play right now is to make every existing touchpoint a **sharing moment**, reach diaspora communities where they already are, and build search- discoverable corridor content. Once you have volume, the rewards program (referral credits) becomes worth the CAC. Until then, it's a giveaway with no leverage.

## Three levers, in order

### 1. Claim-code sharing (in-product, zero cost)

Every successful Settley send produces a **claim code** — a natural sharing moment between sender and receiver. Right now that code is delivered in Telegram with no sharing affordance. This is the #1 visibility miss.

**What to build:**
- The claim code message includes **share buttons**: "Send to recipient" (WhatsApp), "Copy link" (with `?ref=` tag), "Share in Telegram."
- The claim page (`/claim?code=STL-XXXX`) gets a **"Want to send money this easily?"** footer CTA — so a receiver who lands on the page to claim their money sees the product pitch at the moment of highest trust.
- The shared link includes a `ref` param so when a receiver (or anyone who sees the shared code) starts their own send, the original sender is attributed — even without cash rewards, this tracks your viral coefficient.

**Why it works:** Zero acquisition cost. Every successful transfer becomes a product impression for the receiver AND anyone they share the code with. The sharing happens at the moment of peak trust (money just arrived).

### 2. Corridor landing pages (SEO, 3-6 month compounding play)

"Send money to Nigeria," "USDC to NGN," "cheapest way to send to Kenya" — these are real search queries with buyer intent. A corridor page per country captures that intent.

**What to build:**
- `/send-to-nigeria`, `/send-to-kenya`, etc. — one page per live corridor (11 total, start with top 3).
- Each page: live rate comparison vs Wise/Western Union/WorldRemit, the fee (<$0.01 vs their $3-8), settlement time (seconds vs days), and the Telegram CTA.
- This is the cheapest qualified traffic you'll ever get — it costs nothing but dev time, and it compounds for years.
- Rate comparison is your strongest weapon: you literally charge 1000× less than incumbents. Show it.

### 3. Video distribution (the asset you already have)

The product video is good, but raw reach without targeting = noise.

**What to do:**
- Post the vertical cut on LinkedIn with corridor-specific copy: "If you send money to Nigeria from London, you're probably paying £8+ in fees. Settley charges less than a penny."
- Post on Twitter/X with the crypto angle: "Stables aren't just for trading — they're the cheapest way to send money home."
- Cut a 15-second version for Reels/TikTok (the hook + CTA scenes only).
- Target specific diaspora communities: Nigerian professional groups on LinkedIn, crypto-remittance Twitter, Telegram diaspora groups.

## What I'll build now

**Lever 1 (claim-code sharing) is the immediate build** — it's in-product, zero-cost, and captures the trust moment. Specifically:

1. **Claim message gets share buttons** — WhatsApp, Telegram, Copy link (all with `?ref=` tracking).
2. **Claim page gets a "send money" footer CTA** — so receivers see the pitch when claiming.
3. **`ref` param tracking** — lightweight (session flag, no rewards yet), so when you DO turn on rewards later the attribution is already wired.

Levers 2 and 3 are content/distribution, not code — I'll spec them for you to execute.

## Parked for later

- **Rewards program** ($2 credit both sides) — design doc exists at `docs/plans/2026-06-17-referral-loop-design.md`. Build when weekly send volume justifies the CAC (~50+ sends/week as a rough threshold).
- **Paid ads** — not until the sharing mechanic and corridor pages are producing organic growth.

## Files (Lever 1 build)

| File | Change |
|---|---|
| `src/index.ts` | Claim code message gets share buttons; parse `ref_` from start payload; session stores referrer |
| `public/index.html` | Claim page footer CTA ("Want to send money this easily?") |
| `src/state.ts` | Lightweight referrer tracking on session (no rewards tables yet) |
