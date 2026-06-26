
# AGENTS.md

This file defines the engineering practices, design principles, and operational rules for this repository. **All AI agents and human contributors must read and adhere to these guidelines.**

## 🛠️ Engineering Practices

1. **Direct Execution**: Prefer direct code execution and file writing over instructional boilerplate or asking for permission. Shipped edits > analysis.
2. **Git Workflow**: 
   - **NEVER** push directly to `main`. All changes must be delivered via a feature branch and Pull Request.
   - Write clear, value-communicating commit messages.
   - Autonomous verification: Agents must verify CI/CD passes and resolve review comments before presenting code.
3. **Test-Driven Development (TDD)**: Enforce the RED-GREEN-REFACTOR loop. Write tests before or alongside code changes.
4. **Code Review Standards**: Focus reviews on critical bugs, security vulnerabilities, code quality, and missing edge cases. Keep feedback concise and actionable.
5. **Tooling Philosophy**: Prefer free, local-first tools (e.g., Ollama). Prioritize low-cost API usage. Do not over-engineer or migrate stable systems without explicit direction.
6. **Data Persistence — Supabase Only**: All state (claims, sessions, deposits, scan cursors) lives in **Supabase**. Do **NOT** introduce a local database (SQLite, LevelDB, file-based stores, etc.). Reasons: Fly.io instances are ephemeral so local state is wiped on every redeploy; a local DB creates a second source of truth; native modules like `better-sqlite3` break CI whenever the Node version changes. If you need new persistence, add a Supabase table + migration under `supabase/migrations/`. `better-sqlite3` is intentionally absent from `package.json` — do not re-add it.

## 💸 Customer Funds Safety Rules

This repository moves customer money. Treat every payment, claim, sweep, refund, and payout path as finance-critical.

1. **Fail Closed on Payment Rails**: Do not enable a chain/token in the UI unless the backend scanner, deterministic deposit address support, sweep/refund/rescue path, tests, and production secrets all exist for that exact rail.
2. **No Cross-Chain Factory Fallbacks**: Every deterministic EVM payment rail must use its own `DEPOSIT_FACTORY_<CHAIN>_ADDRESS`. Never use a generic factory address as a fallback for another chain.
3. **Persist the Payer's Selected Rail**: If a payment page lets a sender choose a chain/token, persist that choice to the pending `PAY-` claim before showing a deposit address. The scanner must look on the recorded rail only.
4. **Do Not Rewrite Funded Payments**: Once a claim is funded, expired with a tx hash, paying, settled, refunded, or claimed, do not mutate `source_chain`, `source_token`, or `source_tx_hash` except through an explicit reconciliation flow with tests.
5. **Recoverability Before Launch**: New deposit contracts must have an operator-only recovery path for late, duplicate, or accidental deposits into already-used addresses. If recovery cannot be implemented, do not accept customer funds on that path.
6. **Manual Review Beats Unsafe Automation**: If a deposit comes from a contract, custodial sender, wrong network, wrong token, or ambiguous payer, flag it for reconciliation instead of auto-refunding or auto-crediting.
7. **No Solana Shortcut**: Native Solana payments cannot reuse the EVM deterministic deposit factory. Add Solana only with a Solana-specific reference/listener/recovery design and tests.
8. **PINs Are Optional Protection**: A legacy or generated `claimPin` must not block payout unless `requireClaimPin === "true"` is explicitly set on the claim metadata.

## 🎨 Design & UX Principles

1. **Anti-AI-Slop**: Avoid generic, soulless, or overly verbose AI-generated UI/UX. Strive for genuine design quality and high-contrast, accessible interfaces.
2. **UX Copy**: Write clear, concise, human-friendly microcopy. Eliminate jargon. Error messages should be helpful, not robotic.
3. **Design Systems**: Adhere to established design tokens and component patterns. If creating new UI, follow `design-md` or `open-design` principles for consistency.
4. **Minimalism**: Prefer "useful minimal" outputs. Concise, actionable data over fluff.

## 🎬 Video Production Standards

Agents creating or editing product videos must treat `design.md` as the visual source of truth before writing or rendering anything.

- Use the brand typography explicitly: `Inter` for UI/body text, `Georgia` for large display headlines where appropriate, and the repo monospace stack for wallet addresses, claim codes, payment references, hashes, and technical identifiers.
- Do not use externally loaded Google Font imports in video source. Let the video renderer inject deterministic font faces from explicit `font-family` declarations, or add local font assets if a new font is required.
- Do not introduce mascots, cartoon characters, AI-looking avatars, or decorative characters unless the user explicitly approves the final asset quality. Never hand-roll a CSS mascot as a placeholder in production video work.
- Keep product videos sober and operational: show the Telegram UI, pay page, claim flow, payment address, network/token choice, and payout options clearly. Motion should clarify the flow, not decorate it.
- Use real product copy and handles. The Telegram bot name is `settleysendbot`; do not use legacy names such as `FxCeloBot` or `fxcelobot`.
- Render and inspect before handing off. At minimum run the relevant video linter/inspector, render the MP4, extract representative preview frames, and visually confirm that text fits, brand fonts render, and no unwanted placeholders or characters remain.

## 🤖 Agent Operational Rules

- **Context First**: Before answering complex questions or making changes, search the codebase (prefer structural tools like CodeGraph over blind grep) and read relevant files.
- **No Fabrication**: Never substitute plausible-looking fabricated output for results you could not actually produce. If a tool fails, report the blocker honestly and try an alternative.
- **Memory & Skills**: Save durable facts (user preferences, environment quirks) to memory. Save complex, recurring workflows as skills. Update skills immediately if they are found to be outdated or incorrect.
- **Finish the Job**: When asked to build, run, or verify something, keep working until you have actually exercised the code or produced the requested result. Do not stop at a plan or a stub.

## 📚 Relevant Skills to Load

When working in this repository, agents should proactively load these skills if the task is relevant:
- `ce-code-review`, `ce-work`, `tdd` (Engineering)
- `design-md`, `open-design`, `ux-copy`, `hallmark` (Design)
- `remotion-video`, `hyperframes`, `hyperframes-cli` (Video)
- `hermes-agent` (If configuring the agent itself)

## 🔥 Post-Mortems

### 2026-06-26 — Orphaned deposit to unknown vault (tx `0xcd2bd103…`)

**What happened**
A sender deposited $10 USDC on Base to address `0xfb4322cf85444178174e106317db2d98c56dbaae`. The deposit did not appear in admin because the old scanner only watched the escrow wallet, not vault addresses. The sender provided a valid PAY- link (`PAY-C826486F2E8C52D7`) but had sent to a completely different address they had been using since March 2026 — three months before our factory was deployed.

**Time and credits wasted**
Multiple investigation loops before the root cause was identified:
1. Checked scanner — correctly found it only watched escrow (led to PR #66, orphan recording).
2. Tried to import and sweep the deposit assuming the vault was ours — "empty vault" error because the sweep deployed a new vault at a *different* address for that payment reference.
3. Ran multicall across all 31 PAY claims — none mapped to `0xfb4322cf…`.
4. Attempted factory `refund` using escrow funds — escrow had insufficient balance ($5 vs $10 needed).
5. Searched Supabase for older claims, Telegram history, and on-chain logs going back 75+ hours without finding a prior deposit.
6. Concluded the `setClaim` silent-failure bug must have swallowed the payment reference.
7. **User pointed out the product is 1 week old.** This broke the assumption that the address was ours.
8. Checked factory deployment block: factory went live ~June 21 2026. The vault received its first deposit on March 15 2026 — impossible for our factory to have created it.
9. Confirmed: the address is an EOA belonging to a third party. The sender reused an address from a different service.

**Root causes**

| # | Root cause | Owner |
|---|---|---|
| 1 | Agent never verified factory deployment date before assuming an address was ours | Agent |
| 2 | No authoritative lookup to answer "does this address belong to our factory?" — required checking all PAY codes via multicall | System gap |
| 3 | Admin had no view of all vault addresses and who created them | System gap (fixed: PR #67) |
| 4 | `setClaim` silently swallows Supabase errors — a payment reference can be sent to a user via Telegram and never persisted | Code bug (not yet fixed — requires explicit approval) |
| 5 | Vault address creation is not logged — no audit trail of "vault X was shown to Telegram user Y at time Z" | System gap |

**Rules added to this file**
- See Customer Funds Safety Rule #8 and #9 below.

**What must never happen again**
- An agent must not spend more than one RPC call assuming an address is ours. The FIRST check must be: when was the factory deployed, and does `computeDepositAddress` for any known code produce this address?
- We must have a persistent audit log of every vault address computed and shown to a user (see Rule #9).

---

**Customer Funds Safety Rules (additions)**

> These are appended to the main list in the Customer Funds Safety section above. Numbered here for reference.

8. **`setClaim` Must Not Swallow Errors**: The `setClaim` / claim-persistence path must throw on Supabase failure. A payment reference that reaches the user but is not persisted is an unrecoverable fund-loss risk. If a future change makes this path async-safe, add a test that asserts the error propagates.
9. **Vault Address Audit Log**: Every time a vault address is computed and returned to a user (via `/api/payment-address` or any equivalent), record `(code, vaultAddress, chain, token, senderChatId, timestamp)` to a durable audit table. This is the canonical answer to "who created this address and when." Without it we are an onchain escrow bank with no ledger of our own vaults.

---
*Last updated: 2026-06-26*
