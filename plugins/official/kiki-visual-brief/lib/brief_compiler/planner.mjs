/**
 * BriefMark v2 Slot Ownership Planner & Shared Typography Utilities.
 * Enforces LOCKED_SPEC §1 invariants BEFORE any shell composes DOM:
 * 1. Source-order block IDs `b1..bN` assigned before routing; every block has ONE physical owner.
 * 2. Heading runs attach forward to the following block in the same slot; trailing headings stay in source order.
 * 3. `::deep-dive::` is a hard boundary (never fallback supply or auto-router input).
 * 4. `::full::` is a full-measure barrier.
 * 5. Consecutive `left`/`right` blocks form one authored spread preserving membership, side order, and barrier position.
 * 6. Priority selection always picks the FIRST eligible group in the FIRST nonempty category (never max numeric value).
 */

import { escapeHtml, renderInlineMarkdown } from './escape.mjs';

const GRAPHEME_SEGMENTER = typeof Intl !== 'undefined' && Intl.Segmenter
  ? new Intl.Segmenter('zh-CN', { granularity: 'grapheme' })
  : null;

export function countGraphemes(text) {
  const str = String(text ?? '');
  if (!str) return 0;
  if (GRAPHEME_SEGMENTER) {
    let n = 0;
    for (const _ of GRAPHEME_SEGMENTER.segment(str)) n += 1;
    return n;
  }
  return [...str].length;
}

/**
 * Assign immutable source-order IDs `b1..bN` to every IR block and split poster vs deep-dive.
 */
export function assignBlockIds(blocks) {
  const numbered = (blocks || []).map((b, idx) => ({
    ...b,
    id: `b${idx + 1}`,
    sourceIndex: idx,
  }));
  const posterBlocks = numbered.filter((b) => b.slot !== 'deep-dive');
  const deepBlocks = numbered.filter((b) => b.slot === 'deep-dive');
  return { numbered, posterBlocks, deepBlocks };
}

/**
 * Group a linear list of same-slot blocks so heading runs travel with the following block.
 * Trailing headings without a following non-heading block stay as a standalone group in source order.
 */
function groupHeadingsWithFollowers(blocks, groupSlot) {
  const groups = [];
  let pendingHeadings = [];

  for (const b of blocks) {
    const kind = b.kind || b.type;
    if (kind === 'heading') {
      pendingHeadings.push(b);
      continue;
    }
    const members = [...pendingHeadings, b];
    pendingHeadings = [];
    groups.push({
      id: `g_${b.id}`,
      kind,
      slot: groupSlot,
      barrier: groupSlot === 'full',
      eligibleForHero: groupSlot === 'main',
      headings: members.slice(0, -1),
      primary: b,
      blocks: members,
      blockIds: members.map((x) => x.id),
      title: members.length > 1 ? members[0].text : (b.title || b.caption || b.label || ''),
      sourceIndex: members[0].sourceIndex,
    });
  }

  if (pendingHeadings.length > 0) {
    const first = pendingHeadings[0];
    groups.push({
      id: `g_${first.id}`,
      kind: 'heading',
      slot: groupSlot,
      barrier: groupSlot === 'full',
      eligibleForHero: false,
      headings: [],
      primary: first,
      blocks: pendingHeadings,
      blockIds: pendingHeadings.map((x) => x.id),
      title: first.text || '',
      sourceIndex: first.sourceIndex,
    });
  }

  return groups;
}

/**
 * Build ordered `posterGroups` respecting `::left:: / ::right::` spreads and `::full::` barriers.
 */
export function buildPosterGroups(posterBlocks) {
  const groups = [];
  let idx = 0;

  while (idx < posterBlocks.length) {
    const curSlot = posterBlocks[idx].slot || 'main';

    if (curSlot === 'left' || curSlot === 'right') {
      const leftRaw = [];
      const rightRaw = [];
      const startSourceIndex = posterBlocks[idx].sourceIndex;
      while (idx < posterBlocks.length && (posterBlocks[idx].slot === 'left' || posterBlocks[idx].slot === 'right')) {
        if (posterBlocks[idx].slot === 'left') leftRaw.push(posterBlocks[idx]);
        else rightRaw.push(posterBlocks[idx]);
        idx += 1;
      }
      const leftGroups = groupHeadingsWithFollowers(leftRaw, 'left');
      const rightGroups = groupHeadingsWithFollowers(rightRaw, 'right');
      const allBlockIds = [
        ...leftGroups.flatMap((g) => g.blockIds),
        ...rightGroups.flatMap((g) => g.blockIds),
      ];
      groups.push({
        id: `g_spread_${startSourceIndex + 1}`,
        kind: 'spread',
        slot: 'spread',
        barrier: true,
        eligibleForHero: false,
        left: leftGroups,
        right: rightGroups,
        blocks: [...leftRaw, ...rightRaw],
        blockIds: allBlockIds,
        title: leftGroups[0]?.title || rightGroups[0]?.title || '',
        sourceIndex: startSourceIndex,
      });
      continue;
    }

    // Contiguous run of same non-spread slot ('main' or 'full')
    const run = [];
    while (idx < posterBlocks.length && (posterBlocks[idx].slot || 'main') === curSlot) {
      run.push(posterBlocks[idx]);
      idx += 1;
    }
    groups.push(...groupHeadingsWithFollowers(run, curSlot));
  }

  return groups;
}

/**
 * Pick the FIRST eligible group in the FIRST nonempty priority category (then source order).
 * Never ranks by numeric magnitude!
 */
export function pickFirstEligible(groups, predicateList, excludeIds = new Set()) {
  for (const pred of predicateList) {
    for (const g of groups) {
      if (excludeIds.has(g.id)) continue;
      if (!g.eligibleForHero) continue;
      if (pred(g)) return g;
    }
  }
  return null;
}

/**
 * Localized kind label for truthful structural indexes (never relabelled as commentary).
 */
const KIND_LABELS = {
  kpi: '指标',
  fact: '核心数',
  bars: '排行条',
  quota: '配额',
  dumbbell: '前后对比',
  catbar: '构成条',
  tracker: '状态巡检',
  compare: '对比矩阵',
  layers: '分层栈',
  funnel: '转化漏斗',
  timeline: '时间轴',
  steps: '步骤',
  table: '数据表',
  code: '代码',
  terminal: '终端',
  files: '目录树',
  flow: '流程图',
  quote: '引语',
  'pros-cons': '取舍对比',
  annotated: '实图标注',
  shots: '实拍对比',
  quadrant: '四象限',
  specs: '规格表',
  callout: '提示',
  badges: '状态集',
  math: '公式',
  prose: '正文',
  heading: '小节',
  list: '清单',
  image: '插图',
  spread: '双栏对页',
};

export function localizedKindLabel(kind) {
  return KIND_LABELS[kind] || kind || '块';
}

export function buildSectionIndexEntries(posterGroups) {
  return posterGroups.map((g, idx) => {
    const label = g.title && g.title.trim()
      ? g.title.trim()
      : `${localizedKindLabel(g.kind)} #${idx + 1}`;
    return {
      ordinal: idx + 1,
      groupId: g.id,
      blockId: g.blockIds[0] || '',
      label,
      kind: g.kind,
    };
  });
}

/**
 * Prevent orphaned single trailing CJK character on multi-line titles (POSTER_TITLE_WIDOW_CHAR)
 * by wrapping the final two CJK graphemes + trailing punctuation in a non-breaking span.
 * Preserves the exact visible string character-for-character!
 */
export function renderWidowSafeTitle(rawTitle) {
  const html = renderInlineMarkdown(rawTitle || 'Visual Brief');
  // Only apply if ending in plain text with >= 2 CJK chars (and not inside an HTML tag)
  const m = /([\u4e00-\u9fff])([\u4e00-\u9fff][。！？：；、，.!?:;）」】》"'”’）\]]*)$/.exec(html);
  if (!m) return html;
  const prefix = html.slice(0, m.index);
  return `${prefix}<span class="vb-nowrap">${m[1]}${m[2]}</span>`;
}

export function hasInlineMarkup(rawTitle) {
  const s = String(rawTitle || '');
  return /`|\*\*|\*|<Badge\b/.test(s);
}

/**
 * Build a complete ownership map `{ blockId -> region }` for verification & receipts.
 */
export function verifyOwnershipIntegrity(posterBlocks, deepBlocks, posterHtml, deepHtml) {
  const posterMatches = [...String(posterHtml || '').matchAll(/data-block-id="(b\d+)"/g)].map((m) => m[1]);
  const deepMatches = [...String(deepHtml || '').matchAll(/data-block-id="(b\d+)"/g)].map((m) => m[1]);

  const seen = new Map();
  for (const id of posterMatches) seen.set(id, (seen.get(id) || 0) + 1);
  for (const id of deepMatches) seen.set(id, (seen.get(id) || 0) + 1);

  const expectedPoster = posterBlocks.map((b) => b.id);
  const expectedDeep = deepBlocks.map((b) => b.id);

  const duplicates = [...seen.entries()].filter(([, c]) => c > 1).map(([id]) => id);
  const missingPoster = expectedPoster.filter((id) => !posterMatches.includes(id));
  const missingDeep = expectedDeep.filter((id) => !deepMatches.includes(id));
  const leakedToPoster = expectedDeep.filter((id) => posterMatches.includes(id));
  const leakedToDeep = expectedPoster.filter((id) => deepMatches.includes(id));

  return {
    ok:
      duplicates.length === 0 &&
      missingPoster.length === 0 &&
      missingDeep.length === 0 &&
      leakedToPoster.length === 0 &&
      leakedToDeep.length === 0,
    posterOrder: posterMatches,
    deepOrder: deepMatches,
    duplicates,
    missingPoster,
    missingDeep,
    leakedToPoster,
    leakedToDeep,
  };
}

export function renderMetadataPairs(meta, exclude = new Set()) {
  const out = [];
  if (meta.kicker && !exclude.has('kicker')) out.push({ key: 'kicker', text: meta.kicker });
  if (meta.docId && !exclude.has('docId')) out.push({ key: 'docId', text: meta.docId });
  if (meta.badge && !exclude.has('badge')) out.push({ key: 'badge', text: meta.badge });
  if (meta.date && !exclude.has('date')) out.push({ key: 'date', text: meta.date });
  return out;
}

export function renderFooterValues(meta) {
  const left = meta.footerLeft || '';
  const source = meta.source || '';
  const right = meta.footerRight || '';
  // Preserve both source and footerLeft if both are supplied with different values!
  const leftCombined = left && source && left !== source ? `${left} · ${source}` : (left || source);
  return { left: leftCombined, right };
}

export function escapeMetaText(s) {
  return escapeHtml(s || '');
}
