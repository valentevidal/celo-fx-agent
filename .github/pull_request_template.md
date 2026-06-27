<!--
Feature Readiness Gate — see CLAUDE.md / AGENTS.md.
Fill this in for any new feature, endpoint, rail, provider, or non-trivial change.
Pure docs/copy/comment changes can delete the gate and just describe the change.
-->

## What & why

<!-- One or two lines: what this changes and why. -->

## Feature Readiness Gate

**1. Efficiency** — simplest correct approach?
- [ ] Reused existing modules/helpers/tables; no duplication.
- [ ] No new dependency, service, or datastore where an existing one works (Supabase is the only persistence).
- [ ] Minimized RPC / partner-API / DB round trips.

**2. Security / blast radius**
- [ ] Touches a `.github/CODEOWNERS` path? If yes → finance-critical, `@temisangerrard` review required, Customer Funds Safety Rules applied, fails closed.
- [ ] All query params / partner responses / webhooks / uploads treated as hostile and validated at the boundary. No untrusted value rendered as HTML or trusted as an API origin.
- [ ] Secrets actually read in source (no dead keys / silent fallbacks).
- [ ] Money paths are idempotent and audit-logged.

**3. Industry standard**
- [ ] Followed the established pattern for this problem (state which: auth / CORS / CSP / webhook signature / OCR / key handling / recovery …).
- [ ] Loaded and applied the relevant `.agents/skills/` skill.
- [ ] Any deviation from the standard is justified below.

**4. Tests (TDD)**
- [ ] Tests written before/alongside the change.
- [ ] New rail/provider/network → end-to-end coverage incl. the real partner response shape.
- [ ] `npm run typecheck` and `npm test` pass locally.

## Notes / deviations / risk

<!-- Anything a reviewer must know: production config to verify, deviations justified, rollback plan. -->

---
- [ ] One feature per PR, scoped by review surface and blast radius.
- [ ] CI `verify` is green.
