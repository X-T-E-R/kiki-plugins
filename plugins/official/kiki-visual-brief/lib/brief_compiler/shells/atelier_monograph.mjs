/**
 * Shell 7: `atelier-monograph` (M10/M12 Verso/Recto Monograph & Double-Bezel Squircle × Atelier Zero)
 * - Facing pages separated by negative space (zero hairline grid cages!)
 * - Sheet: 5fr bare verso (Roman I. + title + verdict) facing 7fr velvet recto inside the ONE concentric double-bezel focal mount (26px outer / 6px inset / 20px inner)
 * - Subsequent pairs alternate 7fr:5fr / 5fr:7fr spreads; odd closing block is an inset closing plate
 * - Singleton: ONE completed spread, zero bento below it
 * - Compact: left-aligned bare title at 82% width facing a right-aligned 88% concentric double-bezel plate on the next row
 */

import { escapeHtml } from '../escape.mjs';
import { pickFirstEligible, renderFooterValues } from '../planner.mjs';
import { renderGroup, renderInlineBlockText, renderMetaLine, renderPosterH1 } from './shared.mjs';

const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

export function planAtelierMonograph(posterGroups, meta, layout) {
  const rectoGroup = pickFirstEligible(posterGroups, [
    (g) => g.kind === 'shots',
    (g) => g.kind === 'annotated',
    (g) => g.kind === 'image',
    (g) => g.kind === 'quote',
    (g) => g.kind === 'fact',
    (g) => g.kind === 'kpi',
    () => true,
  ]);

  const claimed = new Set(rectoGroup ? [rectoGroup.id] : []);
  const rest = posterGroups.filter((g) => !claimed.has(g.id));

  // Pair remaining non-barrier groups into alternating 7:5 / 5:7 spreads; trailing odd group becomes an inset closing plate
  const spreads = [];
  if (layout === 'sheet') {
    let i = 0;
    let flip = false;
    while (i < rest.length) {
      const g = rest[i];
      if (g.barrier) {
        spreads.push({ kind: 'barrier', items: [g] });
        i += 1;
      } else if (i + 1 < rest.length && !rest[i + 1].barrier) {
        spreads.push({
          kind: flip ? 'spread-57' : 'spread-75',
          items: [g, rest[i + 1]],
        });
        flip = !flip;
        i += 2;
      } else {
        spreads.push({ kind: 'closing-inset', items: [g] });
        i += 1;
      }
    }
  } else {
    rest.forEach((g, idx) => {
      spreads.push({
        kind: idx === rest.length - 1 ? 'closing-inset' : (idx % 2 === 0 ? 'compact-verso' : 'compact-recto'),
        items: [g],
      });
    });
  }

  return {
    shell: 'atelier-monograph',
    morphology: 'atelier',
    layout,
    rectoGroup,
    spreads,
  };
}

export function composeAtelierMonograph(plan, meta, renderBlock, outputMode = 'poster') {
  const isSheet = plan.layout === 'sheet';
  const baseCtx = {
    shell: plan.shell,
    morphology: plan.morphology,
    layout: plan.layout,
    outputMode,
  };

  const parts = [];
  const metaBits = renderMetaLine(meta);
  const runningHead = metaBits.length > 0
    ? `<div class="poster-meta at-folio-head">${metaBits.join('')}</div>`
    : '';

  // Opening Verso (bare paper) + Recto (the ONE concentric 26px->20px double-bezel velvet focal mount)
  const versoHtml =
    `<header class="at-verso">` +
    `<span class="at-roman micro-tag">I.</span>` +
    `${renderPosterH1(meta, 'at-title')}` +
    `${meta.subtitle ? `<p class="poster-subtitle at-sub">${renderInlineBlockText(meta.subtitle)}</p>` : ''}` +
    `${meta.verdict ? `<p class="poster-verdict at-verdict">${renderInlineBlockText(meta.verdict)}</p>` : ''}` +
    `</header>`;

  let rectoHtml = '';
  if (plan.rectoGroup) {
    const rectoW = isSheet ? 356 : 336;
    const inner = renderGroup(plan.rectoGroup, renderBlock, {
      ...baseCtx,
      region: 'atelier-recto',
      slotWidthPx: rectoW,
      ordinal: 1,
    });
    rectoHtml =
      `<section class="at-recto-bezel" data-style-layer="bezel">` +
      `<div class="at-recto-core" data-style-layer="core">${inner}</div>` +
      `</section>`;
  }

  parts.push(`${runningHead}<div class="at-opening-spread${rectoHtml ? '' : ' is-solo'}">${versoHtml}${rectoHtml}</div>`);

  // Subsequent alternating spreads (zero grid rules; breathing space separates them)
  let romanIdx = 1;
  for (const sp of plan.spreads) {
    const numA = ROMAN[romanIdx] || String(romanIdx + 1);
    if (sp.kind === 'spread-75' || sp.kind === 'spread-57') {
      const [gA, gB] = sp.items;
      const numB = ROMAN[romanIdx + 1] || String(romanIdx + 2);
      const wA = sp.kind === 'spread-75' ? 390 : 276;
      const wB = sp.kind === 'spread-75' ? 276 : 390;
      const hA = renderGroup(gA, renderBlock, { ...baseCtx, region: 'atelier-spread', slotWidthPx: wA, ordinal: romanIdx + 1 });
      const hB = renderGroup(gB, renderBlock, { ...baseCtx, region: 'atelier-spread', slotWidthPx: wB, ordinal: romanIdx + 2 });
      parts.push(
        `<div class="at-spread ${sp.kind}">` +
        `<section class="at-leaf"><span class="at-roman-ink micro-tag">${escapeHtml(numA)}.</span>${hA}</section>` +
        `<section class="at-leaf is-tinted"><span class="at-roman-ink micro-tag">${escapeHtml(numB)}.</span>${hB}</section>` +
        `</div>`
      );
      romanIdx += 2;
    } else if (sp.kind === 'closing-inset') {
      const g = sp.items[0];
      const w = isSheet ? 554 : 368;
      const h = renderGroup(g, renderBlock, { ...baseCtx, region: 'atelier-closing', slotWidthPx: w, ordinal: romanIdx + 1 });
      parts.push(
        `<section class="at-closing-inset">` +
        `<span class="at-roman-ink micro-tag">${escapeHtml(numA)}.</span>${h}` +
        `</section>`
      );
      romanIdx += 1;
    } else {
      const g = sp.items[0];
      const w = isSheet ? 688 : 368;
      const sideCls = sp.kind === 'compact-verso' ? ' is-verso' : sp.kind === 'compact-recto' ? ' is-recto' : '';
      const h = renderGroup(g, renderBlock, { ...baseCtx, region: 'atelier-plate', slotWidthPx: w, ordinal: romanIdx + 1 });
      parts.push(
        `<section class="at-plate-row${sideCls}">` +
        `<span class="at-roman-ink micro-tag">${escapeHtml(numA)}.</span>${h}` +
        `</section>`
      );
      romanIdx += 1;
    }
  }

  const foot = renderFooterValues(meta);
  if (foot.left || foot.right) {
    parts.push(
      `<footer class="poster-foot at-foot">` +
      `<span>${renderInlineBlockText(foot.left)}</span>` +
      `<span>${renderInlineBlockText(foot.right)}</span>` +
      `</footer>`
    );
  }

  return parts.join('\n');
}
