/**
 * Shell 6: `cyanotype-plate` (M14 Prussian Cyanotype & Engraved Plate × Hallmark Bottom-Aligned)
 * - Inverted hierarchy: modest top plate ordinal -> CENTRAL SPECIMEN FIRST -> secondary register -> BOTTOM COLOPHON CARTOUCHE holding sole H1 & verdict
 * - 2px outer + 1px inner (`outline-offset: -7px`) plate border + 4-corner `+` registration marks (CSS strokes inside frame)
 * - Specimen preference: annotated, flow, quadrant, shots, image, dumbbell, bars, table, kpi, fact, else first remaining as typeset specimen
 * - H1 sits in `.plate-title` inside bottom cartouche (NEVER `.poster-foot`)
 * - Sheet cartouche uses 1.1fr 2.2fr 1.1fr ONLY when populated AND title <= 12 graphemes AND no inline markup; otherwise full-width title row + populated metadata below
 */

import { escapeHtml } from '../escape.mjs';
import { countGraphemes, hasInlineMarkup, pickFirstEligible, renderFooterValues } from '../planner.mjs';
import { renderGroup, renderInlineBlockText, renderPosterH1 } from './shared.mjs';

export function planCyanotypePlate(posterGroups, meta, layout) {
  const specimenGroup = pickFirstEligible(posterGroups, [
    (g) => g.kind === 'annotated',
    (g) => g.kind === 'flow',
    (g) => g.kind === 'quadrant',
    (g) => g.kind === 'shots',
    (g) => g.kind === 'image',
    (g) => g.kind === 'dumbbell',
    (g) => g.kind === 'bars',
    (g) => g.kind === 'table',
    (g) => g.kind === 'kpi',
    (g) => g.kind === 'fact',
    () => true,
  ]);

  const claimed = new Set(specimenGroup ? [specimenGroup.id] : []);
  const registerGroups = posterGroups.filter((g) => !claimed.has(g.id));

  const titleGraphemes = countGraphemes(meta.title || '');
  const foot = renderFooterValues(meta);
  const leftMeta = [meta.kicker, meta.docId, meta.badge].filter(Boolean).join(' · ');
  const rightMeta = [meta.date, foot.left, foot.right].filter(Boolean).join(' · ');
  const canUseThreeCell =
    layout === 'sheet' &&
    Boolean(leftMeta) &&
    Boolean(rightMeta) &&
    titleGraphemes <= 12 &&
    !hasInlineMarkup(meta.title || '');

  return {
    shell: 'cyanotype-plate',
    morphology: 'plate',
    layout,
    specimenGroup,
    registerGroups,
    leftMeta,
    rightMeta,
    canUseThreeCell,
  };
}

export function composeCyanotypePlate(plan, meta, renderBlock, outputMode = 'poster') {
  const isSheet = plan.layout === 'sheet';
  const baseCtx = {
    shell: plan.shell,
    morphology: plan.morphology,
    layout: plan.layout,
    outputMode,
  };

  const parts = [];

  // 4-corner engraved `+` registration marks inside the double frame (empty aria-hidden)
  parts.push(
    `<span class="pl-reg pl-reg-tl" aria-hidden="true"></span>` +
    `<span class="pl-reg pl-reg-tr" aria-hidden="true"></span>` +
    `<span class="pl-reg pl-reg-bl" aria-hidden="true"></span>` +
    `<span class="pl-reg pl-reg-br" aria-hidden="true"></span>`
  );

  // Modest top plate ordinal (NOT a title header in disguise!)
  const plateCode = meta.docId ? `PLATE I · ${escapeHtml(meta.docId)}` : 'PLATE I';
  const topRight = meta.kicker && meta.kicker !== meta.docId ? escapeHtml(meta.kicker) : (meta.date ? escapeHtml(meta.date) : '');
  parts.push(
    `<div class="pl-top poster-meta">` +
    `<span class="kicker-strong">${plateCode}</span>` +
    `${topRight ? `<span>${topRight}</span>` : ''}` +
    `</div>`
  );

  // Central Specimen Stage FIRST
  if (plan.specimenGroup) {
    const specW = isSheet ? 664 : 400;
    const specHtml = renderGroup(plan.specimenGroup, renderBlock, {
      ...baseCtx,
      region: 'plate-specimen',
      slotWidthPx: specW,
      ordinal: 1,
    });
    parts.push(
      `<section class="pl-specimen">` +
      `<div class="pl-fig-tag micro-tag">FIG. I · SPECIMEN</div>` +
      `${specHtml}` +
      `</section>`
    );
  }

  // Secondary Evidence Register (omitted for singletons!)
  if (plan.registerGroups.length > 0) {
    const regItems = plan.registerGroups.map((g, idx) => {
      const roman = ['II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII'][idx] || String(idx + 2);
      const isWide = !isSheet || g.barrier || (plan.registerGroups.length % 2 === 1 && idx === plan.registerGroups.length - 1);
      const w = isWide ? (isSheet ? 664 : 400) : 320;
      const body = renderGroup(g, renderBlock, {
        ...baseCtx,
        region: 'plate-register',
        slotWidthPx: w,
        ordinal: idx + 2,
      });
      return `<div class="pl-reg-cell${isWide ? ' is-wide' : ''}"><div class="pl-fig-tag micro-tag">FIG. ${roman}</div>${body}</div>`;
    });
    parts.push(`<section class="pl-register">${regItems.join('\n')}</section>`);
  }

  // Bottom Engraved Colophon Cartouche containing the SOLE H1 in `.plate-title` (NEVER `.poster-foot`)
  const titleBlock =
    `<div class="plate-title">` +
    `${renderPosterH1(meta, 'pl-h1')}` +
    `${meta.subtitle ? `<p class="poster-subtitle pl-sub">${renderInlineBlockText(meta.subtitle)}</p>` : ''}` +
    `${meta.verdict ? `<p class="poster-verdict pl-verdict">${renderInlineBlockText(meta.verdict)}</p>` : ''}` +
    `</div>`;

  if (plan.canUseThreeCell) {
    parts.push(
      `<section class="pl-cartouche is-three-cell">` +
      `<div class="pl-cart-meta poster-meta">${escapeHtml(plan.leftMeta)}</div>` +
      `${titleBlock}` +
      `<div class="pl-cart-meta poster-meta is-right">${renderInlineBlockText(plan.rightMeta)}</div>` +
      `</section>`
    );
  } else {
    const metaCells = [];
    if (plan.leftMeta) metaCells.push(`<span class="poster-meta">${escapeHtml(plan.leftMeta)}</span>`);
    if (plan.rightMeta) metaCells.push(`<span class="poster-meta">${renderInlineBlockText(plan.rightMeta)}</span>`);
    const metaRow = metaCells.length > 0
      ? `<div class="pl-cart-meta-row">${metaCells.join('')}</div>`
      : '';
    parts.push(`<section class="pl-cartouche is-stacked">${titleBlock}${metaRow}</section>`);
  }

  return parts.join('\n');
}
