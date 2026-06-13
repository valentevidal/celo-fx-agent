---
name: copy-audit-conceptual
description: Audit landing page or marketing copy through a conceptual-model lens — vocabulary consistency, internal contradictions, structural counts, and fabricated metrics.
source: auto-skill
extracted_at: '2026-06-12T15:05:14.085Z'
---

# Conceptual-Model Copy Audit

A copy audit that goes beyond grammar and tone. It treats the page as a **conceptual model** — checking that the vocabulary, objects, actions, and claims are internally consistent and honest.

Use this when:
- Reviewing a landing page, hero section, or marketing site before shipping
- The page describes a product (especially one in development where vision ≠ current state)
- Something "feels off" about the copy but you can't pin it down visually

## Audit checklist

Run these checks in order. Each one names the pattern, what to look for, and the fix.

### 1. Frame consistency — one verb + one object

The page should use **one consistent frame** for what the user does. If the hero says "Send USDC", the CTA should not say "Send naira" and the button should not say "Send money". Three different frames for the same action = cognitive load.

**Check:** List every headline, CTA button, and hero statement. Extract the verb + object from each. If you get three different verb-object pairs for the same action, pick one and align everything.

**Example fix:** Hero "Send USDC. They get naira." + CTA "Send naira home today." + Button "Send money now" → Hero "Send dollars. They pick how to get paid." + CTA "Send dollars home today." + Button "Send money now." The frame is: *you send dollars, they pick*.

### 2. Internal contradiction check

Read the page top-to-bottom looking for statements that contradict each other — especially when they appear in the same viewport.

**Common patterns:**
- "No wallet needed" but wallet is listed as a payout option
- "Three steps" but the visual shows four numbered steps
- "Live for Nigeria" but payout rails include non-Nigerian options
- "Instant" on a rail that requires bank processing time

**Check:** For each claim, scan the rest of the page for anything that undermines it. Flag pairs.

### 3. Step-count vs. visual count

If the headline says "Three steps" and the route strip shows 01, 02, 03, 04 — that's four. Count them. The number in the copy must match the number of visual items.

**Check:** Find any numbered/quantified claim ("3 steps", "4 rails", "2 minutes"). Count the actual items in the corresponding visual. Mismatch = instant credibility loss.

### 4. Eyebrow vs. page scope

The eyebrow/kicker above the hero should describe what the *entire page* covers, not just the primary use case. If the page describes four payout rails but the eyebrow says "Stablecoin to naira in minutes", the eyebrow over-promises specificity and under-delivers on scope.

**Check:** Read the eyebrow. Then scan the page. Does the eyebrow describe everything the page covers, or just one part?

### 5. Fabricated metrics and rates

Any specific number (exchange rate, user count, percentage, naira amount) that wasn't supplied by the user is fabricated. On a vision/product page, showing `$50 → ₦78,500` reads as a real quote — if the rate changes, the page looks broken.

**Options:**
- Replace with a structural description ("They pick: bank · airtime · card · wallet")
- Add a clear "sample rate" disclaimer if the number is load-bearing
- Remove the specific number and describe the outcome instead

**Check:** Grep for any `₦`, `$`, `€`, `£`, `%`, or specific numeric claims. For each: was this supplied by the user or invented?

### 6. Vision vs. implementation honesty

If the page describes a product vision (features not yet built), don't present it as if it's live today. The copy can be aspirational, but shouldn't fabricate current capability.

**Check:** For each feature/rail/capability listed — does the code support it? If not, is the page clearly presenting a vision/roadmap, or does it read as "available now"?

This check is advisory — the user may intentionally want the page to describe the vision. **Ask first** before flagging: "Is this page describing the product as it exists now, or as you want it to be?" If the answer is "vision", skip the implementation gap flag entirely. The conceptual audit's job is coherence, not roadmap management.

### 7. Text density — redundancy between sections

When the user says "there's too much text" or the page feels heavy, the problem is usually not individual words being too long — it's **sections repeating each other**.

**Check:** For each section, write down what information it delivers in 5 words or less. Then compare:
- If two sections deliver the same summary, one should go.
- If a section's intro paragraph says the same thing as the section headline, cut the paragraph.
- If a visual component (receipt mockup, route strip, icon grid) already communicates something, the text block next to it shouldn't say it again.

**Redundancy patterns to watch for:**
- Hero headline + hero lead paragraph saying the same thing in different words
- Route strip (numbered steps) + a separate "How it works" section explaining the same steps
- Section intro paragraph that summarizes what the cards below immediately show in detail
- CTA paragraph restating the hero headline
- Fine-print repeating the eyebrow or meta description

**How to present:** List each block, its word count, and what it communicates. Flag overlaps. Recommend: delete, shorten to N words, or merge with [other block].

### 8. Card body over-explanation

Cards (feature, rail, pricing) with a heading + a paragraph are often over-explained. The heading alone frequently communicates enough. The paragraph should add **one** new detail (specific bank names, telco names, price) — not restate the heading in longer words.

**Check:** For each card: read the heading. Then read the body. If the body adds nothing the user couldn't infer from the heading, cut it to one short line or remove it entirely.

### 9. Corridor/country specificity — pinned vs. agnostic

Check whether the page is pinned to a specific country/currency when the product (or vision) serves multiple corridors. If the user wants the page to be corridor-agnostic, grep for all country-specific references: currency symbols (₦, KES, GHS), country names, local brand names (OPay, MTN, M-Pesa), and specific city names.

**Check:** Ask the user: "Should this page be pinned to one corridor, or keep it agnostic?" If agnostic, replace all specific references with generic equivalents: "Local currency" instead of "Naira", "any bank" instead of "OPay, GTBank", "Phone top-up" instead of "MTN, Airtel, Glo".

## Output format

Present findings as a ranked table:

```
| # | Issue | Location | What it says | What's wrong | Fix |
```

Group into: **Critical** (contradictions, fabricated numbers), **Major** (frame inconsistency, step mismatches), **Minor** (eyebrow scope, tone drift).

## How this differs from a visual design audit

A visual audit (Hallmark) catches AI-slop patterns, template rhythm, nav fingerprints. This audit catches **conceptual slop** — the page *looks* fine but *says* things that don't hold together. Run both. The visual audit fixes what people see; this fixes what people understand.
