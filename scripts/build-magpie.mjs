import { resolve } from 'node:path';
import { bundlePlugin } from './build-media.mjs';

await bundlePlugin({
  pluginsRoot: resolve('plugins'), pluginId: 'magpie-bridge',
  generator: 'build-magpie', check: process.argv.includes('--check'),
  // Escape multiline SDK templates so their whitespace stays inside string literals.
  supported: { 'template-literal': false },
});
