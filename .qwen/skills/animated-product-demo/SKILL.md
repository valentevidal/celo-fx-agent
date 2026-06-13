---
name: animated-product-demo
description: Build a self-playing, looping animated demo that walks through a multi-step product flow from multiple user POVs — using CSS scene transitions, staggered reveal, and typed text effects.
source: auto-skill
extracted_at: '2026-06-12T16:07:37.278Z'
---

# Animated Product Demo

Replace a static mockup/screenshot with an interactive, auto-playing demo that walks through the actual product flow. The demo cycles through scenes showing each step from the correct user's point of view, with realistic UI components (chat bubbles, forms, buttons) that animate in.

Use this when:
- A landing page needs to show "how it works" but a static screenshot or numbered list feels dead
- The product has distinct roles (sender/receiver, buyer/seller) and the flow switches POV
- You want the hero to *demonstrate* the product instead of just describing it

## Architecture

### Scene container

A single container (`.demo-stage`) holds multiple `.demo-scene` divs stacked via `position: absolute; inset: 0`. Only one is visible at a time. Transitions use `opacity` + `translateX` — outgoing scenes slide left, incoming scenes slide right.

```css
.demo-scene {
  position: absolute;
  inset: 0;
  opacity: 0;
  transform: translateX(40px);
  transition: opacity 0.5s ease, transform 0.5s ease;
  pointer-events: none;
}
.demo-scene.active {
  opacity: 1;
  transform: translateX(0);
  pointer-events: auto;
}
.demo-scene.exit {
  opacity: 0;
  transform: translateX(-40px);
}
```

### Role indicator

A pill that shows whose POV the current scene belongs to. It transitions between states (e.g., "Sender" with dark pill → "Receiver" with green pill) using CSS transitions on background/color. This makes the POV switch explicit.

### Progress dots

One dot per scene. Active dot scales up. Completed dots fill in. Simple `.active` / `.done` classes toggled by JS.

### Orchestrator (JS)

A `goTo(index)` function that:
1. Sets `.active`/`.exit` on all scenes
2. Updates dots
3. Updates role indicator
4. Fires inline animations for the new scene (typing, stagger reveals)
5. Sets a timer for auto-advance

The function is wrapped twice — once for the animation triggers, once for click-to-advance tracking. This lets click-to-advance update the `current` index before the animation logic runs.

### Auto-loop

When the last scene finishes, show a "Restarting…" label for 2s, then `goTo(0)`. The loop runs indefinitely.

### Click to advance

A click handler on `.demo-stage` clears the auto-advance timer and either increments or wraps to 0. This gives users manual control without any UI clutter.

## Scene patterns

### Telegram chat scene

For products that live in a chat interface, render the conversation as chat bubbles:

- `.tg-msg.incoming` — grey bubble, left-aligned, with small sender label
- `.tg-msg.outgoing` — accent-colored bubble, right-aligned
- Messages start invisible (`opacity: 0; transform: translateY(8px)`) and get `.shown` added with staggered delays
- Text can be typed character-by-character using a JS interval that advances through a character array

**Typing animation pattern:**
```js
const typeSeq = ['S', 'Se', 'Sen', 'Send', 'Send $', 'Send $5', 'Send $50'];
function typeSend() {
  let i = 0;
  el.textContent = '';
  const t = setInterval(() => {
    el.textContent = typeSeq[i];
    i++;
    if (i >= typeSeq.length) clearInterval(t);
  }, 60);
}
```

**Stagger pattern for chat messages:**
```js
msgs[0].classList.add('shown'); // greeting immediately
setTimeout(() => {
  msgs[1].classList.add('shown'); // user message after delay
  startTyping();
  setTimeout(() => msgs[2].classList.add('shown'), typingDuration + 200); // bot reply
}, 800);
```

### Wallet/address display

A dark box (matching code card aesthetic) showing the holding address, network, and confirmation time. Animates in with the same `.shown` pattern.

### Delivery method selection

A row of pill buttons (Email / Telegram / Copy) where one auto-selects with a highlight. The selection animates after a delay, followed by a confirmation message.

### Payout option grid

A 2×2 grid of cards. One auto-selects (border highlight + background tint), then a detail card (bank name, account holder, account number) fades in below after a further delay.

### Paid/success screen

A large checkmark circle with `pop-in` animation + `glow-ring` pulse. Shows the final amount, destination, and settlement time.

## CSS animation primitives

Define these once in `:root` or at the top of the stylesheet:

| Name | What it does | Duration |
|---|---|---|
| `fade-up` | translateY(22px) → 0 + opacity | 380ms |
| `slide-in-left` | translateX(-28px) → 0 | 500ms |
| `slide-in-right` | translateX(28px) → 0 | 500ms |
| `pop-in` | scale(0.8) → 1.04 → 1 | 500ms |
| `code-reveal` | scale(0.85) + blur(6px) → sharp + slight overshoot | 600ms |
| `glow-ring` | box-shadow 0→10px→0 with accent color | 1800ms |
| `arrow-pulse` | translateX 0→6px→0 | 2400ms |
| `dot-blink` | opacity 1→0.3→1 | 1600ms |

All use `cubic-bezier(0.2, 0, 0, 1)` (--ease-out).

**Reduced motion:** Wrap all animations in a `@media (prefers-reduced-motion: reduce)` block that kills duration.

## Scene durations

Give each scene enough time for its animations to complete plus ~1s of reading time. Typical:

| Scene type | Duration |
|---|---|
| Chat with typing | 4000–4500ms |
| Chat with payment scan | 4500ms |
| Code reveal | 2800ms |
| /claim typing + bot reply | 2500ms |
| Payout selection | 2800ms |
| Success/paid | 3000ms |

## Common mistakes

1. **Skipping the payment step** — the demo must show HOW money moves, not just that it moves. Include wallet address, scanning, and verification.
2. **Missing code delivery** — the claim code needs to get from sender to receiver. Show the delivery method choice (email/Telegram/copy).
3. **Same POV for both sides** — the role indicator must switch when the flow changes from sender to receiver. Without it, viewers don't understand whose actions they're watching.
4. **All scenes same duration** — chat scenes with typing need more time than a simple success screen.
5. **No click-to-advance** — users who've seen the loop once need a way to skip ahead. A click handler is enough.
6. **Static text where typing should be** — the sender's message and the receiver's `/claim` command should type character by character. This creates the feeling of watching someone use the product in real-time.
