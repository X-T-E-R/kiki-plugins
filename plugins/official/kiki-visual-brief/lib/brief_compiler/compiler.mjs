/**
 * BriefMark Deterministic Compiler v2 (Single Source of Truth).
 * Pipeline:
 *   BriefMark lexer / legacy JSON reader
 *   -> normalized IR + resolve {shell, variant, accentHue, layout, reason}
 *   -> assignBlockIds (b1..bN) + buildPosterGroups
 *   -> shell.plan(posterGroups, meta, layout)
 *   -> shell.compose(plan, meta, renderBlock, outputMode)
 *   -> OKLCH palette vars + per-shell CSS + component CSS + offline document envelope
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeAttr, escapeHtml, scanRawMarkdownEmphasisLeaks } from './escape.mjs';
import { lexBriefMark } from './lexer.mjs';
import { buildIR, buildIRFromLegacyJson, BriefValidationError } from './ir.mjs';
import { validateIRClaims } from './claims_gate.mjs';
import {
  deriveShellPalette,
  extractShellCss,
  serializePaletteCssVars,
} from './themes.mjs';
import {
  assignBlockIds,
  buildPosterGroups,
  verifyOwnershipIntegrity,
} from './planner.mjs';
import { getShellComposer } from './shells/index.mjs';
import {
  renderBars,
  renderCatbar,
  renderCompare,
  renderDumbbell,
  renderFact,
  renderFunnel,
  renderKpi,
  renderLayers,
  renderQuota,
  renderSteps,
  renderTable,
  renderTimeline,
  renderTracker,
} from './renderers/data_primitives.mjs';
import {
  renderCode,
  renderFiles,
  renderFlow,
  renderTerminal,
} from './renderers/code_and_flow.mjs';
import {
  renderAnnotated,
  renderBadges,
  renderCallout,
  renderHeading,
  renderImage,
  renderList,
  renderMath,
  renderProse,
  renderProsCons,
  renderQuadrant,
  renderQuote,
  renderShots,
  renderSpecs,
} from './renderers/editorial_and_visual.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ASSET_CACHE = new Map();
const SHELL_CSS_CACHE = new Map();

function resolveAssetsDir(explicitDir) {
  if (explicitDir && fs.existsSync(explicitDir)) return explicitDir;
  const candidates = [
    path.resolve(__dirname, '../../assets'),
    path.resolve(__dirname, '../assets'),
    path.resolve(__dirname, './assets'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'brief-themes.css'))) return dir;
  }
  throw new Error(`Unable to locate brief-themes.css in: ${candidates.join(', ')}`);
}

function loadAsset(assetsDir, filename) {
  const full = path.join(assetsDir, filename);
  const cached = ASSET_CACHE.get(full);
  if (cached !== undefined) return cached;
  const text = fs.readFileSync(full, 'utf8');
  ASSET_CACHE.set(full, text);
  return text;
}

function loadShellCss(assetsDir, shellId) {
  const key = `${assetsDir}|${shellId}`;
  const cached = SHELL_CSS_CACHE.get(key);
  if (cached !== undefined) return cached;
  const allShellsCss = loadAsset(assetsDir, 'brief-themes.css');
  const extracted = extractShellCss(allShellsCss, shellId);
  SHELL_CSS_CACHE.set(key, extracted);
  return extracted;
}

export function clearCompilerCaches() {
  ASSET_CACHE.clear();
  SHELL_CSS_CACHE.clear();
}

const BLOCK_RENDERERS = {
  kpi: renderKpi,
  fact: renderFact,
  bars: renderBars,
  quota: renderQuota,
  dumbbell: renderDumbbell,
  catbar: renderCatbar,
  tracker: renderTracker,
  compare: renderCompare,
  layers: renderLayers,
  funnel: renderFunnel,
  timeline: renderTimeline,
  steps: renderSteps,
  table: renderTable,
  code: renderCode,
  terminal: renderTerminal,
  files: renderFiles,
  flow: renderFlow,
  quote: renderQuote,
  'pros-cons': renderProsCons,
  annotated: renderAnnotated,
  shots: renderShots,
  quadrant: renderQuadrant,
  specs: renderSpecs,
  callout: renderCallout,
  badges: renderBadges,
  math: renderMath,
  prose: renderProse,
  heading: renderHeading,
  list: renderList,
  image: renderImage,
};

function renderSingleBlock(block, ctx) {
  const fn = BLOCK_RENDERERS[block.kind || block.type];
  if (!fn) {
    throw new BriefValidationError(`No renderer registered for block kind "${block.kind || block.type}"`, {
      line: block.line,
      kind: block.kind || block.type,
    });
  }
  return fn(block, ctx);
}

/**
 * Render normalized IR through the resolved Macro-Topology Shell composer.
 */
export function renderIR(ir, options = {}) {
  const assetsDir = resolveAssetsDir(options.assetsDir);
  const shellTpl = loadAsset(assetsDir, 'brief-shell.html');
  const componentsCss = loadAsset(assetsDir, 'brief-components.css');

  const shellId = ir.meta.shell || ir.meta.theme || 'swiss-ink-grid';
  const variantId = ir.meta.variant || 'signal';
  const accentHue = ir.meta.accentHue ?? null;
  const layout = ir.meta.layout || 'compact';
  const outputMode = options.outputMode || 'poster';

  const palette = ir.resolved?.palette || deriveShellPalette(shellId, variantId, accentHue);
  const paletteCss = serializePaletteCssVars(palette);
  const shellCss = loadShellCss(assetsDir, shellId);

  // Assign source-order IDs b1..bN BEFORE routing so every block has strictly ONE physical owner
  const { posterBlocks, deepBlocks } = assignBlockIds(ir.blocks);
  const posterGroups = buildPosterGroups(posterBlocks);

  const renderBlockForShell = (block, ctx) =>
    renderSingleBlock(block, {
      ...ctx,
      includeInteractiveScript: options.includeInteractiveScript !== false,
    });

  const composer = getShellComposer(shellId);
  const plan = composer.plan(posterGroups, ir.meta, layout);
  const posterInner = composer.compose(plan, ir.meta, renderBlockForShell, outputMode);

  const hasDeepDive = deepBlocks.length > 0;
  const deepCtx = {
    shell: shellId,
    morphology: composer.morphology,
    region: 'deep-dive',
    slotWidthPx: 680,
    layout,
    outputMode: 'html',
    includeInteractiveScript: options.includeInteractiveScript !== false,
  };
  const deepDiveHtml = hasDeepDive
    ? `<section id="deep-dive" class="deep-dive-only">${deepBlocks.map((b) => `<div class="vb-owned" data-block-id="${escapeAttr(b.id)}" data-block-kind="${escapeAttr(b.kind || b.type)}" data-region="deep-dive">${renderSingleBlock(b, deepCtx)}</div>`).join('\n')}</section>`
    : '';

  const ownership = verifyOwnershipIntegrity(posterBlocks, deepBlocks, posterInner, deepDiveHtml);
  if (!ownership.ok) {
    throw new BriefValidationError(
      `Ownership invariant violated on shell "${shellId}": dup=${ownership.duplicates.join(',')}, missing=${ownership.missingPoster.join(',')}`,
      { line: 1, kind: 'shell', field: shellId }
    );
  }

  const needsInteractiveScript = options.includeInteractiveScript !== false && (
    hasDeepDive ||
    ir.blocks.some((b) => b.kind === 'terminal' || b.kind === 'annotated' || b.kind === 'shots')
  );

  const lightboxHtml = needsInteractiveScript
    ? `<div id="shot-lightbox" class="shot-lightbox deep-dive-only" hidden><img data-lightbox-img="true" alt=""><div class="shot-lightbox-cap"></div></div>` +
      `<script>(function(){document.querySelectorAll('.copy-btn').forEach(function(btn){btn.addEventListener('click',function(){var txt=btn.getAttribute('data-copy')||'';if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(txt).then(function(){btn.textContent='已复制';setTimeout(function(){btn.textContent='复制命令';},1200);}).catch(function(){});}});});var lb=document.getElementById('shot-lightbox');if(lb){var img=lb.querySelector('img');var cap=lb.querySelector('.shot-lightbox-cap');document.querySelectorAll('.vb-annot-stage img,.vb-shot-card img').forEach(function(el){el.style.cursor='zoom-in';el.addEventListener('click',function(){img.src=el.src;cap.textContent=el.alt||'';lb.hidden=false;});});lb.addEventListener('click',function(){lb.hidden=true;});}})();</script>`
    : '';

  const suppressOrnamentClass = options.suppressOrnament ? ' suppress-ornament' : '';
  const themeCssBundle = `${paletteCss}\n\n${shellCss}`;

  const replacements = {
    '{{TITLE}}': escapeHtml(ir.meta.title),
    '{{SHELL_CLASS}}': escapeAttr(`shell-${shellId} variant-${variantId}${suppressOrnamentClass}`),
    '{{SHELL_ID}}': escapeAttr(shellId),
    '{{VARIANT_ID}}': escapeAttr(variantId),
    '{{LAYOUT}}': escapeAttr(layout),
    '{{DEEP_DIVE_CLASS}}': hasDeepDive ? ' has-deep-dive' : '',
    '{{THEME_CSS}}': themeCssBundle,
    '{{COMPONENTS_CSS}}': componentsCss,
    '{{POSTER_HTML}}': posterInner,
    '{{DEEP_DIVE_HTML}}': deepDiveHtml,
    '{{LIGHTBOX_HTML}}': lightboxHtml,
  };

  // Single-pass callback replacement: prevents JS `$&`/`$'`/`$$` expansion and double substitution
  const html = shellTpl.replace(/\{\{[A-Z0-9_]+\}\}/g, (token) => (
    Object.prototype.hasOwnProperty.call(replacements, token) ? replacements[token] : token
  ));

  const posterWarnings = scanRawMarkdownEmphasisLeaks(posterInner, { scope: 'poster' });
  const deepWarnings = hasDeepDive ? scanRawMarkdownEmphasisLeaks(deepDiveHtml, { scope: 'deep-dive' }) : [];
  const warnings = [...posterWarnings, ...deepWarnings];

  return { html, plan, ownership, warnings, posterWarnings };
}

/**
 * Pure in-memory BriefMark compilation entrypoint (safe for panel & brief_compile tool).
 */
export function compileBriefMark(sourceText, options = {}) {
  const t0 = performance.now();
  const trimmed = String(sourceText ?? '').trim();
  let ir;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new BriefValidationError(`line 1 [block:json].root: invalid JSON (${err.message})`, { line: 1, kind: 'json', field: 'root' });
    }
    ir = buildIRFromLegacyJson(parsed, options);
  } else {
    const lexed = lexBriefMark(sourceText);
    ir = buildIR(lexed, options);
  }

  const claimCheck = validateIRClaims(ir);
  const { html, ownership, warnings: renderWarnings, posterWarnings: renderPosterWarnings } = renderIR(ir, options);
  const warnings = [...claimCheck.warnings, ...renderWarnings];
  const posterWarnings = [...claimCheck.posterWarnings, ...renderPosterWarnings];
  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

  const blockCounts = {};
  for (const b of ir.blocks) {
    const k = b.kind || b.type;
    blockCounts[k] = (blockCounts[k] || 0) + 1;
  }

  return {
    ok: true,
    html,
    htmlBytes: Buffer.byteLength(html, 'utf8'),
    elapsedMs,
    meta: ir.meta,
    shell: ir.meta.shell,
    variant: ir.meta.variant,
    accentHue: ir.meta.accentHue,
    requestedTheme: ir.meta.requestedTheme,
    reason: ir.meta.reason,
    ownership,
    warnings,
    posterWarnings,
    blockCount: ir.blocks.length,
    blockCounts,
    hasDeepDive: ir.blocks.some((b) => b.slot === 'deep-dive'),
  };
}

/**
 * Compile a BriefMark / JSON file on disk (enables workspace-bounded local image inlining).
 */
export function compileBriefFile(inputPath, options = {}) {
  const absInput = path.resolve(inputPath);
  const raw = fs.readFileSync(absInput, 'utf8');
  return compileBriefMark(raw, {
    ...options,
    allowLocalImages: options.allowLocalImages !== false,
    baseDir: path.dirname(absInput),
  });
}

export { BriefValidationError };
