// Strict React 19 anti-slop Oxlint baseline adopting:
// - @cloudflare/oxlint-config (@nkzw/oxlint-config + 12 quality/* anti-slop rules + type-aware checks)
// - eslint-plugin-react-you-might-not-need-an-effect (all 9 rules at error)
// - @interfere/landmines (5 testing hygiene rules only)
// - Ultracite binary-rule philosophy: zero warnings, no max-lines fragmentation.
import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  ...cloudflare,
  ignorePatterns: ['**/node_modules/**', '**/dist/**'],
  jsPlugins: [
    ...(cloudflare.jsPlugins ?? []),
    'eslint-plugin-react-you-might-not-need-an-effect',
    { name: 'landmines', specifier: '@interfere/landmines' },
  ],
  rules: {
    ...cloudflare.rules,
    'react-you-might-not-need-an-effect/no-adjust-state-on-prop-change': 'error',
    'react-you-might-not-need-an-effect/no-chain-state-updates': 'error',
    'react-you-might-not-need-an-effect/no-derived-state': 'error',
    'react-you-might-not-need-an-effect/no-event-handler': 'error',
    'react-you-might-not-need-an-effect/no-external-store-subscription': 'error',
    'react-you-might-not-need-an-effect/no-initialize-state': 'error',
    'react-you-might-not-need-an-effect/no-pass-data-to-parent': 'error',
    'react-you-might-not-need-an-effect/no-pass-live-state-to-parent': 'error',
    'react-you-might-not-need-an-effect/no-reset-all-state-on-prop-change': 'error',
    'landmines/no-fixed-sleep': 'error',
    'landmines/no-flake-masking': 'error',
    'landmines/no-test-doubles': 'error',
    'landmines/no-unsignaled-poll': 'error',
    'landmines/strict-msw': 'error',
  },
});
