import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { handlePanelRequest, register } from '../entry.mjs';
import { CANONICAL_FOUR_BLOCK_SOURCE, COMPONENT_CATALOG, COMPONENT_FAMILY_COUNT } from '../lib/brief_compiler/catalog.mjs';
import { auditDerivedPalette, deriveShellPalette, SHELL_CATALOG } from '../lib/brief_compiler/themes.mjs';
import { TOOL_DEFINITIONS } from '../lib/definitions.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, '..');
const BRIEF_CLI = path.join(PLUGIN_ROOT, 'lib', 'brief_compiler', 'brief_cli.mjs');
const RENDER_PY = path.join(PLUGIN_ROOT, 'lib', 'py', 'render_brief.py');
const PACK_SHOTS_PY = path.join(PLUGIN_ROOT, 'lib', 'py', 'pack_screenshots.py');

function createRegisteredTools() {
  const tools = new Map();
  register({
    registerTool(def, fn) {
      tools.set(def.name, { def, fn });
    },
  });
  return tools;
}

test('manifest registration matches TOOL_DEFINITIONS exactly and exposes all 3 tools', () => {
  const manifest = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, 'kimi.plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'kiki-visual-brief');
  assert.equal(manifest.version, '0.4.4');
  assert.deepEqual(manifest['x-kiki'].tools, TOOL_DEFINITIONS);

  const tools = createRegisteredTools();
  assert.deepEqual([...tools.keys()], ['brief_catalog', 'brief_compile', 'brief_render']);
  for (const def of TOOL_DEFINITIONS) {
    assert.deepEqual(tools.get(def.name).def, def);
    assert.equal(typeof tools.get(def.name).fn, 'function');
  }
});

test('brief_catalog exposes all 8 shells, 15 legacy aliases, dynamic component counts, and query filters', async () => {
  const tools = createRegisteredTools();
  const catalogTool = tools.get('brief_catalog').fn;

  const allRes = await catalogTool({ section: 'all' }, {});
  assert.equal(allRes.isError, undefined);
  const all = JSON.parse(allRes.output);
  assert.equal(all.themes.length, 8);
  assert.equal(Object.keys(all.aliases).length, 15);
  assert.equal(all.componentCount, COMPONENT_CATALOG.length);
  assert.equal(all.familyCount, COMPONENT_FAMILY_COUNT);
  assert.ok(all.epistemicPatterns?.frontmatter?.completeness_proof);
  assert.ok(all.presets.length >= 4);

  const aliasRes = JSON.parse((await catalogTool({ section: 'themes', query: 'ft-salmon' }, {})).output);
  assert.equal(aliasRes.matchedAlias?.shell, 'broadsheet-gazette');
  assert.equal(aliasRes.matchedAlias?.variant, 'salmon');
  assert.equal(aliasRes.themes.length, 1);
  assert.equal(aliasRes.themes[0].id, 'broadsheet-gazette');
});

test('brief_compile renders all 8 heterogeneous shells, legacy aliases, auto routing, OKLCH hue contrast, and legacy JSON', async () => {
  const tools = createRegisteredTools();
  const compileTool = tools.get('brief_compile').fn;

  // 1. Compile canonical 4-block source across all 8 shells with distinct macro DOMs & verified ownership
  const shellHtmlSnippets = new Set();
  for (const shell of SHELL_CATALOG) {
    const res = await compileTool(
      { source: CANONICAL_FOUR_BLOCK_SOURCE, theme: shell.id, layout: 'sheet' },
      { settings: { defaultTheme: 'auto', defaultLayout: 'auto' } },
    );
    assert.equal(res.isError, undefined, `Shell ${shell.id} failed: ${res.output}`);
    const parsed = JSON.parse(res.output);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.shell, shell.id);
    assert.equal(parsed.ownership.ok, true);
    assert.match(parsed.html, new RegExp(`shell-${shell.id}`));
    assert.match(parsed.html, /id="poster-card"/);
    shellHtmlSnippets.add(parsed.html.slice(0, 4000));
  }
  assert.equal(shellHtmlSnippets.size, 8, 'All 8 structural shells must produce distinct compiled output');

  // 2. Legacy alias resolution + OKLCH 360 -> 0 hue normalization + dry-run return_html=false
  const aliasDry = JSON.parse((await compileTool(
    { source: CANONICAL_FOUR_BLOCK_SOURCE, theme: 'ft-salmon', accentHue: 360, return_html: false },
    {},
  )).output);
  assert.equal(aliasDry.ok, true);
  assert.equal(aliasDry.shell, 'broadsheet-gazette');
  assert.equal(aliasDry.variant, 'salmon');
  assert.equal(aliasDry.accentHue, 0);
  assert.equal(aliasDry.html, undefined);

  // 3. Auto routing forces content classification even when frontmatter has an explicit theme
  const autoRes = JSON.parse((await compileTool(
    { source: CANONICAL_FOUR_BLOCK_SOURCE, theme: 'auto', return_html: false },
    {},
  )).output);
  assert.equal(autoRes.ok, true);
  assert.equal(autoRes.requestedTheme, 'auto');
  assert.ok(SHELL_CATALOG.some((s) => s.id === autoRes.shell));

  // 4. OKLCH surface palette solver stays contrast-valid across hue sweep for every shell
  for (const shell of SHELL_CATALOG) {
    for (const hue of [0, 90, 180, 270]) {
      const pal = deriveShellPalette(shell.id, shell.defaultVariant, hue);
      const audit = auditDerivedPalette(pal);
      assert.equal(audit.ok, true, `OKLCH contrast audit failed for ${shell.id} hue=${hue}: ${JSON.stringify(audit.failures)}`);
    }
  }

  // 5. Legacy v0.3 JSON input compiles cleanly
  const legacyJson = JSON.stringify({
    title: 'Legacy JSON Brief',
    verdict: 'Backward compatible JSON manifests compile cleanly.',
    layout: 'compact',
    blocks: [
      {
        kind: 'kpi_grid',
        title: 'Runtime Metrics',
        items: [{ label: 'Availability', value: '99.9%', tone: 'ok' }],
      },
    ],
  });
  const legacyRes = JSON.parse((await compileTool({ source: legacyJson }, {})).output);
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.layout, 'compact');
  assert.match(legacyRes.html, /Legacy JSON Brief/);
});

test('RSI-7 proportion arithmetic gate enforces exact ratios while ignoring URLs, dates, code, 24/7, and quotes', async () => {
  const tools = createRegisteredTools();
  const compileTool = tools.get('brief_compile').fn;

  // 1. Valid ratios + non-proportion traps (dates, URLs, 24/7, 16/9, inline code, quote) -> PASS
  const validSource = `---
title: 算术一致性校验通过样例
layout: compact
verdict: 实测命中 16/30（53.3%），复核率 50%（10/20），监控 24/7 运行，日期 2026/12/01，画幅 16/9，参考 https://example.com/a/1/2 ，代码 \`1/2 (99%)\`。
---

:::quote[Original Source]{source="Archive"}
原话引用不受比例校验误拦：16/30 (99.9%)。
:::
`;
  const okRes = await compileTool({ source: validSource, return_html: false }, {});
  assert.equal(okRes.isError, undefined, `Expected valid proportion brief to pass, got: ${okRes.output}`);
  assert.equal(JSON.parse(okRes.output).ok, true);

  // 2. Mismatched percentage (16/30 = 53.3%, written 56.7%) -> REJECTED
  const mismatchSource = `---
title: 比例算术错误样例
layout: compact
verdict: 抽样命中 **16/30**（56.7%）。
---

正文说明。
`;
  const mismatchRes = await compileTool({ source: mismatchSource, return_html: false }, {});
  assert.equal(mismatchRes.isError, true);
  const mismatchErr = JSON.parse(mismatchRes.output);
  assert.equal(mismatchErr.kind, 'proportion_math_mismatch');
  assert.match(mismatchErr.error, /53\.3%/);

  // 3. Zero denominator -> REJECTED
  const zeroDenomSource = `---
title: 零分母样例
layout: compact
verdict: 异常比率 5/0 = 100%。
---

正文说明。
`;
  const zeroRes = await compileTool({ source: zeroDenomSource, return_html: false }, {});
  assert.equal(zeroRes.isError, true);
  assert.equal(JSON.parse(zeroRes.output).kind, 'proportion_zero_denominator');
});

test('RSI-6 scarcity claim gate flags unverified claims, enforces strict_epistemic, rejects placeholder proofs, and catches contradictions', async () => {
  const tools = createRegisteredTools();
  const compileTool = tools.get('brief_compile').fn;

  // 1. Default mode: unverified scarcity claim emits SCARCITY_CLAIM_UNVERIFIED warning
  const unverifiedSrc = `---
title: 样本检索快报
layout: compact
verdict: 本次检索确认该资料全网唯一且仅 1 页。
---

正文说明。
`;
  const warnRes = JSON.parse((await compileTool({ source: unverifiedSrc, return_html: false }, {})).output);
  assert.equal(warnRes.ok, true);
  assert.ok(warnRes.warnings.some((w) => w.code === 'SCARCITY_CLAIM_UNVERIFIED'));
  assert.ok(warnRes.posterWarnings.some((w) => w.code === 'SCARCITY_CLAIM_UNVERIFIED'));

  // 2. strict_epistemic: true -> hard error without proof
  const strictSrc = `---
title: 严格实证快报
layout: compact
strict_epistemic: true
verdict: 该结论全网唯一。
---

正文说明。
`;
  const strictRes = await compileTool({ source: strictSrc, return_html: false }, {});
  assert.equal(strictRes.isError, true);
  assert.equal(JSON.parse(strictRes.output).kind, 'scarcity_claim_unverified');

  // 3. Placeholder proof ("verified") does NOT clear strict_epistemic
  const placeholderProofSrc = `---
title: 占位证明测试
layout: compact
strict_epistemic: true
completeness_proof: verified
verdict: 该文档仅 1 页。
---

正文说明。
`;
  const placeholderRes = await compileTool({ source: placeholderProofSrc, return_html: false }, {});
  assert.equal(placeholderRes.isError, true);
  assert.equal(JSON.parse(placeholderRes.output).kind, 'scarcity_claim_unverified');

  // 4. Substantive proof clears strict_epistemic and warnings
  const validProofSrc = `---
title: 已核实完备性快报
layout: compact
strict_epistemic: true
completeness_proof: 已展开原帖全部 0 条作者自评并核对文档共 1 页（example.com/item/1）。
verdict: 该文档仅 1 页。
---

正文说明。
`;
  const proofOk = await compileTool({ source: validProofSrc, return_html: false }, {});
  assert.equal(proofOk.isError, undefined, `Expected substantive proof to pass: ${proofOk.output}`);
  const proofParsed = JSON.parse(proofOk.output);
  assert.equal(proofParsed.warnings.filter((w) => w.code === 'SCARCITY_CLAIM_UNVERIFIED').length, 0);

  // 5. Proof contradicting claim ("仅 1 页" vs "共 4 页") -> hard scarcity_claim_contradiction error
  const contradictSrc = `---
title: 矛盾证明测试
layout: compact
completeness_proof: 实抓原帖与自评共 4 页（page_01 到 page_04）。
verdict: 该文档仅 1 页。
---

正文说明。
`;
  const contraRes = await compileTool({ source: contradictSrc, return_html: false }, {});
  assert.equal(contraRes.isError, true);
  assert.equal(JSON.parse(contraRes.output).kind, 'scarcity_claim_contradiction');
});

test('handlePanelRequest compiles purely in-memory, separates static preview from interactive export, and enforces size/action limits', async () => {
  const presets = await handlePanelRequest('presets', {}, {});
  assert.equal(presets.ok, true);
  assert.equal(presets.themes.length, 8);
  assert.ok(presets.presets.length >= 4);

  const catalog = await handlePanelRequest('catalog', { section: 'components' }, {});
  assert.equal(catalog.ok, true);
  assert.equal(catalog.componentCount, COMPONENT_CATALOG.length);

  // Interactive preset (contains terminal block) returns script-free preview html AND interactive exportHtml
  const interactivePreset = presets.presets.find((p) => p.id === 'obsidian-arch');
  assert.ok(interactivePreset);
  const compiled = await handlePanelRequest('compile', { source: interactivePreset.source }, {});
  assert.equal(compiled.ok, true);
  assert.equal(compiled.hasInteractiveExport, true);
  assert.doesNotMatch(compiled.html, /<script>/, 'Static sandbox preview HTML must contain no <script>');
  assert.match(compiled.exportHtml, /<script>/, 'Interactive export HTML should include copy/lightbox script');

  // Oversized source rejected cleanly
  const tooBig = await handlePanelRequest('compile', { source: 'x'.repeat(270_000) }, {});
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.error, /256 KiB/);

  // Unknown panel action rejects
  await assert.rejects(() => handlePanelRequest('delete_disk', {}, {}), /Unsupported panel action/);
});

test('brief_render guards missing files and precompiled HTML overrides; brief_cli compiles to temp workspace', async () => {
  const tools = createRegisteredTools();
  const renderTool = tools.get('brief_render').fn;
  const dir = mkdtempSync(path.join(tmpdir(), 'kiki-visual-brief-test-'));
  try {
    // 1. Missing input file -> structured error without spawning Python
    const missingRes = await renderTool({
      input_path: path.join(dir, 'does-not-exist.brief.mdx'),
      output_html: path.join(dir, 'out.html'),
      poster_out: path.join(dir, 'out.poster.png'),
    }, {});
    assert.equal(missingRes.isError, true);
    assert.match(JSON.parse(missingRes.output).error, /Input file not found/);

    // 2. Precompiled HTML with theme override -> rejected before spawning Python
    const htmlIn = path.join(dir, 'precompiled.html');
    writeFileSync(htmlIn, '<!doctype html><html><body><div id="poster-card">ok</div></body></html>', 'utf8');
    const htmlOverrideRes = await renderTool({
      input_path: htmlIn,
      output_html: path.join(dir, 'out.html'),
      poster_out: path.join(dir, 'out.poster.png'),
      theme: 'swiss-ink-grid',
    }, {});
    assert.equal(htmlOverrideRes.isError, true);
    assert.match(JSON.parse(htmlOverrideRes.output).error, /requires BriefMark/);

    // 3. brief_cli.mjs compiles .brief.mdx to offline HTML and emits structured JSON receipt
    const mdxPath = path.join(dir, 'sample.brief.mdx');
    const outHtml = path.join(dir, 'sample.html');
    writeFileSync(mdxPath, CANONICAL_FOUR_BLOCK_SOURCE, 'utf8');
    const cli = spawnSync(process.execPath, [BRIEF_CLI, mdxPath, '--out', outHtml, '--json-receipt'], {
      encoding: 'utf8',
    });
    assert.equal(cli.status, 0, `brief_cli failed: ${cli.stderr}`);
    const receipt = JSON.parse(cli.stdout);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.ownership.ok, true);
    assert.ok(existsSync(outHtml));
    assert.match(readFileSync(outHtml, 'utf8'), /id="poster-card"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('panel.html is self-contained, panel-kit synced, emoji-free, and valid JS; bundled python scripts exist', () => {
  const html = readFileSync(path.join(PLUGIN_ROOT, 'panel.html'), 'utf8');
  assert.match(html, /\/\* @kiki-panel-kit:theme:start \*\//);
  assert.match(html, /\/\* @kiki-panel-kit:runtime:start \*\//);
  assert.match(html, /KikiPanelKit\.createPanelClient\(/);
  assert.match(html, /KikiPanelKit\.copyTextSafe\(/);
  assert.doesNotMatch(html, /<link\b[^>]+rel=["']stylesheet["']/i, 'panel.html must be self-contained without external CSS');
  assert.doesNotMatch(html, /<script\b[^>]+src=/i, 'panel.html must be self-contained without external JS');
  assert.equal(/\p{Extended_Pictographic}/u.test(html), false, 'panel.html must contain zero Emoji');

  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(scriptMatch, 'panel.html must contain an inline <script>');
  assert.doesNotThrow(() => new vm.Script(scriptMatch[1], { filename: 'kiki-visual-brief/panel.html' }));

  assert.ok(existsSync(RENDER_PY), 'lib/py/render_brief.py must exist');
  assert.ok(existsSync(PACK_SHOTS_PY), 'lib/py/pack_screenshots.py must exist');
});
