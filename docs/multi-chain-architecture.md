# Multi-Chain Funding Architecture Plan

Status: planning document. This is not an approval to enable new funding rails.

This repo moves customer funds. Any multi-chain design must preserve the rules in
`AGENTS.md`: fail closed, persist the payer's selected rail, never rewrite funded
payment rails, never use a cross-chain factory fallback, and keep all durable
state in Supabase.

## Current State

### Live Funding Rail

- Base USDC is the only live sender funding rail.
- The payment page can display future rails, but only configured and supported
  rails may be enabled for funding.
- Deterministic EVM deposit addresses are derived through the per-chain
  `DEPOSIT_FACTORY_<CHAIN>_ADDRESS`.
- The current scanner can identify deposits to deterministic vault addresses and
  sweep them through the configured EVM escrow wallet.
- Switch payouts settle from Base USDC and then handle supported bank and wallet
  payout channels.

### Planned Rails

- Arbitrum and Celo may use the same EVM factory pattern after each chain has its
  own factory, scanner, sweep/refund/recovery path, tests, and production
  secrets.
- Solana cannot reuse the EVM deterministic factory. It requires a separate
  Solana escrow/listener/recovery design and must remain disabled until that
  design is implemented end to end.

## Non-Negotiable Invariants

1. **Rail choice is durable before address display.** Before returning any
   deposit address, persist the payer's exact chain and token on the pending
   `PAY-` claim.
2. **Funded rail fields are immutable.** Once a claim is funded, expired with a
   transaction hash, paying, settled, refunded, or claimed, do not mutate
   `source_chain`, `source_token`, or `source_tx_hash` outside an explicit
   reconciliation flow with tests.
3. **No factory fallback across chains.** `DEPOSIT_FACTORY_BASE_ADDRESS` must
   never satisfy an Arbitrum, Celo, or Solana route.
4. **Capability model is the source of truth.** UI options, API validation,
   scanner behavior, payout initiation, and recovery operations must all use the
   same normalized route capability model.
5. **Ledger before movement.** Any sweep, release, refund, or partner settlement
   must have a durable Supabase ledger/reservation row before the on-chain or
   partner action starts.
6. **Idempotent state transitions.** Duplicate scanner hits, duplicate button
   clicks, stale `paying` states, partner failures, and retries must settle once
   or return to a clean retry state.
7. **Manual review beats unsafe automation.** Wrong chain, wrong token,
   contract/custodial sender, ambiguous payer, duplicate payment, and late
   payment cases must route to reconciliation unless the recovery path is fully
   specified and tested.

## Target Architecture

```
Sender selects rail
        |
        v
Persist PAY claim source_chain/source_token
        |
        v
Return deterministic deposit address + write vault audit log
        |
        v
Scanner detects exact deposit on recorded rail only
        |
        v
Fund ledger row + claim funded state
        |
        v
Receiver selects payout method from live capabilities
        |
        v
Reservation row + idempotency key
        |
        v
Payout/refund/release execution
        |
        v
Settlement ledger row + final claim state
```

Supabase remains the canonical source of truth for:

- claim status and selected funding rail
- vault address audit rows
- source transfer observations
- payout/refund reservations
- partner payout references
- final settlement records
- reconciliation/manual review cases

## Fund Segregation Model

### Goal

Keep customer funds attributable to one claim at every point in the lifecycle.
Avoid any design where an operator must infer ownership of commingled funds from
wallet balance alone.

### Delayed Sweep Direction

Delayed sweep is a good direction for deterministic EVM deposits, but it is not
a one-line scanner change. The scanner, payout code, ledger, reconciliation, and
admin tools must all be changed together.

Preferred future flow:

```
1. Sender chooses Base USDC.
2. Backend persists Base/USDC on the pending PAY claim.
3. Backend returns the deterministic vault address and records a vault audit row.
4. Sender deposits exact USDC to that vault.
5. Scanner marks the claim funded without sweeping immediately.
6. Funds remain in that vault until a payout or refund is reserved.
7. Payout/refund execution moves funds once, records tx/provider references, and
   finalizes the claim idempotently.
```

### Important Caveat: Direct Wallet Payout

The current `DeterministicDepositFactory` exposes `sweep(paymentReference,
token)` and `refund(paymentReference, token, recipient)`.

Do not casually use the factory `refund` function as a normal receiver wallet
payout. It may technically move funds to a recipient, but it is semantically a
refund path and can confuse audit, analytics, support, and compliance. Before
shipping direct vault-to-receiver wallet payouts, choose one of these explicitly:

- deploy a v2 factory with a clearly named operator-only `release` or `payout`
  function, then use that for receiver wallet settlement; or
- document and test that `refund` is an operator-controlled generic vault
  release primitive, and record the ledger action as a payout, not as a refund.

Until that decision is made, wallet payouts should continue to use the existing
escrow-backed payout code or stay disabled for delayed-sweep claims.

### Important Caveat: Bank Payouts via Switch

If Switch requires funds to pass through the configured escrow wallet, then
bank payouts still have a temporary settlement-wallet step:

```
vault -> settlement wallet -> Switch -> bank
```

That is acceptable only if it is reserved and observable:

- create a payout reservation row before sweeping
- include claim code, source tx hash, vault address, chain, token, amount, and
  idempotency key
- sweep only the reserved amount/token for that claim
- immediately initiate the Switch payout with the same idempotency key
- mark stale reservations for retry/manual review
- reconcile settlement wallet movements against reservation rows, not against
  wallet balance alone

The document must not describe this as "no commingling." It is a bounded
settlement step with ledger-backed attribution.

## Required Schema Additions

Do not add a local database. Add Supabase migrations only.

Minimum new tables/columns for delayed sweep:

```sql
-- If claims does not already expose it directly, keep the vault address in a
-- durable table keyed by claim code and funding rail.
create table if not exists vault_address_audit (
  id uuid primary key default gen_random_uuid(),
  code text not null,
  vault_address text not null,
  chain text not null,
  token text not null,
  sender_chat_id bigint,
  displayed_at timestamptz not null default now(),
  unique (code, chain, token)
);

create table if not exists fund_movements (
  id uuid primary key default gen_random_uuid(),
  code text not null,
  movement_type text not null check (
    movement_type in (
      'deposit_detected',
      'payout_reserved',
      'vault_swept',
      'partner_payout_started',
      'partner_payout_completed',
      'wallet_payout_completed',
      'refund_reserved',
      'refund_completed',
      'manual_review'
    )
  ),
  chain text not null,
  token text not null,
  amount_base_units text not null,
  source_tx_hash text,
  destination text,
  provider text,
  provider_reference text,
  idempotency_key text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (idempotency_key)
);
```

The final schema can differ, but it must preserve those constraints:

- durable vault audit
- durable movement ledger
- idempotency key uniqueness
- enough metadata to reconcile a single claim without reading chat history

## Delayed Sweep Implementation Gates

Do not remove immediate sweep from production until all of these are true:

1. Scanner can mark deterministic deposits funded without sweeping.
2. Admin can see funded-but-unswept vault balances by claim.
3. Payout flow can reserve and execute a vault settlement idempotently.
4. Refund flow can reserve and execute a vault refund idempotently.
5. Recovery flow can rescue late, duplicate, wrong-token, and wrong-recipient
   deposits without rewriting funded claim rails.
6. Reconciliation can answer: "Which claim owns this vault address, this tx, and
   this token balance?"
7. Tests cover duplicate scanner runs, duplicate payout clicks, failed sweep,
   failed Switch payout after sweep, stale `paying`, expired-but-funded claims,
   and manual review cases.
8. Production secrets and chain-specific factory addresses are verified for the
   exact rail being enabled.

## EVM Rail Expansion

Add a new EVM rail only after Base delayed sweep and reconciliation are stable.

Per chain requirements:

- deploy a dedicated `DeterministicDepositFactory`
- configure only `DEPOSIT_FACTORY_<CHAIN>_ADDRESS`; no generic fallback
- configure chain-specific escrow/settlement wallet and operator key
- add scanner coverage for that chain and exact token contracts
- add sweep, release/refund, rescue, and reconciliation tests
- add live route capability rows for funding and payout eligibility
- expose the rail in the UI only after backend support and production secrets
  are present

Arbitrum and Celo must not inherit Base assumptions about finality, gas costs,
RPC reliability, explorer links, token decimals, or partner support.

## Solana Rail Expansion

Solana remains fail-closed until a full design exists.

Recommended direction:

- use a Solana program with PDA-based escrow accounts per payment reference
- derive deposit accounts from `(program_id, payment_reference, token_mint)`
- emit program events for deposits, releases, refunds, and rescues
- keep an operator-only recovery path for late/duplicate/wrong-token deposits
- write a Solana-specific listener, reconciliation job, and admin view

Do not use pre-generated keypairs unless there is a written key-management,
rotation, encryption, backup, and incident-response design. Managing many
private keys is a separate custody risk.

Do not display native Solana funding in the product until:

- PDA derivation is deterministic and tested
- SPL token account handling is implemented
- listener finality/reorg behavior is tested
- refund/release/recovery paths work on devnet and mainnet
- production RPC and program IDs are configured
- UI, scanner, payout, and admin all read the same capability model

## Event System

A unified event system is useful, but it must not replace durable state. Events
are notifications; Supabase is the ledger.

Suggested event payload:

```typescript
export type ChainEventType =
  | 'deposit_detected'
  | 'vault_funded'
  | 'payout_reserved'
  | 'vault_swept'
  | 'partner_payout_started'
  | 'payout_completed'
  | 'refund_reserved'
  | 'refund_completed'
  | 'manual_review_required';

export interface ChainEventPayload {
  eventId: string;
  idempotencyKey: string;
  chain: 'base' | 'arbitrum' | 'celo' | 'solana';
  token: string;
  code: string;
  vaultAddress?: string;
  sourceTxHash?: string;
  amountBaseUnits: string;
  createdAt: string;
}
```

Handlers must be idempotent and must persist before emitting follow-up events.
Do not let in-memory `EventEmitter` state become the source of truth.

## Routing Logic

Routing must be capability-driven, not hardcoded.

Funding route selection:

1. User explicitly selects a chain/token.
2. Backend validates that exact rail against live configured capabilities.
3. Backend persists the selected rail before returning an address.
4. Scanner watches only the recorded rail for that claim.

Payout route selection:

1. Receiver sees only payout methods supported for the claim's funded token,
   source chain, destination country, channel, provider, and compliance state.
2. Payout starts by creating a reservation/idempotency row.
3. Provider and on-chain tx references are written back to the movement ledger.
4. Failure resets the claim to a retryable method-selection state unless funds
   have already moved and manual review is required.

Do not default to Celo, Base, NGN, Switch, or any single partner in generic
routing code. Provider-specific fallbacks belong behind provider adapters.

## Test Plan

Minimum tests before delayed sweep:

- payment address selection persists source chain/token before address display
- funded claims reject source chain/token/source tx mutation
- scanner marks deterministic vault deposits funded without sweeping
- duplicate scanner pass is idempotent
- payout reservation prevents duplicate clicks from moving funds twice
- failed vault sweep leaves claim retryable/manual-review with no false settled
  state
- failed Switch payout after vault sweep is visible as a reserved settlement
  that needs retry/manual review
- refund path cannot pay a receiver while recording the movement as refund
- late deposit to expired claim enters reconciliation
- wrong chain/token/sender enters reconciliation
- admin can resolve "who created this vault address and when"
- each enabled rail has no cross-chain factory fallback
- Solana remains hidden/rejected until its full capability set is configured

## Migration Plan

1. **Instrument first.** Ensure every displayed vault address and detected
   source transfer has a durable audit row.
2. **Add ledger/reservation tables.** No fund movement should happen without an
   idempotency key and movement row.
3. **Build delayed-sweep behind a feature flag.** Start with internal/test claims
   only.
4. **Add admin reconciliation views.** Support must be able to inspect funded
   vaults, reservations, tx hashes, and partner references.
5. **Run shadow reconciliation.** Compare immediate-sweep and delayed-sweep
   accounting on historical-like test cases.
6. **Enable Base delayed sweep gradually.** Keep new rails disabled.
7. **Add one EVM rail at a time.** Arbitrum or Celo, not both at once.
8. **Treat Solana as a separate project.** It needs its own escrow program and
   recovery model.

## What Is Good About This Direction

- Delayed sweep can reduce long-lived commingling.
- Deterministic vaults give a clean per-claim address and on-chain audit trail.
- The same high-level lifecycle can support EVM and non-EVM rails.
- A capability-driven routing layer prevents UI/backend drift.

## What Must Change From The Original Draft

- Do not claim full "no commingling" for Switch bank payouts unless Switch can
  receive directly from per-claim vaults. Otherwise call it bounded,
  ledger-backed settlement.
- Do not use `refundVaultToAddress` as normal wallet payout without an explicit
  semantic decision and tests.
- Do not remove immediate sweep before reservation, payout, refund,
  reconciliation, and admin inspection are implemented.
- Do not present Solana as a small listener addition. It is a separate escrow
  design.
- Do not enable Celo, Arbitrum, or Solana from UI copy until backend scanner,
  recovery paths, tests, and production secrets exist for the exact rail.
