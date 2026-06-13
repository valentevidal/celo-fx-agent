# SettleySend — Product Requirements Document

> **Status:** Draft v0.1  
> **Date:** 2025-06  
> **Authors:** Temisan Gerrard Agbajoh, Naro Omo-Osagie  
> **Source of truth:** The animated demo on the landing page (`public/index.html`)

---

## 1. Product Summary

**SettleySend** is a Telegram bot that lets anyone send stablecoins (USDT/USDC) to family abroad. The sender pays on any supported chain — Celo, Arbitrum, Base, or Solana. The recipient picks how they get paid — bank account, OPay-style account, airtime, virtual card, or crypto wallet — no app install on their end.

**One-line pitch:** Send dollars. They pick how to get paid.

**Bot username:** `@FxCeloBot` on Telegram (`t.me/FxCeloBot`)  
**Display name in chat:** SettleySend

---

## 2. Target Users

### Sender (primary)
- Diaspora workers, remote contractors, freelancers earning in USD/stablecoins
- Already has crypto (USDT/USDC) or a wallet
- Wants to send $10–$2,000 home quickly

### Receiver (secondary)
- Family or friends in receiving countries
- May not have crypto knowledge or a wallet
- Needs payout in local currency, airtime, or card

---

## 3. Core User Flows

### 3.1 Sender Flow

```
Sender opens t.me/FxCeloBot
  → Bot: "What do you need?"
  → Two buttons: [I want to send money] [I have a claim code]
  → Sender taps "I want to send money" (or types natural language)
  → Bot asks for details (amount, destination country)
  → Bot returns a live quote:
      You send: $50 USDT
      They get: ~78,500 NGN
      Rate: 1 USD = 1,570 NGN
      Fee: < $0.01 · escrow confirms in seconds
  → Bot sends a payment link:
      pay.settleysend.com/STL-8F29
      (expires in 5 minutes)
  → Sender opens the payment page → picks a chain (Celo / Arbitrum / Base / Solana) → connect wallet or send to address
  → Page shows: "Waiting for payment…" → "Payment received!"
  → Bot confirms: "$50 USDT received! Your claim code is ready."
```

### 3.2 Delivery Flow (Sender chooses how to send the code)

```
Bot: "Payment confirmed! Your claim code is: STL-8F29"
Bot: "How would you like to deliver it to the recipient?"
Options:
  [Email to recipient]    → Bot sends email with claim link
  [Send Telegram link]    → Bot sends a Telegram deep link to recipient
  [Copy code]             → Bot shows code for manual sharing
```

Claim codes use the prefix `STL-` followed by 4 hex characters (e.g., `STL-8F29`).

### 3.3 Receiver Flow

```
Receiver opens t.me/FxCeloBot (via Telegram link, email, or shared code)
  → Bot: "What do you need?"
  → Two buttons: [I want to send money] [I have a claim code]
  → Receiver taps "I have a claim code"
  → Bot asks for the code
  → Receiver types: /claim STL-8F29 (or pastes the code)
  → Bot shows:
      $50 waiting for you in Nigeria (NGN).
      You get: ~78,500 NGN
      Rate: 1 USD = 1,570 NGN
      Status: Funds locked onchain
  → Bot: "How would you like to receive your funds?"
```

### 3.4 Payout Selection (Receiver picks)

Four payout rails, shown as a grid:

| Rail | Description | Example |
|------|-------------|---------|
| **Bank account** | Local currency to any bank | GTBank · Adaeze Okafor · 0123456789 |
| **Airtime & data** | Phone top-up | +234 812 345 6789 |
| **Virtual card** | Spend online | Visa prepaid, instant |
| **Crypto wallet** | USDT, USDC, local stable | 0x... wallet address |

Receiver selects one → enters details → bot confirms payout → "Paid!" screen.

### 3.5 Settlement Confirmation

```
Bot shows:
  ✓ Paid!
  $50 → ~78,500 NGN
  GTBank · Adaeze Okafor · ****6789
  Payout confirmed by provider
```

---

## 4. Feature Requirements

### 4.1 Telegram Bot (MVP)

#### Sender-side features
- **Dual entry point:** Bot greets with two buttons — "I want to send money" / "I have a claim code"
- **Natural language parsing:** User can type "Send $50 to Mum in Lagos" and bot extracts amount + destination
- **Live quote:** Onchain or provider-backed rate, shown with fees and payout expectations
- **Payment link generation:** Unique URL (`pay.settleysend.com/<code>`) with 5-minute countdown
- **Payment page:** Web page with chain selector (Celo / Arbitrum / Base / Solana) where sender connects wallet or copies deposit address
- **Multi-chain payment detection:** Bot detects incoming USDT/USDC on any supported chain to the chain-specific escrow address
- **Claim code generation:** Prefix `STL-` + 4 hex chars, generated after payment confirmed

#### Delivery features
- **Telegram link delivery:** Bot sends a Telegram deep link to the recipient
- **Email delivery:** Bot sends claim code via email to recipient
- **Copy code:** Bot displays code for manual sharing

#### Receiver-side features
- **Claim entry:** `/claim STL-8F29` or button-triggered flow
- **Quote display:** Shows amount, rate, and "Funds locked onchain" status
- **Payout rail selection:** 4-option grid (bank, airtime, virtual card, crypto wallet)
- **Payout execution:** Dispatch to the selected payout provider and mark the claim paid only after provider confirmation

#### Cross-cutting
- **Multi-language greeting:** Bot detects language and responds in kind
- **Session management:** Track conversation state per chat
- **Error handling:** Invalid codes, expired links, payment failures

### 4.2 Payment Page (Web)

A standalone web page at `pay.settleysend.com/<code>` (or `DAPP_URL/pay.html?...`) that:
- Shows the transfer amount and countdown timer (5 minutes)
- Offers a **chain selector** so the sender picks which network to pay on:
  - **Celo** — USDT, USDC, or cUSD
  - **Arbitrum** — USDT or USDC
  - **Base** — USDC
  - **Solana** — USDT or USDC (via Solana Pay or manual transfer)
- Two payment methods per chain: **Connect wallet** or **Send to address**
- Connects to any EIP-1193 wallet (MetaMask, MiniPay, Coinbase Wallet, etc.) for EVM chains; Phantom/Solflare for Solana
- Shows the escrow/deposit address for the selected chain
- Shows real-time payment status: spinner → "Waiting for payment…" → "Payment received!"
- Auto-notifies the bot when payment lands (or bot polls for it)

### 4.3 Onchain Infrastructure

- **Multi-chain escrow wallets:** Bot holds a dedicated deposit address on each supported chain. All incoming payments land in the chain-specific escrow wallet.
  | Chain | Escrow type | Tokens accepted |
  |-------|-------------|-----------------|
  | **Celo** | EOA or Safe | USDT, USDC, cUSD |
  | **Arbitrum** | EOA or Safe | USDT, USDC |
  | **Base** | EOA or Safe | USDC |
  | **Solana** | Keypair | USDT, USDC |
- **Payment verification:** Bot monitors Transfer events (EVM) and SPL token transfers (Solana) to each escrow address
- **Fund forwarding:** Non-Celo funds are bridged to Celo only when a Celo/Mento settlement path is required. Provider-direct paths can settle from supported stablecoin inventory without forcing every payment through Celo.
- **Settlement:** After claim + payout selection, bot either executes an onchain transfer/swap or submits a provider payout request, depending on the selected rail.

### 4.4 Payout Rails (MVP)

Each rail has a provider integration point:

| Rail | Provider Type | MVP Status |
|------|---------------|------------|
| Bank account / OPay-style account | Stablecoin-to-local payout partner such as Partna, Yellow Card, or HoneyCoin | Simulated in demo |
| Airtime & data | Airtime / gift-card API such as Bitrefill, Reloadly, or Cryptorefills | Simulated in demo |
| Virtual card | Virtual card issuer such as Yativo, Bridge + Stripe Issuing, Rain, or Bridgecard Africa | Simulated in demo |
| Crypto wallet | Onchain transfer (direct) | Functional |

---

## 5. Technical Architecture

### 5.1 Stack

| Component | Technology |
|-----------|------------|
| Bot runtime | Node.js + Telegraf (TypeScript via tsx) |
| EVM chain reads | viem (Celo, Arbitrum, Base) |
| Solana chain reads | @solana/web3.js + SPL token library |
| FX quotes | Mento Broker (Celo) |
| Bridging | Across (Arbitrum/Base → Celo), Wormhole or Mayan (Solana → Celo) |
| LLM intent | OpenAI-compatible endpoint (z.ai / GLM) |
| Hosting | Fly.io (single machine, webhook mode) |
| Payment page | Static HTML + viem (EVM) + @solana/web3.js (Solana) |
| State | In-memory (sessions + claims) → migrate to SQLite |

### 5.2 Data Model

```typescript
interface Claim {
  id: string;              // unique ID
  code: string;            // STL-8F29 (display code)
  senderChatId: number;    // Telegram chat ID of sender
  amountUsd: number;       // amount sender sent
  sourceChain: 'celo' | 'arbitrum' | 'base' | 'solana';  // chain sender paid on
  sourceToken: string;     // USDT, USDC, cUSD
  sourceTxHash: string;    // onchain tx hash of incoming payment
  currency: string;        // destination currency code (NGN, KES, etc.)
  country: string;         // destination country
  status: 'pending'        // waiting for payment
           | 'funded'      // payment received, code generated
           | 'bridging'    // funds being moved to Celo (non-Celo chains only)
           | 'delivering'  // code being sent to recipient
           | 'claimed'     // recipient entered code
           | 'paying'      // payout in progress
           | 'settled'     // complete
           | 'expired';    // payment link timed out
  paymentLink: string;     // URL to payment page
  createdAt: number;       // timestamp
  expiresAt: number;       // 5 min after creation
  payoutMethod?: 'bank' | 'airtime' | 'card' | 'wallet';
  payoutDetails?: Record<string, string>; // bank info, phone, wallet addr
}

interface Session {
  stage: Stage;
  language?: string;
  role: 'sender' | 'receiver';
  selectedChain?: 'celo' | 'arbitrum' | 'base' | 'solana';
  pendingClaimCode?: string;
  // ... quote data, amount, currency, etc.
}
```

### 5.3 API Surface

```
POST /webhook          — Telegram bot webhook
GET  /healthz          — Health check
GET  /pay?code=STL-XXX — Payment page (static HTML)
POST /api/payment       — Payment confirmation callback (from payment page)
```

---

## 6. Chain & Token Decisions

SettleySend accepts stablecoins on four chains. Celo + Mento is the preferred settlement path for local stable swaps, but the MVP should not force every payment through Celo if a payout partner can accept stablecoin inventory directly and deliver NGN, airtime, or card value.

### 6.1 Supported chains

| Chain | Type | Tokens accepted | Why |
|-------|------|-----------------|-----|
| **Celo** | EVM | USDT, USDC, cUSD | Primary settlement chain. Mento FX lives here. Native local stablecoins (cNGN, cKES, cGHS, etc.) |
| **Arbitrum** | EVM | USDT, USDC | High liquidity, low fees. Popular with DeFi users. Bridge to Celo via Across. |
| **Base** | EVM | USDC | Coinbase ecosystem. Growing stablecoin adoption. Bridge to Celo via Across. |
| **Solana** | SVM | USDT, USDC | Fast finality, sub-cent fees. Bridge to Celo via Wormhole or Mayan. |

### 6.2 Escrow wallets

Each chain has a dedicated escrow wallet controlled by the bot:

| Chain | Address format | Key management |
|-------|---------------|----------------|
| Celo | `0x...` (EOA) | Private key in env var (→ HSM later) |
| Arbitrum | `0x...` (EOA, same key as Celo for EVM chains) | Shared EVM key |
| Base | `0x...` (EOA, same key as Celo) | Shared EVM key |
| Solana | `...` (Ed25519 Keypair) | Private key in env var |

All EVM chains share the same private key (same address on each chain). Solana uses a separate keypair.

### 6.3 Fund flow

```
Sender pays on any supported chain
  → Bot detects incoming transfer to escrow address
  → Mark claim as 'funded'
  → If receiver chooses wallet: execute onchain transfer
  → If receiver chooses bank / airtime / card: submit payout to provider
  → If provider requires local stable inventory: bridge/swap to the required chain/token
  → Mark claim settled only after provider or onchain confirmation
```

Bridging is asynchronous and rail-specific. The bot should not mark a claim as `settled` until the payout provider or destination chain confirms delivery.

### 6.4 Supported destination currencies (via Mento on Celo)

Kenya (KES), Nigeria (NGN), Ghana (GHS), South Africa (ZAR), West Africa (XOF), Colombia (COP), Brazil (BRL), Eurozone (EUR), Australia (AUD), Canada (CAD), Philippines (PHP)

---

## 7. Claim Code System

- **Format:** `STL-` + 4 hex characters (e.g., `STL-8F29`, `STL-A3F1`)
- **Lifecycle:** Generated → delivered to sender → shared with recipient → claimed → settled
- **Expiry:** Payment link expires in 5 minutes. Claim codes do not expire.
- **Uniqueness:** Checked against active claims map before issuing

---

## 8. Edge Cases & Error Handling

| Scenario | Expected Behavior |
|----------|-------------------|
| Payment link expires (> 5 min) | Bot notifies sender, offers to regenerate |
| Duplicate claim code | Regenerate until unique |
| Invalid claim code entered | "Invalid or already claimed code" |
| Partial payment (wrong amount) | Bot rejects, asks sender to send exact amount |
| Double-claim attempt | Second claim rejected, "already claimed" |
| Unsupported currency | Bot lists supported countries |
| Amount exceeds $2,000 cap | "I can help with amounts between $1 and $2,000" |
| Wallet not connected on payment page | Prompt to connect before proceeding |
| Network congestion | Show "settling…" with retry logic |
| Recipient in different country than expected | Allow claim from any location |
| Bridge transaction fails (Arb/Base/Sol → Celo) | Bot retries with fallback route; if both fail, bot notifies sender and refunds to original chain |
| Wrong token sent to escrow (e.g., random ERC-20) | Bot ignores non-USDT/USDC transfers; funds recoverable manually |

---

## 9. Out of Scope (v0.1)

- KYC/AML enforcement (policy exists at `docs/kyc-aml-policy.md` but not automated yet)
- Recurring/scheduled sends
- Multi-send (batch)
- In-bot wallet creation
- Mobile app
- Fiat on-ramp (sender must already have stablecoins)
- Real bank/airtime/card payout integrations (simulated for MVP)

---

## 10. Success Metrics

| Metric | Target |
|--------|--------|
| Time from "send" to "paid" | < 3 minutes (sender side) |
| Time from claim to settlement | < 60 seconds |
| Payment page conversion | > 80% of opened links result in payment |
| Claim rate | > 90% of funded transfers are claimed within 24h |
| Bot uptime | 99.5% |

---

## 11. Milestones

### M1 — Working sender flow (this build)
- [ ] Dual entry point (Send / Claim buttons)
- [ ] Natural language intent parsing
- [ ] Live Mento quote generation
- [ ] Payment link + web payment page with countdown
- [ ] Chain selector on payment page (Celo / Arbitrum / Base / Solana)
- [ ] Escrow wallets deployed on all four chains
- [ ] Multi-chain payment detection (EVM Transfer events + Solana SPL transfers)
- [ ] Bridging: non-Celo funds → Celo (Across for EVM, Wormhole/Mayan for Solana)
- [ ] Claim code generation (STL-XXXX)
- [ ] Delivery method selection (Email / Telegram / Copy)

### M2 — Working receiver flow
- [ ] Claim code entry + validation
- [ ] Payout rail selection (bank / airtime / card / wallet)
- [ ] Crypto wallet payout (functional onchain)
- [ ] Bank/airtime/card (simulated with confirmation UI)

### M3 — Production hardening
- [ ] Persistent state (SQLite via Turso or local)
- [ ] Real payout provider integrations
- [ ] KYC tier enforcement
- [ ] Monitoring + alerting
- [ ] Rate limiting + abuse prevention
- [ ] Bridge reliability (fallback routes, retry logic)
