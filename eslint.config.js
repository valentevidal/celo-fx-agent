// Flat ESLint config (ESLint 9 + typescript-eslint).
//
// Currently report-only in CI (see .github/workflows/ci.yml `continue-on-error`).
// Rules are intentionally conservative so the first rollout is mostly noise-free;
// tighten them and make lint a hard gate once the codebase is swept clean.
const js = require('@eslint/js');
const tseslint = require('typescript-eslint');
const globals = require('globals');

module.exports = tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'public/**',
      'contracts/**',
      '.agents/**',
      'video/**',
      'assets/**',
      'functions/**',
      'scripts/**',
      'build-blog.js',
      '**/*.cjs',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // The codebase leans on `any` at partner boundaries; do not block on it yet.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
);
