import { readFile, writeFile } from 'node:fs/promises';
import { toolDefinitions } from '../lib/tool-definitions.mjs';

const manifestUrl = new URL('../kimi.plugin.json', import.meta.url);
const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
const expected = structuredClone(manifest);
expected['x-kiki'].tools = toolDefinitions;

if (process.argv.includes('--check')) {
  if (JSON.stringify(manifest['x-kiki'].tools) !== JSON.stringify(toolDefinitions)) {
    throw new Error('kiki-cloud-runner kimi.plugin.json tools differ from lib/tool-definitions.mjs');
  }
} else {
  await writeFile(manifestUrl, JSON.stringify(expected, null, 2) + '\n', 'utf8');
}
