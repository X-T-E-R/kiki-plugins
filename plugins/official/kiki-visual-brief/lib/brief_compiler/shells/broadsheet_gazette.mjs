/**
 * Shell 2: `broadsheet-gazette` (M09 Editorial Broadsheet & Data Gazette)
 * - Ruled newspaper page: centered nameplate (if authored) + 3px/3px/1px double flag rule
 * - Full-width serif H1 + verdict/lead with one 3px rubric bar
 * - Sheet: two independently flowing columns 7fr | 5fr, gap:0, 1px vertical column rule (data | analysis)
 *   - If all on one side & n>=2, split ordered list at ceil(n/2); if n===1, single full-width lead article
 * - Compact: headline + lead -> inline fact ledger (data) -> single horizontal rule -> analysis
 * - ZERO 4-sided card cages around prose or charts
 */

import { renderFooterValues } from '../planner.mjs';
import { renderGroup, renderInlineBlockText, renderMetaLine, renderPosterH1 } from './shared.mjs';

const DATA_KINDS = new Set([
  'kpi', 'fact', 'bars', 'quota', 'dumbbell', 'catbar', 'tracker',
  'funnel', 'table', 'compare', 'quadrant', 'annotated', 'shots', 'image', 'specs', 'math',
]);

function splitBandIntoColumns(groups) {
  if (groups.length <= 1) {
    return { mode: 'single', items: groups };
  }
  const dataCol = [];
  const analysisCol = [];
  for (const g of groups) {
    if (DATA_KINDS.has(g.kind)) dataCol.push(g);
    else analysisCol.push(g);
  }
  if (dataCol.length === 0 || analysisCol.length === 0) {
    const cut = Math.ceil(groups.length / 2);
    return {
      mode: 'two-col',
      left: groups.slice(0, cut),
      right: groups.slice(cut),
    };
  }
  return { mode: 'two-col', left: dataCol, right: analysisCol };
}

export function planBroadsheetGazette(posterGroups, meta, layout) {
  // Split posterGroups around explicit barriers (`::full::` or authored `spread`) so explicit barriers stay in place
  const bands = [];
  let unpinnedRun = [];

  const flushRun = () => {
    if (unpinnedRun.length === 0) return;
    bands.push(splitBandIntoColumns(unpinnedRun));
    unpinnedRun = [];
  };

  for (const g of posterGroups) {
    if (g.barrier) {
      flushRun();
      bands.push({ mode: 'barrier', items: [g] });
    } else {
      unpinnedRun.push(g);
    }
  }
  flushRun();

  return {
    shell: 'broadsheet-gazette',
    morphology: 'gazette',
    layout,
    bands,
  };
}

export function composeBroadsheetGazette(plan, meta, renderBlock, outputMode = 'poster') {
  const isSheet = plan.layout === 'sheet';
  const baseCtx = {
    shell: plan.shell,
    morphology: plan.morphology,
    layout: plan.layout,
    outputMode,
  };

  const parts = [];
  const metaBits = renderMetaLine(meta);
  const hasNameplate = metaBits.length > 0;

  if (hasNameplate) {
    parts.push(
      `<header class="gz-masthead">` +
      `<div class="poster-meta gz-edition">${metaBits.join('')}</div>` +
      `<div class="gz-double-rule" aria-hidden="true"></div>` +
      `${renderPosterH1(meta, 'gz-headline')}` +
      `${meta.subtitle ? `<p class="poster-subtitle gz-deck">${renderInlineBlockText(meta.subtitle)}</p>` : ''}` +
      `${meta.verdict ? `<p class="poster-verdict gz-lead">${renderInlineBlockText(meta.verdict)}</p>` : ''}` +
      `</header>`
    );
  } else {
    // No fake paper name or date: place flag rules cleanly around the real headline
    parts.push(
      `<header class="gz-masthead is-no-plate">` +
      `<div class="gz-double-rule" aria-hidden="true"></div>` +
      `${renderPosterH1(meta, 'gz-headline')}` +
      `${meta.subtitle ? `<p class="poster-subtitle gz-deck">${renderInlineBlockText(meta.subtitle)}</p>` : ''}` +
      `${meta.verdict ? `<p class="poster-verdict gz-lead">${renderInlineBlockText(meta.verdict)}</p>` : ''}` +
      `</header>`
    );
  }

  let ord = 1;
  for (const band of plan.bands) {
    if (band.mode === 'barrier' || band.mode === 'single') {
      const w = isSheet ? 696 : 420;
      const inner = band.items
        .map((g) => renderGroup(g, renderBlock, { ...baseCtx, region: 'gazette-lead', slotWidthPx: w, ordinal: ord++ }))
        .join('\n');
      parts.push(`<div class="gz-full-band">${inner}</div>`);
    } else if (isSheet) {
      // Two independently flowing columns 7fr | 5fr (gap:0, 1px internal vertical rule)
      // 696px inner -> left ~388px usable, right ~272px usable
      const leftHtml = band.left
        .map((g) => renderGroup(g, renderBlock, { ...baseCtx, region: 'gazette-data', slotWidthPx: 382, ordinal: ord++ }))
        .join('\n');
      const rightHtml = band.right
        .map((g) => renderGroup(g, renderBlock, { ...baseCtx, region: 'gazette-analysis', slotWidthPx: 270, ordinal: ord++ }))
        .join('\n');
      parts.push(
        `<div class="gz-columns">` +
        `<div class="gz-col gz-col-data">${leftHtml}</div>` +
        `<div class="gz-col gz-col-analysis">${rightHtml}</div>` +
        `</div>`
      );
    } else {
      // Compact: inline fact ledger (data) -> single horizontal rule -> analysis
      const dataHtml = band.left
        .map((g) => renderGroup(g, renderBlock, { ...baseCtx, region: 'gazette-data', slotWidthPx: 420, ordinal: ord++ }))
        .join('\n');
      const analysisHtml = band.right
        .map((g) => renderGroup(g, renderBlock, { ...baseCtx, region: 'gazette-analysis', slotWidthPx: 420, ordinal: ord++ }))
        .join('\n');
      parts.push(
        `<div class="gz-compact-flow">` +
        `<div class="gz-compact-ledger">${dataHtml}</div>` +
        `<hr class="gz-section-rule">` +
        `<div class="gz-compact-analysis">${analysisHtml}</div>` +
        `</div>`
      );
    }
  }

  const foot = renderFooterValues(meta);
  if (foot.left || foot.right) {
    parts.push(
      `<footer class="poster-foot gz-foot">` +
      `<span>${renderInlineBlockText(foot.left)}</span>` +
      `<span>${renderInlineBlockText(foot.right)}</span>` +
      `</footer>`
    );
  }

  return parts.join('\n');
}
