import { readFile, writeFile } from 'node:fs/promises';
import { TOOL_DEFINITIONS } from '../lib/definitions.mjs';

const manifestUrl = new URL('../kimi.plugin.json', import.meta.url);
const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
const expected = structuredClone(manifest);
expected['x-kiki'].tools = TOOL_DEFINITIONS;

if (process.argv.includes('--check')) {
  if (JSON.stringify(manifest['x-kiki'].tools) !== JSON.stringify(TOOL_DEFINITIONS)) {
    throw new Error('kiki-visual-brief kimi.plugin.json tools differ from lib/definitions.mjs');
  }
} else {
  await writeFile(manifestUrl, JSON.stringify(expected, null, 2) + '\n', 'utf8');
}
