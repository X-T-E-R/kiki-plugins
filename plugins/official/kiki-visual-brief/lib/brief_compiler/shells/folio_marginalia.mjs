/**
 * Shell 3: `folio-marginalia` (M01/M02 Song Block-Print & Fore-Edge Marginalia)
 * - Outer 2.5px + inner 1px (`outline-offset: -6px`) woodblock double frame, 0px corners
 * - Sheet tracks: `minmax(0,1fr) 185px 52px` (main text | fore-edge marginalia | permanent right spine)
 * - Compact tracks: `minmax(0,1fr) 52px` (main text with inline indented annotations | permanent right spine)
 * - Horizontal H1 at top of main leaf; separate `.folio-slip` (`vertical-rl`, >=16px) carries short kicker/docId or ordinal `叶一`
 * - Single 24px cinnabar seal (<2% area)
 * - Fore-edge preference: explicit sidenotes -> non-banner marginalizable callouts (only if main stays non-empty) -> verdict -> source/footer -> truthful section index
 */

import { escapeHtml } from '../escape.mjs';
import { buildSectionIndexEntries, countGraphemes, renderFooterValues } from '../planner.mjs';
import { renderGroup, renderInlineBlockText, renderMetaLine, renderPosterH1 } from './shared.mjs';

export function planFolioMarginalia(posterGroups, meta, layout) {
  const sidenoteGroups = posterGroups.filter(
    (g) => g.eligibleForHero && g.kind === 'callout' && g.primary?.placement === 'sidenote'
  );
  const marginalCalloutGroups = posterGroups.filter(
    (g) => g.eligibleForHero && g.kind === 'callout' && g.primary?.placement !== 'banner' && g.primary?.placement !== 'sidenote'
  );

  let railMode = 'index';
  let railGroups = [];
  const claimedIds = new Set();

  if (sidenoteGroups.length > 0 && posterGroups.length > sidenoteGroups.length) {
    railMode = 'sidenotes';
    railGroups = sidenoteGroups;
    sidenoteGroups.forEach((g) => claimedIds.add(g.id));
  } else if (marginalCalloutGroups.length > 0 && posterGroups.length > marginalCalloutGroups.length) {
    railMode = 'callouts';
    railGroups = marginalCalloutGroups;
    marginalCalloutGroups.forEach((g) => claimedIds.add(g.id));
  } else if (meta.verdict) {
    railMode = 'verdict';
  } else if (meta.source || meta.footerLeft || meta.footerRight) {
    railMode = 'source';
  } else {
    railMode = 'index';
  }

  const mainGroups = posterGroups.filter((g) => !claimedIds.has(g.id));
  const indexEntries = buildSectionIndexEntries(mainGroups);

  // Spine slip carries short authored kicker/docId (<=10 graphemes) else ordinal `叶一` (never duplicates H1!)
  const slipCandidate = meta.kicker || meta.docId || '';
  const spineSlipText = slipCandidate && countGraphemes(slipCandidate) <= 10 ? slipCandidate : '叶一';

  return {
    shell: 'folio-marginalia',
    morphology: 'folio',
    layout,
    railMode,
    railGroups,
    mainGroups,
    indexEntries,
    spineSlipText,
  };
}

export function composeFolioMarginalia(plan, meta, renderBlock, outputMode = 'poster') {
  const isSheet = plan.layout === 'sheet';
  const baseCtx = {
    shell: plan.shell,
    morphology: plan.morphology,
    layout: plan.layout,
    outputMode,
  };

  const mainWidth = isSheet ? 446 : 356;
  const metaBits = renderMetaLine(meta, {
    includeKicker: meta.kicker !== plan.spineSlipText,
    includeDocId: meta.docId !== plan.spineSlipText,
  });

  const headParts = [];
  if (metaBits.length > 0) {
    headParts.push(`<div class="poster-meta fo-meta">${metaBits.join('')}</div>`);
  }
  headParts.push(renderPosterH1(meta, 'fo-title'));
  if (meta.subtitle) {
    headParts.push(`<p class="poster-subtitle fo-subtitle">${renderInlineBlockText(meta.subtitle)}</p>`);
  }
  // Keep .poster-verdict in main only if rail is NOT holding verdict; on compact render it as an anchored mid-leaf crimson 朱批 after the primary evidence!
  if (meta.verdict && plan.railMode !== 'verdict' && isSheet) {
    headParts.push(`<p class="poster-verdict fo-verdict-inline">${renderInlineBlockText(meta.verdict)}</p>`);
  }

  let mainBodyHtml = '';
  if (!isSheet && meta.verdict && plan.railMode === 'verdict' && plan.mainGroups.length >= 2) {
    const firstPart = plan.mainGroups
      .slice(0, 2)
      .map((g, idx) => renderGroup(g, renderBlock, { ...baseCtx, region: 'folio-main', slotWidthPx: mainWidth, ordinal: idx + 1 }))
      .join('\n');
    const midVerdict = `<aside class="fo-compact-zhupi"><span class="fo-rail-label micro-tag">朱批要旨</span><p class="poster-verdict fo-zhupi-verdict">${renderInlineBlockText(meta.verdict)}</p></aside>`;
    const restPart = plan.mainGroups
      .slice(2)
      .map((g, idx) => renderGroup(g, renderBlock, { ...baseCtx, region: 'folio-main', slotWidthPx: mainWidth, ordinal: idx + 3 }))
      .join('\n');
    mainBodyHtml = `${firstPart}\n${midVerdict}\n${restPart}`;
  } else {
    mainBodyHtml = plan.mainGroups
      .map((g, idx) => renderGroup(g, renderBlock, { ...baseCtx, region: 'folio-main', slotWidthPx: mainWidth, ordinal: idx + 1 }))
      .join('\n');
    if (!isSheet && meta.verdict) {
      mainBodyHtml += `\n<aside class="fo-compact-zhupi"><span class="fo-rail-label micro-tag">朱批要旨</span><p class="poster-verdict fo-zhupi-verdict">${renderInlineBlockText(meta.verdict)}</p></aside>`;
    }
  }

  // Compact mode renders explicit sidenotes/callouts as indented crimson annotations right below main flow (or index register)
  let compactAnnexHtml = '';
  if (!isSheet) {
    if (plan.railGroups.length > 0) {
      const notesHtml = plan.railGroups
        .map((g, idx) => renderGroup(g, renderBlock, { ...baseCtx, region: 'folio-note-inline', slotWidthPx: mainWidth - 16, ordinal: idx + 1 }))
        .join('\n');
      compactAnnexHtml = `<div class="fo-inline-notes"><div class="fo-rail-label micro-tag">切口批注</div>${notesHtml}</div>`;
    } else if (plan.railMode === 'index' && plan.indexEntries.length > 0) {
      const idxLis = plan.indexEntries
        .map((e) => `<li><span class="num">${String(e.ordinal).padStart(2, '0')}</span> ${escapeHtml(e.label)}</li>`)
        .join('');
      compactAnnexHtml = `<div class="fo-inline-index"><div class="fo-rail-label micro-tag">叶面目次</div><ol class="fo-index-list">${idxLis}</ol></div>`;
    }
  }

  const foot = renderFooterValues(meta);
  const footInMain = (foot.left || foot.right) && (!isSheet || plan.railMode !== 'source')
    ? `<footer class="poster-foot fo-foot"><span>${renderInlineBlockText(foot.left)}</span><span>${renderInlineBlockText(foot.right)}</span></footer>`
    : '';

  // Sheet fore-edge 185px rail
  let railHtml = '';
  if (isSheet) {
    let railInner = '';
    if (plan.railMode === 'sidenotes' || plan.railMode === 'callouts') {
      const items = plan.railGroups
        .map((g, idx) => renderGroup(g, renderBlock, { ...baseCtx, region: 'folio-rail', slotWidthPx: 162, ordinal: idx + 1 }))
        .join('\n');
      railInner = `<div class="fo-rail-label micro-tag">朱批旁注</div>${items}`;
    } else if (plan.railMode === 'verdict') {
      const idxLis = plan.indexEntries
        .map((e) => `<li><span class="num">${String(e.ordinal).padStart(2, '0')}</span> ${escapeHtml(e.label)}</li>`)
        .join('');
      railInner =
        `<div class="fo-rail-label micro-tag">朱批要旨</div>` +
        `<p class="poster-verdict fo-zhupi-verdict">${renderInlineBlockText(meta.verdict)}</p>` +
        (idxLis ? `<div class="fo-rail-sep"></div><div class="fo-rail-label micro-tag">叶面目次</div><ol class="fo-index-list">${idxLis}</ol>` : '');
    } else if (plan.railMode === 'source') {
      const idxLis = plan.indexEntries
        .map((e) => `<li><span class="num">${String(e.ordinal).padStart(2, '0')}</span> ${escapeHtml(e.label)}</li>`)
        .join('');
      railInner =
        `<div class="fo-rail-label micro-tag">版记出处</div>` +
        `<footer class="poster-foot fo-rail-foot"><span>${renderInlineBlockText(foot.left)}</span><span>${renderInlineBlockText(foot.right)}</span></footer>` +
        (idxLis ? `<div class="fo-rail-sep"></div><div class="fo-rail-label micro-tag">叶面目次</div><ol class="fo-index-list">${idxLis}</ol>` : '');
    } else {
      const idxLis = plan.indexEntries
        .map((e) => `<li><span class="num">${String(e.ordinal).padStart(2, '0')}</span> ${escapeHtml(e.label)}</li>`)
        .join('');
      railInner = `<div class="fo-rail-label micro-tag">叶面目次</div><ol class="fo-index-list">${idxLis}</ol>`;
    }
    railHtml = `<aside class="fo-rail">${railInner}</aside>`;
  }

  // Permanent right 52px spine rail (fishtail + vertical title slip + single 24px seal <2% area)
  const spineHtml =
    `<aside class="fo-spine" aria-label="书脊题签">` +
    `<span class="fo-fishtail" aria-hidden="true"></span>` +
    `<div class="folio-slip">${escapeHtml(plan.spineSlipText)}</div>` +
    `<span class="fo-seal" aria-hidden="true">记</span>` +
    `</aside>`;

  return (
    `<div class="fo-leaf">` +
    `<div class="fo-main">` +
    `<header class="fo-head">${headParts.join('\n')}</header>` +
    `<div class="fo-body">${mainBodyHtml}</div>` +
    `${compactAnnexHtml}` +
    `${footInMain}` +
    `</div>` +
    `${railHtml}` +
    `${spineHtml}` +
    `</div>`
  );
}
