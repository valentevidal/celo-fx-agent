# 🌍 Settley FX Settlement Agent

> **Autonomous, conversational onchain routing for cross-border stablecoin payments.**
> Built for the **Celo Onchain Agents Hackathon** | [View on Agentscan](https://agentscan.info/agents/b8b95711-384a-4684-8c46-247dd39768df)

## 🚀 The Problem
Cross-border remittances are plagued by high fees, slow settlement, and complex DeFi UIs that exclude non-technical users (like diaspora workers sending money home). Users shouldn't need to understand "slippage," "routing," or "calldata" to send money to their families.

## 💡 The Solution
The **Settley FX Settlement Agent** is a Telegram-based AI assistant that abstracts away all DeFi complexity. It uses an **LLM** to understand natural-language intent, fetches **live onchain rates from Mento**, and hands off a **slippage-protected, non-custodial** transaction the user signs in their own wallet (MiniPay).

It is designed to be **mom-friendly**: zero crypto jargon, forgiving conversational input, and clear, step-by-step guidance. The bot *never* holds user funds; it acts purely as a non-custodial intent router.

**Supported corridors (11, all live):** Kenya (KES), Nigeria (NGN), Ghana (GHS), South Africa (ZAR), West Africa CFA (XOF), Colombia (COP), Brazil (BRL), Eurozone (EUR), Australia (AUD), Canada (CAD), Philippines (PHP) — every one a direct cUSD↔local pair on Mento, no multi-hop.

> **Live-verified:** `100 cUSD → 134,677 NGN @ 1346.77` · `12,807 KES @ 128.07` · `86.26 EUR @ 0.8626` — all quoted directly from the Mento Broker on Celo mainnet.

## ✨ Key Features
- 🧠 **Pluggable LLM Intent**: Parses flexible natural language (*"Send 50 dollars to my mom in Kenya"*) into structured actions via any OpenAI-compatible endpoint — z.ai/GLM by default, or a local Ollama model. Defensive JSON parsing handles reasoning-model output.
- 📊 **Live Onchain Quotes (Mento)**: Queries the **Mento Broker** directly via `viem` for real cUSD→local pricing across **11 currencies** (KES, NGN, GHS, ZAR, XOF, COP, BRL, EUR, AUD, CAD, PHP) — discovering each exchange at runtime and caching it. No third-party rate API to break.
- 🛡️ **Slippage Protection**: `amountOutMin` is derived from the live quote minus a configurable guard (`SLIPPAGE_BPS`, default 1%), plus a per-transfer `MAX_USD` safety cap.
- ⛓️ **Real Onchain Settlement**: A wallet page (`public/execute.html`) runs **approve → Mento `swapIn` → transfer to recipient** through the injected EIP-1193 provider, then surfaces **real tx hashes + Celoscan links**.
- 💬 **Stateful Conversation**: Per-chat sessions collect amount → confirmation → recipient address, with `/cancel` and graceful "Kenya only (for now)" handling.

## 🏗️ Architecture

```text
[User in Telegram]
       │ "Send 50 dollars to my mom in Kenya"
       ▼
[Telegraf Bot] ──► [LLM intent: z.ai/GLM] ──► {amount: 50, toCurrency: KES}
       │
       ▼
[Mento Broker via viem] ──► live quote cUSD→cKES + amountOutMin (slippage guard)
       │
       ▼
[Confirm + recipient 0x address]  (per-chat session)
       │
       ▼
[Wallet page: execute.html] ──► approve → swapIn → transfer ──► tx hashes + Celoscan
   (MiniPay / EIP-1193, user signs on device — bot never custodies funds)
```

## 🛠️ Tech Stack
- **Runtime**: Node.js, TypeScript (`tsx`)
- **Bot Framework**: `telegraf`
- **AI/LLM**: Any OpenAI-compatible endpoint (z.ai `glm-5.1` by default; local Ollama supported)
- **Web3**: `viem` (Mento Broker reads + calldata); `ethers` (in the browser wallet page, via CDN)
- **Liquidity**: **Mento** (cUSD ↔ cKES)
- **Target Network**: Celo Mainnet (chainId 42220)

## 🚀 Quick Start

### Prerequisites
- Node.js (v18+)
- A Telegram Bot Token (from [@BotFather](https://t.me/BotFather))
- An LLM API key for any OpenAI-compatible endpoint (e.g. z.ai), **or** a local Ollama install

### Installation
```bash
git clone https://github.com/temisangerrard/celo-fx-agent.git
cd celo-fx-agent
npm install

cp .env.example .env          # add TELEGRAM_BOT_TOKEN + OPENAI_API_KEY
npm run typecheck             # tsc --noEmit
npm start                     # launch the bot
npm run serve                 # serve public/ on :8080 (local testing)
```

Production is split: Cloudflare Pages serves `https://settleysend.com/pay`, and the Fly backend generates Telegram payment buttons pointing there. Set `DAPP_URL=https://settleysend.com` and `PAY_API_BASE_URL=https://celo-fx-agent.fly.dev` on Fly.

### Environment
| Var | Purpose |
|-----|---------|
| `TELEGRAM_BOT_TOKEN` | from @BotFather |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL` | LLM intent parsing |
| `CELO_RPC` | Celo RPC (default `https://forno.celo.org`) |
| `SLIPPAGE_BPS` | slippage guard, basis points (default 100 = 1%) |
| `MAX_USD` | per-transfer safety cap |
| `DAPP_URL` | public Cloudflare frontend origin used for payment links, e.g. `https://settleysend.com` |
| `PAY_API_BASE_URL` | optional absolute backend API URL embedded in pay links (recommended when frontend is on Cloudflare and backend is on Fly) |
| `API_CORS_ORIGIN` | allowed origin for cross-origin `/api/status` requests (set to `*` or your frontend origin) |
| `FX_API_URL` | optional no-key FX quote endpoint override; defaults to ExchangeRate-API open access |
| `SWITCH_SERVICE_KEY` | Switch service key for bank payout initiation; store as a secret, never commit it |
| `SWITCH_API_URL` | Switch API base URL; defaults to `https://api.onswitch.xyz` |
| `SWITCH_ASSET` | stablecoin asset id used for payout initiation; validated at runtime via `GET /asset` |
| `SWITCH_COUNTRY` | payout country code for Switch bank payouts; defaults to `NG` |
| `SWITCH_CURRENCY` | payout currency code for Switch bank payouts; defaults to `NGN` |
| `SWITCH_CHANNEL` | settlement channel for Switch payouts (e.g. `BANK`); defaults to `BANK` |

### Live-testing the swap
Open the generated `DAPP_URL/pay?...` link inside **MiniPay** (or any supported wallet browser). Quoting and the full bot flow work today without funds; only the final on-chain transfer needs a funded wallet.

### Production Deployment
Production deploy is split:
- Backend bot runtime deploys to Fly through GitHub Actions.
- Frontend (`public/`) deploys to Cloudflare Pages through Wrangler (`npm run cf:deploy:prod`).

See [docs/deployment.md](docs/deployment.md) for the deployment rule and required `FLY_API_TOKEN` GitHub secret.

## 🏆 Hackathon Alignment
- **Track 1: Best Agent on Celo** – Genuine AI utility (LLM intent parsing) combined with real, verifiable onchain execution (live Mento quotes + onchain settlement), not mock responses.
- **Track 2: Most Onchain Transactions** – The frictionless Telegram + MiniPay flow is built for high-volume, repeatable micro-remittances.
- **ERC-8004 Compliance** – Registered on the ERC-8004 Identity Registry.
  🔗 **Agentscan Profile**: https://agentscan.info/agents/b8b95711-384a-4684-8c46-247dd39768df
  🪙 **Token ID**: `9224`

## 🔭 Known follow-ups
- Recipient is collected as a `0x` address; phone-number → address resolution (MiniPay SocialConnect / ODIS) is the natural next step.
- Settlement delivers cKES to the recipient's wallet; a fiat cash-out (M-Pesa) off-ramp is out of scope for this build.

## 📜 License
MIT License – feel free to fork, adapt, and build upon this for your own remittance or agentic commerce projects.
