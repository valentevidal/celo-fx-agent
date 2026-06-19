# Deterministic Deposit Addresses Plan

## Goal

Let users copy a Base USDC address and pay freely, without requiring tx hashes
or connected-wallet flows, while keeping matching deterministic and keeping gas
costs on Settley's operator wallet.

## Architecture

Use one deterministic smart-contract deposit address per `PAY-*` reference.
The user sends Base USDC to that address. The deposit contract does not need ETH.
Settley's operator wallet pays gas to sweep or refund.

Components:

- `DepositFactory`
  - Computes CREATE2 deposit addresses from `PAY-*` references.
  - Deploys deposit contracts on demand.
  - Restricts `sweep` and `refund` calls to the configured operator.
  - Emits `DepositDeployed`, `Swept`, and `Refunded`.

- `DepositVault`
  - Minimal contract for one payment reference.
  - Holds any USDC sent to its address.
  - Can transfer funds only when called by the factory.
  - Has no private key and needs no gas balance.

- Scanner
  - Watches Base USDC `Transfer` events to known deposit addresses.
  - Credits only exact amount, exact token, exact chain, exact deposit address.
  - Never matches by payer wallet when a deposit address exists.

- Sweeper
  - Calls `factory.sweep(ref)` from the existing operator wallet.
  - Swept funds go to the settlement wallet.
  - Updates the Supabase claim/deposit ledger after receipt confirmation.

## Controls

- Wrong chain: manual review.
- Wrong token: manual review.
- Wrong deposit address: manual review.
- Underpayment: wait until refund delay, then refund only if sender is safe.
- Overpayment: credit expected amount only if contract supports accounting, otherwise manual review.
- Contract/custodial sender refund: manual review.
- EOA sender refund: allowed only after 20 minutes.
- Dust deposits: manual review or ignore below configured threshold.
- Reused `PAY-*`: impossible via Supabase uniqueness; never recycle payment references.
- Unsupported token recovery: admin-only `recoverToken(token, to)` with audit log.

## Why Not EOA Deposit Wallets

EOA deposit wallets require gas in every address to sweep. That does not scale.
Smart-contract deposit addresses let the operator pay gas from one wallet while
the deposit address holds only USDC.

## Test Matrix

Unit tests:

- Stable CREATE2 salt derivation from `PAY-*`.
- Exact Base USDC deposit to expected address credits.
- Wrong chain/manual review.
- Wrong token/manual review.
- Wrong deposit address/manual review.
- Underpayment before 20 minutes waits.
- Underpayment after 20 minutes auto-refunds only if sender is EOA.
- Contract sender/manual review.
- Custodial sender/manual review.

Contract tests:

- Factory computes the same address offchain and onchain.
- User can transfer USDC before vault deployment; operator can deploy and sweep.
- Non-operator cannot sweep or refund.
- Sweep transfers full USDC balance to settlement wallet.
- Refund transfers full USDC balance to approved recipient.
- Duplicate reference cannot be initialized twice.
- Unsupported token recovery is admin-only.

Fork tests on Base:

- Real Base USDC transfer to computed address is detected.
- Sweep transaction moves funds to settlement wallet.
- Scanner credits the correct `PAY-*` only.
- Two payments from the same wallet within one block map to different deposit addresses.

Operational tests:

- Scanner lag delays confirmation but never miscredits.
- Expired deposit waits 20 minutes before refund eligibility.
- Custodial/contract sender routes to admin queue.
- Admin can issue claim code or refund from orphan view.
