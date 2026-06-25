# 🌍 Settley FX Settlement Agent

> **Autonomous, conversational onchain routing for cross-border stablecoin payments.**
> Built for the **Celo Onchain Agents Hackathon** | [View on Agentscan](https://agentscan.info/agents/b8b95711-384a-4684-8c46-247dd39768df)

## 🚀 The Problem
Cross-border remittances are plagued by high fees, slow settlement, and complex DeFi UIs that exclude non-technical users (like diaspora workers sending money home). Users shouldn't need to understand "slippage," "routing," or "calldata" to send money to their families.

## 💡 The Solution
The **Settley FX Settlement Agent** is a Telegram-based AI assistant that abstracts away crypto complexity. It uses an **LLM** to understand natural-language intent, shows a clear FX estimate, and creates a Base USDC payment link.

It is designed to be **mom-friendly**: zero crypto jargon, forgiving conversational input, and clear, step-by-step guidance. Settley Send holds incoming stablecoins in its settlement wallet until the receiver chooses a supported payout rail.

**Live today:** Base USDC funding, NGN bank payout through Switch when configured, and EVM wallet payout. Solana, additional chains/tokens, and more payout corridors are planned.

## ✨ Key Features
- 🧠 **Pluggable LLM Intent**: Parses flexible natural language (*"Send 50 dollars to my mom in Nigeria"*) into structured actions via any OpenAI-compatible endpoint — z.ai/GLM by default, or a local Ollama model. Defensive JSON parsing handles reasoning-model output.
- 📊 **FX Estimates**: Uses a no-key FX API with static fallbacks so the sender sees the expected local amount before paying.
- 🛡️ **Payment Safety**: Enforces exact stablecoin payment matching, link expiry, tx-hash reuse protection, and a configurable `MAX_USD` safety cap.
- ⛓️ **Stablecoin Funding**: The payment page (`public/pay.html`) accepts Base USDC today and confirms deposits against the settlement wallet. Additional rails are enabled only after the scanner, recovery path, and secrets are configured.
- 💬 **Stateful Conversation**: Per-chat sessions collect amount → confirmation → payout details, with `/cancel` and graceful unsupported-corridor handling.

## 🏗️ Architecture

```text
[User in Telegram]
       │ "Send 50 dollars to my mom in Nigeria"
       ▼
[Telegraf Bot] ──► [LLM intent: z.ai/GLM] ──► {amount: 50, toCurrency: NGN}
       │
       ▼
[FX estimate] ──► expected local payout amount
       │
       ▼
[Confirm + recipient 0x address]  (per-chat session)
       │
       ▼
[Payment page: pay.html] ──► Base USDC transfer to settlement wallet ──► claim code
   (receiver later chooses bank or wallet payout)
```

## 🛠️ Tech Stack
- **Runtime**: Node.js, TypeScript (`tsx`)
- **Bot Framework**: `telegraf`
- **AI/LLM**: Any OpenAI-compatible endpoint (z.ai `glm-5.1` by default; local Ollama supported)
- **Web3**: `viem` for EVM reads and settlement wallet transfers
- **Payouts**: Switch bank payout integration plus direct wallet payout
- **Supported Funding Rail**: Base USDC live today; Solana and additional rails planned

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
- **Track 1: Best Agent on Celo** – Genuine AI utility (LLM intent parsing) combined with real, verifiable stablecoin funding and payout execution, not mock responses.
- **Track 2: Most Onchain Transactions** – The frictionless Telegram + MiniPay flow is built for high-volume, repeatable micro-remittances.
- **ERC-8004 Compliance** – Registered on the ERC-8004 Identity Registry.
  🔗 **Agentscan Profile**: https://agentscan.info/agents/b8b95711-384a-4684-8c46-247dd39768df
  🪙 **Token ID**: `9224`

## 🔭 Known follow-ups
- Recipient is collected as a `0x` address; phone-number → address resolution (MiniPay SocialConnect / ODIS) is the natural next step.
- Additional payout providers and corridors can be added behind the same claim-code flow.

## 📜 License
MIT License – feel free to fork, adapt, and build upon this for your own remittance or agentic commerce projects.
