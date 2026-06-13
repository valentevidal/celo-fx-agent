---
name: safe-product-rename
description: Rename a product or bot across a codebase without breaking functional identifiers like URLs, API endpoints, usernames, or external references.
source: auto-skill
extracted_at: '2026-06-12T16:22:06.899Z'
---

# Safe Product Rename

When renaming a product, bot, or brand across a codebase, a naive global find-replace will break functional identifiers (URLs, API endpoints, bot usernames, external service references) that must remain unchanged. This skill provides a safe rename procedure.

Use this when:
- Renaming a bot, app, or product throughout a codebase
- The display name and the functional identifier differ (e.g., display "SettleySend" but bot username is `FxCeloBot`)
- Changing branding in a landing page, config files, or source code

## Procedure

### 1. Inventory before replacing

Before any replacement, search for the old name and **classify each occurrence**:

- **Display name** — user-visible text in UI, chat bubbles, headings, page titles, alt text. These SHOULD be renamed.
- **Functional identifier** — URLs (`t.me/Username`), API endpoints, bot usernames in config, webhook URLs, deep links, OAuth client IDs. These should NOT be renamed unless the actual external resource has changed.
- **Code identifiers** — variable names, function names, class names. These should be renamed only if the rename is intentional and won't break imports/exports.

### 2. Replace in targeted passes

Do NOT use `replace_all` on the bare name. Instead:

1. **First pass**: Replace only the display-name occurrences. Use targeted edits with enough surrounding context to be unambiguous. If using `replace_all`, pair the old name with surrounding context that excludes functional identifiers (e.g., match `">OldName</span>` but not `href="https://t.me/OldName"`).
2. **Second pass**: If the functional identifier *should* also change (e.g., the bot was actually migrated), do that as a separate, explicit pass with full awareness.

### 3. Verify after replacing

After all edits:

- **Grep for the old name** — should return zero results in display text (confirming the rename worked) but should still appear in functional identifiers (confirming they weren't touched).
- **Grep for the new name in URLs/identifiers** — should return zero results unless the external resource actually changed.
- **Check href attributes specifically** — search `href=.*newName` to catch any URL that shouldn't have been changed.

## Common pitfalls

1. **`replace_all` on the bare string** — This is the #1 cause of broken links. The old name appears in both display text and URLs. `replace_all` can't distinguish them.
2. **Case-insensitive variants** — If the old name appears in different casings (e.g., `FxCeloBot` in URLs, `FxCelo Bot` in display text), inventory each variant separately.
3. **HTML entity context** — The old name inside an `href="..."` attribute vs. inside `>text content<` have completely different consequences if changed.
4. **Config/env files** — `.env`, `package.json`, `docker-compose.yml` may reference the old name in functional ways (container names, service discovery, API keys). Check these too.

## Quick checklist

```
[ ] Searched for old name, listed all occurrences
[ ] Classified each: display vs functional vs code identifier
[ ] Replaced display names only (targeted edits, not bare replace_all)
[ ] Grep confirms old name gone from display text
[ ] Grep confirms functional identifiers unchanged
[ ] All href/src/action attributes still point to correct resources
```
