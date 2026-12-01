/**
 * Shell 5: `zine-neobrutal` (M05/M06 Risograph Zine & Neo-Brutalist Paste-up)
 * - Full-width ink banner (3px solid #0a0a0a, 6px 6px 0 hard shadow) -> offset paste-up board
 * - Sheet: 12 tracks -> cut 1 spans 1/9, cut 2 spans 5/13, cuts 3&4 occupy 1/7 and 7/13
 * - Compact: successive cuts alternate inline-start 0/20px and inline-end 20px/0; final may span full
 * - Singleton: banner + one off-center cut, no fake second sticker
 * - ZERO rotation of any reading text/badges/metadata; >=12px outer padding so 6px hard shadow never clips
 */

import { escapeHtml } from '../escape.mjs';
import { pickFirstEligible, renderFooterValues } from '../planner.mjs';
import { renderGroup, renderInlineBlockText, renderMetaLine, renderPosterH1 } from './shared.mjs';

export function planZineNeobrutal(posterGroups, meta, layout) {
  // Opening cut prefers first eligible fact, quote, image, or first eligible remaining block
  const opening = pickFirstEligible(posterGroups, [
    (g) => g.kind === 'fact',
    (g) => g.kind === 'quote',
    (g) => g.kind === 'image',
    () => true,
  ]);

  let ordered = posterGroups;
  if (opening && posterGroups[0]?.id !== opening.id && !posterGroups[0]?.barrier) {
    // Only hoist opening if it stays before any explicit barrier (never leapfrog explicit spreads/barriers)
    const openingIdx = posterGroups.findIndex((g) => g.id === opening.id);
    const hasPriorBarrier = posterGroups.slice(0, openingIdx).some((g) => g.barrier);
    if (!hasPriorBarrier) {
      ordered = [opening, ...posterGroups.filter((g) => g.id !== opening.id)];
    }
  }

  // Assign staggered paste-up slots on sheet (`1/9`, `5/13`, `1/7` + `7/13`) and offset courses on compact
  const cuts = [];
  if (ordered.length === 1) {
    cuts.push({
      group: ordered[0],
      placement: layout === 'sheet' ? 'zn-solo' : 'zn-off-left',
      tint: 'alt',
      slotWidthPx: layout === 'sheet' ? 520 : 380,
    });
  } else if (layout === 'sheet') {
    let i = 0;
    let cycle = 0;
    while (i < ordered.length) {
      const g = ordered[i];
      if (g.barrier) {
        cuts.push({ group: g, placement: 'zn-full', tint: 'alt', slotWidthPx: 670 });
        i += 1;
        continue;
      }
      const phase = cycle % 3;
      if (phase === 0) {
        cuts.push({ group: g, placement: 'zn-left-8', tint: 'alt', slotWidthPx: 438 });
        i += 1;
        cycle += 1;
      } else if (phase === 1) {
        cuts.push({ group: g, placement: 'zn-right-8', tint: 'sticker', slotWidthPx: 438 });
        i += 1;
        cycle += 1;
      } else if (i + 1 < ordered.length && !ordered[i + 1].barrier) {
        cuts.push({ group: g, placement: 'zn-half-l', tint: 'alt', slotWidthPx: 320 });
        cuts.push({ group: ordered[i + 1], placement: 'zn-half-r', tint: 'paper', slotWidthPx: 320 });
        i += 2;
        cycle += 1;
      } else {
        cuts.push({ group: g, placement: 'zn-left-8', tint: 'alt', slotWidthPx: 438 });
        i += 1;
        cycle += 1;
      }
    }
  } else {
    ordered.forEach((g, idx) => {
      const isLastFull = ordered.length >= 3 && idx === ordered.length - 1 && !g.barrier;
      const placement = g.barrier || isLastFull
        ? 'zn-full'
        : idx % 2 === 0
          ? 'zn-off-right'
          : 'zn-off-left';
      cuts.push({
        group: g,
        placement,
        tint: idx % 2 === 1 ? 'sticker' : 'alt',
        slotWidthPx: placement === 'zn-full' ? 404 : 384,
      });
    });
  }

  return {
    shell: 'zine-neobrutal',
    morphology: 'zine',
    layout,
    cuts,
  };
}

export function composeZineNeobrutal(plan, meta, renderBlock, outputMode = 'poster') {
  const baseCtx = {
    shell: plan.shell,
    morphology: plan.morphology,
    layout: plan.layout,
    outputMode,
  };

  const parts = [];
  const metaBits = renderMetaLine(meta);
  const stickerBar = metaBits.length > 0
    ? `<div class="poster-meta zn-meta">${metaBits.join('')}</div>`
    : '';
  const subHtml = meta.subtitle ? `<p class="poster-subtitle zn-sub">${renderInlineBlockText(meta.subtitle)}</p>` : '';
  const verdictHtml = meta.verdict ? `<p class="poster-verdict zn-verdict">${renderInlineBlockText(meta.verdict)}</p>` : '';

  parts.push(
    `<header class="zn-banner">` +
    `<span class="zn-tape" aria-hidden="true"></span>` +
    `${stickerBar}${renderPosterH1(meta, 'zn-title')}${subHtml}${verdictHtml}` +
    `</header>`
  );

  const cutHtml = plan.cuts.map((c, idx) => {
    const num = String(idx + 1).padStart(2, '0');
    const body = renderGroup(c.group, renderBlock, {
      ...baseCtx,
      region: 'zine-cut',
      slotWidthPx: c.slotWidthPx,
      ordinal: idx + 1,
    });
    return (
      `<section class="zn-cut ${c.placement} is-tint-${c.tint}">` +
      `<div class="zn-cut-bar micro-tag"><span>CUT ${escapeHtml(num)}</span><span>${escapeHtml((c.group.kind || '').toUpperCase())}</span></div>` +
      `<div class="zn-cut-body">${body}</div>` +
      `</section>`
    );
  });

  parts.push(`<div class="zn-board">${cutHtml.join('\n')}</div>`);

  const foot = renderFooterValues(meta);
  if (foot.left || foot.right) {
    parts.push(
      `<footer class="poster-foot zn-foot">` +
      `<span>${renderInlineBlockText(foot.left)}</span>` +
      `<span>${renderInlineBlockText(foot.right)}</span>` +
      `</footer>`
    );
  }

  return parts.join('\n');
}
