// Strict anti-slop Oxlint baseline adopting:
// - @cloudflare/oxlint-config (includes @nkzw/oxlint-config + 12 quality/* anti-slop rules + type-aware checks)
// - @interfere/landmines (testing hygiene subset only: 5 rules)
// - Ultracite binary-rule philosophy: 0 warnings, and no max-lines / max-lines-per-function fragmentation rules.
import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  ...cloudflare,
  ignorePatterns: ['**/node_modules/**', '**/dist/**'],
  jsPlugins: [
    ...(cloudflare.jsPlugins ?? []),
    { name: 'landmines', specifier: '@interfere/landmines' },
  ],
  rules: {
    ...cloudflare.rules,
    'landmines/no-fixed-sleep': 'error',
    'landmines/no-flake-masking': 'error',
    'landmines/no-test-doubles': 'error',
    'landmines/no-unsignaled-poll': 'error',
    'landmines/strict-msw': 'error',
  },
});
