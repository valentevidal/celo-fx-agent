# Settley Send Design System

/* Hallmark · pre-emit critique: P4 H4 E4 S4 R5 V4 */

## Design Principles

Settley Send is a financial utility, not a campaign site. Interfaces must feel sober, legible, and operational. Use quiet confidence: clear amounts, clear status, clear next action.

Avoid decorative gradients, oversized cards, playful emoji-led surfaces, fake browser/device chrome, and vague reassurance. Every screen should answer: what is happening, what amount is involved, what risk exists, and what action is next.

## Brand Tokens

Colors:
- `--color-ink`: `#0f172a` for primary text.
- `--color-muted`: `#475569` for secondary copy.
- `--color-paper`: `#ffffff` for foreground panels.
- `--color-canvas`: `#eef2f6` for page background.
- `--color-line`: `#cbd5e1` for borders and dividers.
- `--color-accent`: `#0f766e` for primary actions and confirmed states.
- `--color-accent-dark`: `#115e59` for active/hover action states.
- `--color-accent-soft`: `#ecfdf5` for selected or success-tinted surfaces.
- `--color-warning-bg`: `#fff7ed`.
- `--color-warning-ink`: `#9a3412`.
- `--color-danger-bg`: `#fef2f2`.
- `--color-danger-ink`: `#991b1b`.

Typography:
- Primary font: `Inter`, then `Segoe UI`, then system sans.
- Monospace: `SF Mono`, `SFMono-Regular`, `Consolas`, `Liberation Mono`, `Menlo`, monospace.
- Amounts, claim codes, addresses, and transaction hashes use monospace.
- Do not use viewport-scaled font sizes.
- Letter spacing is only for short uppercase labels and claim codes.

Spacing and Shape:
- Base spacing follows a 4px grid.
- Primary containers use 8px radius.
- Buttons and inputs use 6-8px radius.
- Avoid nested cards. Use dividers or full-width sections inside a single tool surface.

## Page Rules

Payment page:
- First viewport must show amount, expiry, accepted tokens, network choice, and the deposit address or connect action.
- Payment copy must state exact amount behavior.
- Supported payment rails are EVM USDT and USDC on configured networks.
- Split payments are allowed only from the same wallet on the same network and must add up exactly.
- Do not show unsupported rails on the payment surface.

Receiver claim flow:
- Pasted `STL-...` codes always route to receiver claim.
- After a valid code, show claim amount, estimated local amount, sender if known, and payout options.
- Wallet payout copy must say the receiver does not need gas to receive; Settley Send sends from settlement.

Sender flow:
- Collect transfer intent first when possible.
- Ask sender display name only as a missing profile detail.
- The LLM may phrase conversational prompts, but code owns state transitions, validation, payment safety, and payout choices.

Email:
- Use the Settley Send logo from `https://settleysend.com/assets/settleysend-logo.svg`.
- Email cards use white foreground, slate borders, teal primary action, and claim code in monospace.
- Always include a plain-text fallback with the claim URL and code.

## Interaction States

Every button or selectable control needs:
- default
- hover
- focus-visible
- active
- disabled
- loading where async work occurs
- success or confirmed state where relevant
- error or warning state where relevant

Status copy should be specific:
- Good: `Payment confirmed. Return to Telegram to generate the claim code.`
- Bad: `All set!`

## Responsive Rules

All pages must be checked at mobile widths around 390px. No horizontal overflow. Token/network controls stack on narrow screens. Long wallet addresses and claim codes must wrap or break safely.
