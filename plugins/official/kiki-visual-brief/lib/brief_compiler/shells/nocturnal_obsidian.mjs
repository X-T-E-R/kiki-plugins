/**
 * Shell 8: `nocturnal-obsidian` (M16 Specular Obsidian & Terminal × Hallmark 13-index-first)
 * - The paper itself is the unframed obsidian darkroom (ZERO 4-sided card cages anywhere!)
 * - Opening unframed widescreen stage (H1 anchored near lower-left of opening stage; evidence occupies stage upper/right)
 * - Stage preference: image/shots/annotated -> kpi/fact -> code/terminal (whole group) -> verdict -> title
 * - Remaining groups render as flat full-width indexed ledger shelves separated ONLY by 1px top specular catchlights
 * - Bottom open mono telemetry rail (authored footer/source/date + real section count)
 */

import { escapeHtml } from '../escape.mjs';
import { pickFirstEligible, renderFooterValues } from '../planner.mjs';
import { renderGroup, renderInlineBlockText, renderMetaLine, renderPosterH1 } from './shared.mjs';

export function planNocturnalObsidian(posterGroups, meta, layout) {
  const stageGroup = pickFirstEligible(posterGroups, [
    (g) => g.kind === 'image' || g.kind === 'shots' || g.kind === 'annotated',
    (g) => g.kind === 'kpi' || g.kind === 'fact',
    (g) => g.kind === 'code' || g.kind === 'terminal',
  ]);

  const claimed = new Set(stageGroup ? [stageGroup.id] : []);
  const shelfGroups = posterGroups.filter((g) => !claimed.has(g.id));

  return {
    shell: 'nocturnal-obsidian',
    morphology: 'obsidian',
    layout,
    stageGroup,
    shelfGroups,
    sectionCount: posterGroups.length,
  };
}

export function composeNocturnalObsidian(plan, meta, renderBlock, outputMode = 'poster') {
  const isSheet = plan.layout === 'sheet';
  const baseCtx = {
    shell: plan.shell,
    morphology: plan.morphology,
    layout: plan.layout,
    outputMode,
  };

  const parts = [];
  const metaBits = renderMetaLine(meta);
  const topMeta = metaBits.length > 0
    ? `<div class="poster-meta ob-meta">${metaBits.join('')}</div>`
    : '';

  const stageW = isSheet ? 688 : 416;
  const stageEvidence = plan.stageGroup
    ? `<div class="ob-stage-evidence">${renderGroup(plan.stageGroup, renderBlock, { ...baseCtx, region: 'obsidian-stage', slotWidthPx: stageW, ordinal: 1 })}</div>`
    : '';

  // Opening unframed darkroom stage: evidence floats upper/open, H1 anchored lower-left of opening stage
  parts.push(
    `<header class="ob-stage${stageEvidence ? ' has-evidence' : ''}">` +
    `${topMeta}` +
    `${stageEvidence}` +
    `<div class="ob-stage-lower">` +
    `${renderPosterH1(meta, 'ob-title')}` +
    `${meta.subtitle ? `<p class="poster-subtitle ob-sub">${renderInlineBlockText(meta.subtitle)}</p>` : ''}` +
    `${meta.verdict ? `<p class="poster-verdict ob-verdict">${renderInlineBlockText(meta.verdict)}</p>` : ''}` +
    `</div>` +
    `</header>`
  );

  // Full-width indexed ledger shelves (ONLY top-edge 1px specular catchlight, zero 4-sided borders)
  if (plan.shelfGroups.length > 0) {
    const shelfW = isSheet ? 632 : 376;
    const rows = plan.shelfGroups.map((g, idx) => {
      const code = String(idx + 1).padStart(2, '0');
      const body = renderGroup(g, renderBlock, {
        ...baseCtx,
        region: 'obsidian-shelf',
        slotWidthPx: shelfW,
        ordinal: idx + 1,
      });
      return (
        `<section class="ob-shelf">` +
        `<div class="ob-shelf-idx micro-tag">${escapeHtml(code)}</div>` +
        `<div class="ob-shelf-body">${body}</div>` +
        `</section>`
      );
    });
    parts.push(`<div class="ob-shelves">${rows.join('\n')}</div>`);
  }

  // Bottom open mono telemetry rail (authored metadata + real section count)
  const foot = renderFooterValues(meta);
  const leftRail = foot.left || (meta.date ? meta.date : '');
  const rightRail = foot.right || `${plan.sectionCount} SECTIONS`;
  parts.push(
    `<footer class="poster-foot ob-rail">` +
    `<span>${renderInlineBlockText(leftRail || `${plan.sectionCount} BLOCKS`)}</span>` +
    `<span>${renderInlineBlockText(rightRail)}</span>` +
    `</footer>`
  );

  return parts.join('\n');
}
