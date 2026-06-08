# 🌍 Settley FX Settlement Agent

> **Autonomous, conversational onchain routing for cross-border stablecoin payments.**  
> Built for the **Celo Onchain Agents Hackathon** | [View on Agentscan](https://agentscan.info/agents/b8b95711-384a-4684-8c46-247dd39768df)

## 🚀 The Problem
Cross-border remittances are plagued by high fees, slow settlement, and complex DeFi UIs that exclude non-technical users (like diaspora workers sending money home). Users shouldn't need to understand "slippage," "routing," or "calldata" to send money to their families.

## 💡 The Solution
The **Settley FX Settlement Agent** is a Telegram-based AI assistant that abstracts away all DeFi complexity. It uses a **local LLM** to understand natural language intent, fetches real-time rates from **Ubeswap**, and generates secure, signable onchain transactions via **viem**. 

It is designed to be **mom-friendly**: zero crypto jargon, forgiving conversational input, and clear, step-by-step guidance. The bot *never* holds user funds; it acts purely as a non-custodial intent router.

## ✨ Key Features
- 🧠 **Local-First LLM Intent**: Uses Ollama (e.g., `qwen2.5` or `llama3.2`) to parse flexible, natural language requests (e.g., *"Send 50 dollars to Kenya"*) into structured onchain actions. No external API keys required.
- 📊 **Real-Time DEX Aggregation**: Queries the Ubeswap V3 API for live, accurate exchange rates and gas estimates.
- ⛓️ **Deterministic Onchain Execution**: Uses `viem` to encode real `swapExactTokensForTokens` calldata, ensuring transparent, verifiable onchain activity.
- 📱 **Mobile-Native Handoff**: Generates MiniPay-compatible `ce://` deep links for seamless wallet approval on mobile devices.
- 🔄 **Proactive UX**: Offers market insights on startup and gentle, guided help flows for users who need assistance.
- 🛡️ **Self-Healing Uptime**: Managed via `pm2` to guarantee 24/7 availability for the hackathon demo and beyond.

## 🏗️ Architecture

```text
[User in Telegram] 
       │ (Natural Language: "Send 50 USD to Kenya")
       ▼
[Telegraf Bot] ────► [Local Ollama LLM] (Extracts: {amount: 50, from: USD, to: KES})
       │
       ▼
[Ubeswap V3 API] ◄── (Fetches live quote & route)
       │
       ▼
[viem Transaction Builder] (Encodes real swapExactTokensForTokens calldata)
       │
       ▼
[MiniPay / WalletConnect] (User signs & approves directly on their device)
```

## 🛠️ Tech Stack
- **Runtime**: Node.js, TypeScript (`tsx`)
- **Bot Framework**: `telegraf`
- **AI/LLM**: Local Ollama (`qwen2.5:7b` or `llama3.2`) via OpenAI-compatible local endpoint
- **Web3**: `viem` (for deterministic calldata encoding)
- **Process Management**: `pm2` (for automated self-healing)
- **Target Network**: Celo Mainnet

## 🚀 Quick Start

### Prerequisites
- Node.js (v18+)
- [Ollama](https://ollama.com/) installed and running locally (with `qwen2.5:7b` or `llama3.2` pulled)
- A Telegram Bot Token (from [@BotFather](https://t.me/BotFather))

### Installation
```bash
# 1. Clone the repository
git clone https://github.com/temisangerrard/celo-fx-agent.git
cd celo-fx-agent

# 2. Install dependencies
npm install

# 3. Set up environment variables
cp .env.example .env
# Edit .env and add your TELEGRAM_BOT_TOKEN
# (Optional) Set OLLAMA_MODEL=llama3.2 if preferred

# 4. Start the bot
npm start
```

### Production Deployment (Self-Healing)
```bash
# Install pm2 globally if not already installed
npm install -g pm2

# Start the bot with pm2
pm2 start npm --name celo-fx-agent -- start

# Save the pm2 process list
pm2 save
pm2 startup
```

## 🏆 Hackathon Alignment
- **Track 1: Best Agent on Celo** – Demonstrates genuine AI utility (local LLM intent parsing) combined with real, verifiable onchain execution (`viem` calldata), not just mock responses.
- **Track 2: Most Onchain Transactions** – The frictionless Telegram + MiniPay flow is explicitly designed for high-volume, repeatable micro-transactions (remittances), driving genuine onchain volume.
- **ERC-8004 Compliance** – Fully registered on the ERC-8004 Identity Registry.  
  🔗 **Agentscan Profile**: https://agentscan.info/agents/b8b95711-384a-4684-8c46-247dd39768df  
  🪙 **Token ID**: `9224`

## 📜 License
MIT License – feel free to fork, adapt, and build upon this for your own remittance or agentic commerce projects.