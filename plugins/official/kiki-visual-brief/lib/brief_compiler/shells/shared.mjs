/**
 * Shared Shell Composition Helpers:
 * - Single physical `[data-block-id]` wrapper per block (never duplicated)
 * - Heading-run rendering alongside its owned primary block
 * - Explicit `::left:: / ::right::` authored spread rendering in each shell's native grammar
 */

import { escapeAttr, escapeHtml, renderInlineMarkdown } from '../escape.mjs';
import { renderWidowSafeTitle } from '../planner.mjs';

/**
 * Render one non-spread ownership group (`headings[] + primary` or standalone heading run).
 * Guarantees every IR block emits exactly one `[data-block-id="bN"]`.
 */
export function renderGroup(group, renderBlock, ctx, extraClass = '') {
  if (!group) return '';
  if (group.kind === 'spread') {
    return renderAuthoredSpread(group, renderBlock, ctx);
  }
  const parts = [];
  for (const block of group.blocks) {
    const bHtml = renderBlock(block, { ...ctx, blockId: block.id });
    parts.push(
      `<div class="vb-owned${extraClass ? ` ${extraClass}` : ''}" data-block-id="${escapeAttr(block.id)}" data-block-kind="${escapeAttr(block.kind || block.type)}" data-region="${escapeAttr(ctx.region)}">${bHtml}</div>`
    );
  }
  return parts.join('\n');
}

/**
 * Render an authored `::left:: / ::right::` spread preserving side membership & order.
 * Two populated sides render adjacent on sheet, successive on compact; a lone side expands full-width.
 */
export function renderAuthoredSpread(spreadGroup, renderBlock, ctx) {
  const hasLeft = spreadGroup.left.length > 0;
  const hasRight = spreadGroup.right.length > 0;
  const isPair = hasLeft && hasRight;
  const sideWidth = isPair && ctx.layout === 'sheet'
    ? Math.max(220, Math.floor((ctx.slotWidthPx - 16) / 2))
    : ctx.slotWidthPx;

  const sideCtx = { ...ctx, slotWidthPx: sideWidth, inSpread: true };
  const leftHtml = spreadGroup.left.map((g) => renderGroup(g, renderBlock, { ...sideCtx, region: `${ctx.region}-left` })).join('\n');
  const rightHtml = spreadGroup.right.map((g) => renderGroup(g, renderBlock, { ...sideCtx, region: `${ctx.region}-right` })).join('\n');

  if (!isPair) {
    const solo = hasLeft ? leftHtml : rightHtml;
    return `<div class="vb-spread is-solo" data-shell-spread="${escapeAttr(ctx.shell)}"><div class="vb-spread-side">${solo}</div></div>`;
  }

  return (
    `<div class="vb-spread is-paired" data-shell-spread="${escapeAttr(ctx.shell)}">` +
    `<div class="vb-spread-side is-left">${leftHtml}</div>` +
    `<div class="vb-spread-side is-right">${rightHtml}</div>` +
    `</div>`
  );
}

export function renderPosterH1(meta, extraClass = '') {
  const cls = extraClass ? `poster-title ${extraClass}` : 'poster-title';
  return `<h1 class="${cls}">${renderWidowSafeTitle(meta.title)}</h1>`;
}

export function renderMetaLine(meta, { includeKicker = true, includeDocId = true, includeBadge = true, includeDate = true } = {}) {
  const bits = [];
  if (includeKicker && meta.kicker) bits.push(`<span class="kicker-strong">${escapeHtml(meta.kicker)}</span>`);
  if (includeDocId && meta.docId && meta.docId !== meta.kicker) bits.push(`<span>${escapeHtml(meta.docId)}</span>`);
  if (includeBadge && meta.badge) bits.push(`<span class="meta-badge">${escapeHtml(meta.badge)}</span>`);
  if (includeDate && meta.date) bits.push(`<time>${escapeHtml(meta.date)}</time>`);
  return bits;
}

export function renderInlineBlockText(text) {
  return renderInlineMarkdown(text || '');
}
