/**
 * Shell 1: `swiss-ink-grid` (M04 Swiss Exposed Ink Grid × Hallmark 04-stat-led)
 * - #poster-card IS the solid carbon grid (`border:2px solid; gap:2px; padding:0; radius:0; shadow:none`)
 * - Sheet: 12 equal tracks -> masthead 4+8 -> first remaining full width (12) -> paired 7+5 rows -> odd spans 12
 * - Compact: 10 equal tracks -> masthead 3+7 -> full-width 10-track rows
 * - Flood cell prefers `fact`, then fitting `kpi`, else truthful labelled section count
 */

import { escapeHtml } from '../escape.mjs';
import { pickFirstEligible, renderFooterValues } from '../planner.mjs';
import { renderGroup, renderInlineBlockText, renderMetaLine, renderPosterH1 } from './shared.mjs';

function kpiFitsFlood(group, layout) {
  if (!group || group.kind !== 'kpi') return false;
  const items = group.primary?.items || [];
  if (items.length === 0 || items.length > 4) return false;
  const maxValLen = layout === 'compact' ? 9 : 14;
  return items.every((it) => String(it.value || '').length <= maxValLen);
}

export function planSwissInkGrid(posterGroups, meta, layout) {
  const floodGroup = pickFirstEligible(posterGroups, [
    (g) => g.kind === 'fact',
    (g) => g.kind === 'kpi' && kpiFitsFlood(g, layout),
  ]);

  const claimed = new Set(floodGroup ? [floodGroup.id] : []);
  const bodyGroups = posterGroups.filter((g) => !claimed.has(g.id));

  // Build sheet rows: first non-barrier group spans 12; subsequent pairs of non-barrier groups tile 7+5; barriers span 12
  const rows = [];
  let idx = 0;
  if (layout === 'sheet') {
    while (idx < bodyGroups.length) {
      const g = bodyGroups[idx];
      if (g.barrier || idx === 0) {
        rows.push({ kind: 'full', items: [g] });
        idx += 1;
      } else if (idx + 1 < bodyGroups.length && !bodyGroups[idx + 1].barrier) {
        rows.push({ kind: 'pair75', items: [g, bodyGroups[idx + 1]] });
        idx += 2;
      } else {
        rows.push({ kind: 'full', items: [g] });
        idx += 1;
      }
    }
  } else {
    bodyGroups.forEach((g, i) => {
      // First body row (and explicit barriers) span full 10 tracks; subsequent rows use authentic 2:8 Swiss index+content grid cells
      rows.push({ kind: g.barrier || i === 0 ? 'full' : 'compact-indexed', items: [g] });
    });
  }

  return {
    shell: 'swiss-ink-grid',
    morphology: 'swiss',
    layout,
    floodGroup,
    bodyGroups,
    rows,
    totalSectionCount: posterGroups.length,
  };
}

export function composeSwissInkGrid(plan, meta, renderBlock, outputMode = 'poster') {
  const isSheet = plan.layout === 'sheet';
  const baseCtx = {
    shell: plan.shell,
    morphology: plan.morphology,
    layout: plan.layout,
    outputMode,
  };

  // Flood cell inner width: sheet 4/12 of 736px (~244px - 24px pad = 220px); compact 3/10 of 456px (~135px - 20px pad = 115px)
  const floodWidth = isSheet ? 220 : 115;
  let floodInner = '';
  if (plan.floodGroup) {
    floodInner = renderGroup(plan.floodGroup, renderBlock, {
      ...baseCtx,
      region: 'flood',
      slotWidthPx: floodWidth,
    });
  } else {
    const countStr = String(plan.totalSectionCount).padStart(2, '0');
    floodInner =
      `<div class="sw-flood-fallback">` +
      `<span class="sw-flood-kicker micro-tag">INDEX</span>` +
      `<div class="sw-flood-num num" data-primary-kpi="true">${countStr}</div>` +
      `<div class="sw-flood-sub micro-tag">节实证内容</div>` +
      `</div>`;
  }

  const metaBits = renderMetaLine(meta);
  const metaHtml = metaBits.length > 0
    ? `<div class="poster-meta sw-meta">${metaBits.join('')}</div>`
    : '';
  const subHtml = meta.subtitle ? `<p class="poster-subtitle">${renderInlineBlockText(meta.subtitle)}</p>` : '';
  const verdictHtml = meta.verdict ? `<p class="poster-verdict">${renderInlineBlockText(meta.verdict)}</p>` : '';

  const cells = [];
  cells.push(`<section class="sw-cell sw-flood">${floodInner}</section>`);
  cells.push(
    `<header class="sw-cell sw-head">` +
    `${metaHtml}${renderPosterH1(meta)}${subHtml}${verdictHtml}` +
    `</header>`
  );

  let ord = 1;
  for (const row of plan.rows) {
    if (row.kind === 'pair75') {
      const [gA, gB] = row.items;
      const htmlA = renderGroup(gA, renderBlock, { ...baseCtx, region: 'grid-major', slotWidthPx: 400, ordinal: ord++ });
      const htmlB = renderGroup(gB, renderBlock, { ...baseCtx, region: 'grid-minor', slotWidthPx: 276, ordinal: ord++ });
      cells.push(`<section class="sw-cell sw-span-7">${htmlA}</section>`);
      cells.push(`<section class="sw-cell sw-span-5">${htmlB}</section>`);
    } else if (row.kind === 'compact-indexed') {
      const g = row.items[0];
      const idxStr = String(ord++).padStart(2, '0');
      const html = renderGroup(g, renderBlock, { ...baseCtx, region: 'grid-indexed', slotWidthPx: 336, ordinal: ord - 1 });
      cells.push(`<section class="sw-cell sw-span-8">${html}</section>`);
      cells.push(`<div class="sw-cell sw-idx-cell"><span class="sw-idx-num num">${escapeHtml(idxStr)}</span></div>`);
    } else {
      const g = row.items[0];
      const fullW = isSheet ? 708 : 432;
      const html = renderGroup(g, renderBlock, { ...baseCtx, region: 'grid-full', slotWidthPx: fullW, ordinal: ord++ });
      cells.push(`<section class="sw-cell sw-span-full">${html}</section>`);
    }
  }

  const foot = renderFooterValues(meta);
  if (foot.left || foot.right) {
    cells.push(
      `<footer class="poster-foot sw-cell sw-foot">` +
      `<span>${renderInlineBlockText(foot.left)}</span>` +
      `<span>${renderInlineBlockText(foot.right)}</span>` +
      `</footer>`
    );
  }

  return cells.join('\n');
}
