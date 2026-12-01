/**
 * Shell 4: `tactile-synth-deck` (M11 Dieter Rams / TE Hardware Chassis × 05-workbench)
 * - 18px outer anodized/putty chassis -> silkscreen model/title strip -> single full-width recessed dark OLED well -> lower light module deck
 * - OLED well preference: kpi(with real spark) -> fact -> kpi -> tracker -> quota -> bars -> dumbbell -> specs -> verdict -> subtitle -> title
 *   - If title moves into OLED, title strip disappears unless other real metadata exists
 * - Sheet deck: first remaining spans full deck; next pair forms two-bay lower course (8px corners, 0 4px 0 stem)
 * - Compact deck: module bays run vertically with a shared left silkscreen legend gutter
 * - ZERO fake knobs, sliders, clickable plaques, or blinking cursors
 */

import { escapeHtml } from '../escape.mjs';
import { pickFirstEligible, renderFooterValues } from '../planner.mjs';
import { renderGroup, renderInlineBlockText, renderMetaLine, renderPosterH1 } from './shared.mjs';

export function planTactileSynthDeck(posterGroups, meta, layout) {
  const wellGroup = pickFirstEligible(posterGroups, [
    (g) => g.kind === 'kpi' && (g.primary?.items || []).some((it) => Array.isArray(it.spark) && it.spark.length > 0),
    (g) => g.kind === 'fact',
    (g) => g.kind === 'kpi',
    (g) => g.kind === 'tracker',
    (g) => g.kind === 'quota',
    (g) => g.kind === 'bars',
    (g) => g.kind === 'dumbbell',
    (g) => g.kind === 'specs',
  ]);

  let wellMode = 'block';
  if (!wellGroup) {
    if (meta.verdict) wellMode = 'verdict';
    else if (meta.subtitle) wellMode = 'subtitle';
    else wellMode = 'title';
  }

  const claimed = new Set(wellGroup ? [wellGroup.id] : []);
  const deckGroups = posterGroups.filter((g) => !claimed.has(g.id));

  // Sheet deck courses: first non-barrier spans full deck; next pairs form 2-bay courses; barriers span full
  const courses = [];
  if (layout === 'sheet') {
    let idx = 0;
    while (idx < deckGroups.length) {
      const g = deckGroups[idx];
      if (g.barrier || idx === 0) {
        courses.push({ kind: 'full', items: [g] });
        idx += 1;
      } else if (idx + 1 < deckGroups.length && !deckGroups[idx + 1].barrier) {
        courses.push({ kind: 'pair', items: [g, deckGroups[idx + 1]] });
        idx += 2;
      } else {
        courses.push({ kind: 'full', items: [g] });
        idx += 1;
      }
    }
  } else {
    for (const g of deckGroups) {
      courses.push({ kind: 'single', items: [g] });
    }
  }

  return {
    shell: 'tactile-synth-deck',
    morphology: 'synth',
    layout,
    wellMode,
    wellGroup,
    deckGroups,
    courses,
  };
}

export function composeTactileSynthDeck(plan, meta, renderBlock, outputMode = 'poster') {
  const isSheet = plan.layout === 'sheet';
  const baseCtx = {
    shell: plan.shell,
    morphology: plan.morphology,
    layout: plan.layout,
    outputMode,
  };

  const parts = [];
  const metaBits = renderMetaLine(meta);
  const titleInOled = plan.wellMode === 'title';

  // Model / title strip (omitted when title is in OLED and no other real metadata exists)
  if (!titleInOled || metaBits.length > 0) {
    const stripMeta = metaBits.length > 0
      ? `<div class="poster-meta sy-silk-meta">${metaBits.join('')}</div>`
      : '';
    const titleHtml = !titleInOled ? renderPosterH1(meta, 'sy-title') : '';
    const subHtml = meta.subtitle && plan.wellMode !== 'subtitle'
      ? `<p class="poster-subtitle sy-sub">${renderInlineBlockText(meta.subtitle)}</p>`
      : '';
    const verdictHtml = meta.verdict && plan.wellMode !== 'verdict'
      ? `<p class="poster-verdict sy-verdict">${renderInlineBlockText(meta.verdict)}</p>`
      : '';
    parts.push(`<header class="sy-strip">${stripMeta}${titleHtml}${subHtml}${verdictHtml}</header>`);
  }

  // Single full-width recessed dark OLED readout well
  const oledWidth = isSheet ? 672 : 396;
  let oledContent = '';
  if (plan.wellMode === 'block' && plan.wellGroup) {
    oledContent = renderGroup(plan.wellGroup, renderBlock, {
      ...baseCtx,
      region: 'synth-oled',
      slotWidthPx: oledWidth,
      ordinal: 1,
    });
  } else if (plan.wellMode === 'verdict') {
    oledContent = `<div class="sy-oled-text"><span class="micro-tag sy-oled-tag">READOUT · VERDICT</span><p class="poster-verdict sy-oled-verdict">${renderInlineBlockText(meta.verdict)}</p></div>`;
  } else if (plan.wellMode === 'subtitle') {
    oledContent = `<div class="sy-oled-text"><span class="micro-tag sy-oled-tag">READOUT · SUMMARY</span><p class="poster-subtitle sy-oled-sub">${renderInlineBlockText(meta.subtitle)}</p></div>`;
  } else {
    oledContent = `<div class="sy-oled-text"><span class="micro-tag sy-oled-tag">READOUT · SPEC</span>${renderPosterH1(meta, 'sy-oled-title')}</div>`;
  }

  parts.push(
    `<section class="sy-oled-well" data-style-layer="oled">` +
    `<div class="sy-oled-screen">${oledContent}</div>` +
    `</section>`
  );

  // Lower light-chassis module deck (omitted if empty)
  if (plan.courses.length > 0) {
    const courseHtml = [];
    let modIdx = 1;
    for (const c of plan.courses) {
      if (isSheet && c.kind === 'pair') {
        const [gA, gB] = c.items;
        const idxA = `M${String(modIdx++).padStart(2, '0')}`;
        const idxB = `M${String(modIdx++).padStart(2, '0')}`;
        const hA = renderGroup(gA, renderBlock, { ...baseCtx, region: 'synth-bay', slotWidthPx: 320, ordinal: modIdx - 2 });
        const hB = renderGroup(gB, renderBlock, { ...baseCtx, region: 'synth-bay', slotWidthPx: 320, ordinal: modIdx - 1 });
        courseHtml.push(
          `<div class="sy-course is-pair">` +
          `<div class="sy-bay"><span class="sy-bay-idx micro-tag">${idxA}</span><div class="sy-bay-body">${hA}</div></div>` +
          `<div class="sy-bay"><span class="sy-bay-idx micro-tag">${idxB}</span><div class="sy-bay-body">${hB}</div></div>` +
          `</div>`
        );
      } else if (isSheet) {
        const g = c.items[0];
        const idxA = `M${String(modIdx++).padStart(2, '0')}`;
        const hA = renderGroup(g, renderBlock, { ...baseCtx, region: 'synth-bay-full', slotWidthPx: 668, ordinal: modIdx - 1 });
        courseHtml.push(
          `<div class="sy-course is-full">` +
          `<div class="sy-bay"><span class="sy-bay-idx micro-tag">${idxA}</span><div class="sy-bay-body">${hA}</div></div>` +
          `</div>`
        );
      } else {
        // Compact: common left silkscreen legend gutter + raised bay
        const g = c.items[0];
        const idxA = `M${String(modIdx++).padStart(2, '0')}`;
        const hA = renderGroup(g, renderBlock, { ...baseCtx, region: 'synth-bay', slotWidthPx: 356, ordinal: modIdx - 1 });
        courseHtml.push(
          `<div class="sy-compact-row">` +
          `<span class="sy-gutter-idx micro-tag">${escapeHtml(idxA)}</span>` +
          `<div class="sy-bay">${hA}</div>` +
          `</div>`
        );
      }
    }
    parts.push(`<div class="sy-deck">${courseHtml.join('\n')}</div>`);
  }

  const foot = renderFooterValues(meta);
  if (foot.left || foot.right) {
    parts.push(
      `<footer class="poster-foot sy-foot">` +
      `<span>${renderInlineBlockText(foot.left)}</span>` +
      `<span>${renderInlineBlockText(foot.right)}</span>` +
      `</footer>`
    );
  }

  return parts.join('\n');
}
