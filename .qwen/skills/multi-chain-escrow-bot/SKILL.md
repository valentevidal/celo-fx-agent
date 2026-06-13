---
name: multi-chain-escrow-bot
description: Build a multi-chain payment receiver bot that accepts stablecoins on multiple EVM chains + Solana using shared EVM escrow keys, raw RPC Solana scanning, and unified payment detection.
source: auto-skill
extracted_at: '2026-06-12T20:42:38.555Z'
---

# Multi-Chain Escrow Bot Architecture

When building a bot or service that needs to receive stablecoins (USDT/USDC) on multiple chains, use this architecture pattern. It avoids per-chain SDKs where possible and keeps the detection layer thin.

Use this when:
- A Telegram bot, API server, or agent needs to accept crypto payments on Celo, Arbitrum, Base, Solana, etc.
- You need escrow wallets that can "move it forward when needed" (bridge, swap, or forward)
- You want payment detection without running a full node or indexer

## Module split

```
src/
  chains.ts    — per-chain config: RPC URLs, token addresses, escrow wallets, viem clients
  watcher.ts   — payment detection: EVM Transfer event scan + Solana RPC JSON parsing
  state.ts     — claim/session types with sourceChain tracking
  mento.ts     — FX quoting (Celo-specific, unchanged)
  index.ts     — bot/server entry point
```

## Key design decisions

### 1. Shared EVM private key → same address on all EVM chains

One private key produces the same `0x...` address on Celo, Arbitrum, and Base. You only need one env var (`EVM_ESCROW_WALLET`). Solana uses a separate Ed25519 keypair (`SOLANA_ESCROW_WALLET`).

```typescript
// chains.ts
const EVM_ESCROW = (process.env.EVM_ESCROW_WALLET || '0x...').toLowerCase() as Address;

function makeEvmChain(id, name, chainId, rpc, tokens): EvmChainConfig {
  const client = createPublicClient({
    chain: { id: chainId, name, ... },
    transport: http(),
  });
  return { id, name, chainId, rpc, escrowWallet: EVM_ESCROW, tokens, client };
}
```

This means the operator funds one key and it works everywhere. No per-chain key management.

### 2. Solana payment detection via raw RPC — no SDK needed

Instead of adding `@solana/web3.js` as a dependency, send JSON-RPC calls directly to the Solana RPC endpoint. This keeps the dependency tree small and the bot lightweight.

```typescript
// Fetch recent signatures for escrow account
const resp = await fetch(rpc, {
  method: 'POST',
  body: JSON.stringify({
    method: 'getSignaturesForAddress',
    params: [escrowWallet, { limit: 20 }],
  }),
});

// Parse each tx for SPL transfer instructions
const txData = await fetch(rpc, {
  method: 'POST',
  body: JSON.stringify({
    method: 'getTransaction',
    params: [sig, { encoding: 'jsonParsed' }],
  }),
});
// Check ix.parsed.type === 'transfer' or 'transferChecked'
```

### 3. Scan preferred chain first, then all chains

The `scanAllChains()` function takes an optional `preferredChain` param. If the sender specified a chain on the payment page, check that chain first. Only fall back to scanning all chains if the preferred chain has no match.

```typescript
async function scanAllChains(expectedAmountUsd, preferredChain?, tokenSymbol?) {
  // 1. Check preferred chain first
  if (preferredChain === 'solana') {
    const r = await scanSolanaPayments(expectedAmountUsd, tokenSymbol);
    if (r.found) return r;
  } else if (preferredChain) {
    const r = await scanEvmPayments(preferredChain, expectedAmountUsd, tokenSymbol);
    if (r.found) return r;
  }
  // 2. Fan out to all EVM chains in parallel
  const evmResults = await Promise.all(
    EVM_CHAINS.map(c => scanEvmPayments(c.id, expectedAmountUsd, tokenSymbol))
  );
  const evmHit = evmResults.find(r => r.found);
  if (evmHit) return evmHit;
  // 3. Try Solana last (RPC is slower)
  return await scanSolanaPayments(expectedAmountUsd, tokenSymbol);
}
```

### 4. Claim codes with chain attribution

The Claim type tracks `sourceChain`, `sourceToken`, and `sourceTxHash`. When payment is detected, these fields get filled in. This lets the bot know which chain the funds landed on for later bridging/forwarding.

```typescript
interface Claim {
  sourceChain: 'celo' | 'arbitrum' | 'base' | 'solana';
  sourceToken: string;    // USDT, USDC, cUSD
  sourceTxHash: string;   // onchain tx hash
  status: 'pending' | 'funded' | 'bridging' | 'settled' | ...;
}
```

The `bridging` status is used when non-Celo funds need to be moved to Celo for Mento FX settlement. The bot polls for bridge completion.

### 5. Payment page chain selector

The payment page (`pay.html`) has a 2×2 grid of chain buttons. Selecting a chain updates the displayed escrow address and wallet-connect behavior. For EVM chains, it uses `wallet_switchEthereumChain`. For Solana, it looks for `window.solana` or `window.phantom.solana`.

## EVM payment scanning pattern

Scan the last ~200 blocks for ERC-20 Transfer events to the escrow address. Check all tokens for the chain (USDT, USDC, etc.) since the sender may use any of them.

```typescript
const logs = await chain.client.getLogs({
  address: token.address,
  event: ERC20_TRANSFER_EVENT,
  args: { to: chain.escrowWallet },
  fromBlock: blockNumber - 200n,
  toBlock: 'latest',
});
```

Compare `value >= parseUnits(expectedAmountUsd, token.decimals)` with a small tolerance.

## Env vars

```
EVM_ESCROW_WALLET=0x...         # Same address on Celo, Arbitrum, Base
SOLANA_ESCROW_WALLET=...         # Solana keypair address
CELO_RPC=https://forno.celo.org
ARBITRUM_RPC=https://arb1.arbitrum.io/rpc
BASE_RPC=https://mainnet.base.org
SOLANA_RPC=https://api.mainnet-beta.solana.com
```

## Bridging (future)

When funds arrive on non-Celo chains, the operator (or automated bot) bridges them to Celo:
- **Arbitrum/Base → Celo**: Across Protocol
- **Solana → Celo**: Wormhole or Mayan Bridge

The `bridging` claim status tracks this async step. The bot polls for bridge completion before allowing payout.

## Things that go wrong

1. **Wrong token sent** — someone sends a random ERC-20 to the escrow. The scanner only matches known tokens, so it won't detect. Funds are recoverable manually by the operator.
2. **Partial amount** — scanner requires `value >= expected`. Underpayments won't match. The sender needs to resend the exact amount.
3. **RPC rate limits** — Solana public RPC has strict limits. Use a paid RPC (Helius, QuickNode) for production.
4. **Block depth** — 200 blocks is ~30 minutes on Celo, ~25 minutes on Arbitrum. Adjust based on expected payment window.
