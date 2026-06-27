import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// AGENTS.md and CLAUDE.md must stay byte-for-byte identical. Most agents/tools read
// AGENTS.md; Claude Code auto-loads CLAUDE.md. If they drift, guidance silently exists
// in one but not the other. This test fails the build until they match again — run
// `cp AGENTS.md CLAUDE.md` (or the reverse) to fix.
test('AGENTS.md and CLAUDE.md are byte-for-byte identical', () => {
  const agents = readFileSync(new URL('../AGENTS.md', import.meta.url));
  const claude = readFileSync(new URL('../CLAUDE.md', import.meta.url));
  assert.ok(
    agents.equals(claude),
    'AGENTS.md and CLAUDE.md have diverged. Copy one over the other so they match exactly.',
  );
});
