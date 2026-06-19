# Product Profile: Settley Send

## Short Description

Settley Send is a Telegram-based cross-border payment component operated by Settley LLC. A sender starts a transfer in Telegram, receives a clear quote and payment instructions, funds the transfer with supported digital assets, and the recipient claims the transfer using a claim code and a supported payout method.

Settley LLC's broader goal is to enable global rental distribution. Settley Send is the payment backbone for that goal: it provides the funding, routing, claim, and payout flow that can support rental proceeds moving across borders, such as rent collected in Kenya being distributed to owners, managers, or beneficiaries in the USA or UK through supported routes.

## Customer Problem

Cross-border rental distribution and support payments often involve high fees, unclear exchange rates, slow delivery, and repeated coordination between the payer, recipient, property operator, and payout provider. Settley Send is designed to make those transfers clearer and easier to complete.

## User Flow

1. Sender opens the Settley Send Telegram bot.
2. Sender enters who they are sending to, destination country, currency, and amount.
3. Settley Send shows the expected amount, estimated rate, payment details, and expiry.
4. Sender pays using a supported stablecoin and network.
5. Recipient receives or enters a claim code.
6. Recipient chooses a supported payout method.
7. Settley Send performs applicable checks and routes payout through available providers or supported rails.

## MoonPay Use Case

Settley LLC wants to integrate MoonPay as a fiat-to-crypto on-ramp for users funding transfers from GBP and EUR. MoonPay would provide the regulated on-ramp flow, payment processing, customer KYC where required by MoonPay, fraud controls, and supported asset delivery into the Settley Send funding flow.

This supports both the current Settley Send remittance-style flow and Settley's broader rental-distribution roadmap. For example, a payer could fund a supported Settley route in one market and Settley Send could route value to approved recipients in another market, subject to partner availability, compliance checks, and supported corridors.

## Intended Currencies

- Fiat funding currencies: GBP and EUR.
- Initial crypto asset focus: stablecoins such as USDC where supported by MoonPay and the product flow.

## Compliance Positioning

Settley Send is an early product. Payments, payouts, off-ramp, wallet, card, or banking services may be provided through third-party partners. Settley LLC does not present Settley Send as a bank, government-insured deposit product, CBN-approved service, SEC-approved service, or independently licensed money transmitter unless and until legal counsel confirms those statements.

## Public URLs

- Website: `https://settleysend.com`
- Telegram bot: `https://t.me/settleysendbot`
- Legal / trust page: `https://settleysend.com/legal.html`
- Money protection page: `https://settleysend.com/trust.html`
- KYC/AML policy: `https://settleysend.com/settley-send-kyc-aml-policy.html`

Confirm live URLs before submitting.
