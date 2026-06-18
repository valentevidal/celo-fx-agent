import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Concatenated source of every .ts file under src/ (recursively). Use this
 * for "the codebase must / must not contain X" assertions instead of reading
 * a single file, so checks survive the modularization refactor (a symbol can
 * move from index.ts into its own module without breaking the test).
 */
export function readSrcText(srcDir = new URL('../../src/', import.meta.url).pathname): string {
  const parts: string[] = [];

  function walk(dir: string): void {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (entry.endsWith('.ts')) {
        parts.push(readFileSync(full, 'utf8'));
      }
    }
  }

  walk(srcDir);
  return parts.join('\n');
}
