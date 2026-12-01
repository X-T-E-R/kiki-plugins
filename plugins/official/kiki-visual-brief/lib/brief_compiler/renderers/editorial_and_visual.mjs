/**
 * Renderer Families 12–19: Editorial & Visual Proof Components (Grammar-Aware Morphologies).
 * Implements genuinely distinct child-role structures across shells while preserving 100% of
 * quantitative geometry (edge-pin SVG leaders, co-located clustering, Cartesian y-up quadrants,
 * explicit +/− and risk text cues so color is never the sole channel).
 */

import { escapeAttr, escapeHtml, renderInlineMarkdown } from '../escape.mjs';

function blockWrap(title, bodyHtml, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const head = title ? `<h3 class="vb-block-title is-m-${morph}">${renderInlineMarkdown(title)}</h3>` : '';
  return `<section class="vb-block is-m-${morph}">${head}${bodyHtml}</section>`;
}

/* ---------- Family 12: Pull Quote (C13) ---------- */

export function renderQuote(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const citeParts = [block.author, block.role, block.source].filter(Boolean).map(escapeHtml);
  const citeText = citeParts.join(' · ');

  if (morph === 'gazette' || morph === 'folio') {
    const cite = citeText ? `<figcaption class="vb-quote-cite micro-tag">— ${citeText}</figcaption>` : '';
    return `<section class="vb-block is-m-${morph}"><figure class="vb-print-quote"><blockquote class="vb-quote-body">“${renderInlineMarkdown(block.body)}”</blockquote>${cite}</figure></section>`;
  }

  if (morph === 'atelier') {
    const cite = citeText ? `<figcaption class="vb-atelier-cite micro-tag">${citeText}</figcaption>` : '';
    return `<section class="vb-block is-m-atelier"><figure class="vb-atelier-quote"><blockquote class="vb-quote-body">“${renderInlineMarkdown(block.body)}”</blockquote>${cite}</figure></section>`;
  }

  const cite = citeText ? `<figcaption class="vb-quote-cite micro-tag">— ${citeText}</figcaption>` : '';
  return `<section class="vb-block is-m-${morph}"><figure class="vb-quote"><blockquote class="vb-quote-body">“${renderInlineMarkdown(block.body)}”</blockquote>${cite}</figure></section>`;
}

/* ---------- Family 13: Pros / Cons (C14) ---------- */

export function renderProsCons(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const verdict = block.verdict ? `<div class="vb-pc-verdict">${renderInlineMarkdown(block.verdict)}</div>` : '';
  const isEpistemic = Boolean(block.epistemic);
  const proMark = isEpistemic ? '✓' : '+';
  const conMark = isEpistemic ? '!' : '−';
  const proItems = block.pros.length > 0
    ? block.pros
    : (isEpistemic ? ['无已核实原件/实测项（none verified）'] : []);
  const conItems = block.cons.length > 0
    ? block.cons
    : (isEpistemic ? ['当前无未验假设或 Mock 缺口'] : []);

  const leftHd = (fallback) => escapeHtml(block.leftLabel || fallback);
  const rightHd = (fallback) => escapeHtml(block.rightLabel || fallback);

  // Morphology 1: Gazette unboxed two-column argument (single vertical hairline, zero card cages!)
  if (morph === 'gazette') {
    const proLis = proItems.map((p) => `<li><span class="vb-pc-mark is-pro" aria-hidden="true">${proMark}</span><span>${renderInlineMarkdown(p)}</span></li>`).join('');
    const conLis = conItems.map((c) => `<li><span class="vb-pc-mark is-con" aria-hidden="true">${conMark}</span><span>${renderInlineMarkdown(c)}</span></li>`).join('');
    return blockWrap(
      block.title,
      `<div class="vb-arg-cols">` +
      `<div class="vb-arg-col is-pro"><div class="vb-arg-hd micro-tag">${leftHd('+ 优势')}</div><ul class="vb-pc-list">${proLis}</ul></div>` +
      `<div class="vb-arg-col is-con"><div class="vb-arg-hd micro-tag">${rightHd('− 代价')}</div><ul class="vb-pc-list">${conLis}</ul></div>` +
      `</div>${verdict}`,
      ctx
    );
  }

  // Morphology 2: Folio alternating signed lines (compact book ledger, zero nested boxes!)
  if (morph === 'folio') {
    const proTag = isEpistemic ? `${leftHd('[已实测/已核原页]')} ` : '';
    const conTag = isEpistemic ? `${rightHd('[未验假设/Mock]')} ` : '';
    const lines = [
      ...proItems.map((p) => `<li class="vb-signed-row is-pro"><span class="vb-signed-sym num">${proMark}</span><span>${proTag ? `<strong class="micro-tag">${proTag}</strong>` : ''}${renderInlineMarkdown(p)}</span></li>`),
      ...conItems.map((c) => `<li class="vb-signed-row is-con"><span class="vb-signed-sym num">${conMark}</span><span>${conTag ? `<strong class="micro-tag">${conTag}</strong>` : ''}${renderInlineMarkdown(c)}</span></li>`),
    ].join('');
    return blockWrap(block.title, `<ul class="vb-signed-lines">${lines}</ul>${verdict}`, ctx);
  }

  // Morphology 3: Atelier facing comparison spread
  if (morph === 'atelier') {
    const proLis = proItems.map((p) => `<li><span class="vb-pc-mark is-pro" aria-hidden="true">${proMark}</span><span>${renderInlineMarkdown(p)}</span></li>`).join('');
    const conLis = conItems.map((c) => `<li><span class="vb-pc-mark is-con" aria-hidden="true">${conMark}</span><span>${renderInlineMarkdown(c)}</span></li>`).join('');
    return blockWrap(
      block.title,
      `<div class="vb-facing-pc">` +
      `<div class="vb-facing-side is-pro"><div class="micro-tag vb-facing-hd">${leftHd('+ 增益')}</div><ul class="vb-pc-list">${proLis}</ul></div>` +
      `<div class="vb-facing-side is-con"><div class="micro-tag vb-facing-hd">${rightHd('− 约束')}</div><ul class="vb-pc-list">${conLis}</ul></div>` +
      `</div>${verdict}`,
      ctx
    );
  }

  // Morphology 4: Obsidian unboxed top-catchlit split rows
  if (morph === 'obsidian') {
    const proLis = proItems.map((p) => `<li><span class="vb-pc-mark is-pro" aria-hidden="true">${proMark}</span><span>${renderInlineMarkdown(p)}</span></li>`).join('');
    const conLis = conItems.map((c) => `<li><span class="vb-pc-mark is-con" aria-hidden="true">${conMark}</span><span>${renderInlineMarkdown(c)}</span></li>`).join('');
    return blockWrap(
      block.title,
      `<div class="vb-obs-pc">` +
      `<div class="vb-obs-pc-group"><span class="micro-tag vb-obs-pc-tag is-pro">${leftHd('+ PROS')}</span><ul class="vb-pc-list">${proLis}</ul></div>` +
      `<div class="vb-obs-pc-group"><span class="micro-tag vb-obs-pc-tag is-con">${rightHd('− CONS')}</span><ul class="vb-pc-list">${conLis}</ul></div>` +
      `</div>${verdict}`,
      ctx
    );
  }

  // Default / Swiss / Synth / Zine / Plate
  const proLis = proItems.map((p) => `<li><span class="vb-pc-mark" aria-hidden="true">${proMark}</span><span>${renderInlineMarkdown(p)}</span></li>`).join('');
  const conLis = conItems.map((c) => `<li><span class="vb-pc-mark" aria-hidden="true">${conMark}</span><span>${renderInlineMarkdown(c)}</span></li>`).join('');
  return blockWrap(
    block.title,
    `<div class="vb-pc-wrap"><div class="vb-pros-cons"><div class="vb-pc-col"><div class="micro-tag vb-pc-col-hd is-pro">${leftHd('+ 优势 / 收益')}</div><ul class="vb-pc-list">${proLis}</ul></div><div class="vb-pc-col is-cons"><div class="micro-tag vb-pc-col-hd is-con">${rightHd('− 代价 / 风险')}</div><ul class="vb-pc-list">${conLis}</ul></div>${verdict}</div></div>`,
    ctx
  );
}

/* ---------- Family 14: Annotated Shot (C15) & Before/After Shots (C23) ---------- */

function clusterPoints(points, threshold = 0.08) {
  const clusters = [];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    let hit = null;
    for (const c of clusters) {
      const dx = pt.u - c.u;
      const dy = pt.v - c.v;
      if (Math.hypot(dx, dy) < threshold) {
        hit = c;
        break;
      }
    }
    if (hit) {
      hit.indices.push(i + 1);
      hit.items.push(pt);
    } else {
      clusters.push({ u: pt.u, v: pt.v, indices: [i + 1], items: [pt] });
    }
  }
  return clusters;
}

export function renderAnnotated(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const clusters = clusterPoints(block.pins, 0.08);
  const leaders = [];
  const pinEls = clusters.map((c) => {
    const anchorX = c.u * 100;
    const anchorY = c.v * 100;
    const displayX = Math.min(93, Math.max(7, anchorX));
    const displayY = Math.min(91, Math.max(9, anchorY));
    const moved = Math.abs(displayX - anchorX) > 0.5 || Math.abs(displayY - anchorY) > 0.5;
    if (moved) {
      leaders.push(
        `<line x1="${anchorX.toFixed(2)}" y1="${anchorY.toFixed(2)}" x2="${displayX.toFixed(2)}" y2="${displayY.toFixed(2)}" stroke="#FFFFFF" stroke-width="1.2"/>` +
        `<line x1="${anchorX.toFixed(2)}" y1="${anchorY.toFixed(2)}" x2="${displayX.toFixed(2)}" y2="${displayY.toFixed(2)}" stroke="var(--accent)" stroke-width="0.6"/>` +
        `<circle cx="${anchorX.toFixed(2)}" cy="${anchorY.toFixed(2)}" r="1.1" fill="var(--accent)" stroke="#FFFFFF" stroke-width="0.5"/>`
      );
    }
    const label = c.indices.join(',');
    return `<span class="vb-annot-pin micro-tag" style="left:${displayX.toFixed(2)}%;top:${displayY.toFixed(2)}%;">${label}</span>`;
  }).join('');

  const leaderSvg = leaders.length > 0
    ? `<svg class="vb-annot-overlay" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${leaders.join('')}</svg>`
    : '';

  const legendItems = block.pins.map((p, idx) => {
    const detail = p.detail ? `：${renderInlineMarkdown(p.detail)}` : '';
    return `<li><span class="vb-pin-num micro-tag">${idx + 1}</span><span><strong>${renderInlineMarkdown(p.label)}</strong>${detail}</span></li>`;
  }).join('');

  const cap = block.caption ? `<figcaption class="micro-tag">${renderInlineMarkdown(block.caption)}</figcaption>` : '';
  return `<section class="vb-block is-m-${morph}"><figure class="vb-annot"><div class="vb-annot-frame"><div class="vb-annot-stage"><img src="${escapeAttr(block.src)}" alt="${escapeAttr(block.caption || 'Annotated visual')}">${leaderSvg}${pinEls}</div></div>${cap}<ol class="vb-annot-legend">${legendItems}</ol></figure></section>`;
}

export function renderShots(block, ctx = {}) {
  const cards = block.items.map((it) => {
    const toneCls = it.tone && it.tone !== 'neutral' ? ` is-${it.tone}` : '';
    return `<figure class="vb-shot-card"><div class="vb-shot-head micro-tag${toneCls}">${renderInlineMarkdown(it.label)}</div><img src="${escapeAttr(it.src)}" alt="${escapeAttr(it.label)}"></figure>`;
  }).join('');
  const cap = block.caption ? `<figcaption class="micro-tag">${renderInlineMarkdown(block.caption)}</figcaption>` : '';
  return blockWrap(block.title, `<figure class="vb-shots-fig"><div class="vb-shots-grid">${cards}</div>${cap}</figure>`, ctx);
}

/* ---------- Family 15: Quadrant 2x2 (C16, Cartesian y-up + Co-Located Clustering) ---------- */

export function renderQuadrant(block, ctx = {}) {
  const mapped = block.items.map((it) => ({ ...it, u: it.x, v: 1 - it.y }));
  const clusters = clusterPoints(mapped, 0.08);

  const dotsHtml = clusters.map((c) => {
    const leftPct = Math.min(92, Math.max(8, c.u * 100));
    const topPct = 22 + c.v * 56;
    const tone = c.items[0]?.tone || 'accent';
    const toneCls = tone !== 'accent' && tone !== 'neutral' ? ` is-${tone}` : '';
    return `<span class="vb-quad-dot micro-tag${toneCls}" style="left:${leftPct.toFixed(2)}%;top:${topPct.toFixed(2)}%;">${c.indices.join(',')}</span>`;
  }).join('');

  const legendHtml = block.items.map((it, idx) => {
    const toneCls = it.tone && it.tone !== 'accent' && it.tone !== 'neutral' ? ` is-tone-${it.tone}` : '';
    return `<li><span class="vb-pin-num micro-tag${toneCls}">${idx + 1}</span><span>${renderInlineMarkdown(it.name)} <span class="micro-tag">(${Math.round(it.x * 100)}, ${Math.round(it.y * 100)})</span></span></li>`;
  }).join('');

  return blockWrap(
    block.title,
    `<div class="vb-quad-wrap"><div class="vb-quad-axes micro-tag"><span>↑ ${escapeHtml(block.yAxis)}</span><span>${escapeHtml(block.xAxis)} →</span></div><div class="vb-quad-stage"><div class="vb-quad-cell q-tl"><span class="micro-tag">${escapeHtml(block.labels.tl.text)}</span></div><div class="vb-quad-cell q-tr"><span class="micro-tag">${escapeHtml(block.labels.tr.text)}</span></div><div class="vb-quad-cell q-bl"><span class="micro-tag">${escapeHtml(block.labels.bl.text)}</span></div><div class="vb-quad-cell q-br"><span class="micro-tag">${escapeHtml(block.labels.br.text)}</span></div>${dotsHtml}</div><ol class="vb-quad-legend">${legendHtml}</ol></div>`,
    ctx
  );
}

/* ---------- Family 16: Spec Grid (C17, Semantic <dl>/<dt>/<dd>) ---------- */

function visualLen(str) {
  let len = 0;
  for (const ch of String(str || '')) {
    len += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1;
  }
  return len;
}

export function renderSpecs(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';

  // Unboxed key-value ledger on Gazette / Folio / Obsidian
  if (morph === 'gazette' || morph === 'folio' || morph === 'obsidian') {
    const rows = block.items.map((it) => {
      const tag = it.tag ? ` <span class="vb-spec-tag micro-tag">[${escapeHtml(it.tag)}]</span>` : '';
      const note = it.note ? `<span class="vb-spec-note micro-tag">${renderInlineMarkdown(it.note)}</span>` : '';
      return `<div class="vb-spec-line"><dt class="micro-tag">${renderInlineMarkdown(it.key)}${tag}</dt><dd class="vb-spec-v${it.mono ? ' is-mono' : ''}">${renderInlineMarkdown(it.val)}${it.unit ? ` <span class="micro-tag">${escapeHtml(it.unit)}</span>` : ''}${note}</dd></div>`;
    }).join('');
    return blockWrap(block.title, `<dl class="vb-spec-ledger">${rows}</dl>`, ctx);
  }

  const cols = ctx.slotWidthPx && ctx.slotWidthPx < 300 ? 1 : block.cols;
  const items = block.items.map((it) => {
    const isWide = (visualLen(it.val) + visualLen(it.note)) > 28;
    const tag = it.tag ? `<span class="vb-spec-tag micro-tag">${escapeHtml(it.tag)}</span>` : '';
    const note = it.note ? `<div class="micro-tag">${renderInlineMarkdown(it.note)}</div>` : '';
    return `<div class="vb-spec-item${isWide ? ' is-wide' : ''}"><div class="vb-spec-head"><dt class="vb-spec-k micro-tag">${renderInlineMarkdown(it.key)}</dt>${tag}</div><dd class="vb-spec-v${it.mono ? ' is-mono' : ''}">${renderInlineMarkdown(it.val)}${it.unit ? `<span class="micro-tag"> ${escapeHtml(it.unit)}</span>` : ''}</dd>${note}</div>`;
  }).join('');
  return blockWrap(block.title, `<dl class="vb-specs" style="--vb-spec-cols:${cols}">${items}</dl>`, ctx);
}

/* ---------- Family 17: Callout (C18) / Banner / Sidenote (C24) ---------- */

const TONE_CUE = {
  info: 'INFO',
  ok: 'PASS',
  warn: 'WARN',
  bad: 'RISK',
  note: 'NOTE',
  accent: 'KEY',
  neutral: 'NOTE',
};

export function renderCallout(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const cue = TONE_CUE[block.tone] || 'NOTE';
  const placeCls = block.placement === 'banner' ? ' is-banner' : block.placement === 'sidenote' ? ' is-sidenote' : '';

  if (ctx.region === 'folio-rail' || ctx.region === 'folio-note-inline') {
    const title = block.title ? `<strong class="vb-sn-title">${renderInlineMarkdown(block.title)}</strong>` : '';
    return `<section class="vb-block is-m-folio-sn"><aside class="vb-sidenote-margin tone-${block.tone}"><span class="vb-callout-cue micro-tag">${cue}</span>${title}<div class="vb-callout-body">${renderInlineMarkdown(block.body)}</div></aside></section>`;
  }

  const head = block.title || block.placement !== 'banner'
    ? `<div class="vb-callout-head"><span class="vb-callout-cue micro-tag">${cue}</span>${block.title ? `<span>${renderInlineMarkdown(block.title)}</span>` : ''}</div>`
    : `<div class="vb-callout-head"><span class="vb-callout-cue micro-tag">${cue}</span><span>${renderInlineMarkdown(block.body)}</span></div>`;
  const body = (block.title || block.placement !== 'banner')
    ? `<div class="vb-callout-body">${renderInlineMarkdown(block.body)}</div>`
    : '';
  return `<section class="vb-block is-m-${morph}"><aside class="vb-callout tone-${block.tone}${placeCls}">${head}${body}</aside></section>`;
}

/* ---------- Family 18: Badge Wall (C19) ---------- */

const BADGE_CUE = {
  ok: 'PASS',
  warn: 'WARN',
  bad: 'RISK',
  accent: 'KEY',
  neutral: 'ITEM',
  info: 'INFO',
  note: 'NOTE',
};

export function renderBadges(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';

  // Unboxed keyed status register on Gazette / Folio / Obsidian / Plate (never color-only, never pill wall!)
  if (morph === 'gazette' || morph === 'folio' || morph === 'obsidian' || morph === 'plate') {
    const rows = block.items.map((it) => {
      const cue = BADGE_CUE[it.tone] || 'ITEM';
      const cls = it.tone && it.tone !== 'neutral' ? ` is-${it.tone}` : '';
      return `<li class="vb-reg-item${cls}"><span class="vb-reg-cue micro-tag">[${cue}]</span><span class="vb-reg-txt">${escapeHtml(it.text)}</span></li>`;
    }).join('');
    return blockWrap(block.title, `<ul class="vb-status-register">${rows}</ul>`, ctx);
  }

  const chips = block.items.map((it) => {
    const cls = it.tone && it.tone !== 'neutral' ? ` is-${it.tone}` : '';
    const cue = it.tone === 'bad' ? '✕ ' : it.tone === 'warn' ? '! ' : it.tone === 'ok' ? '✓ ' : '';
    return `<span class="vb-badge micro-tag${cls}">${cue}${escapeHtml(it.text)}</span>`;
  }).join('');
  return blockWrap(block.title, `<div class="vb-badges">${chips}</div>`, ctx);
}

/* ---------- Family 19: Theorem / Math Box (C20) ---------- */

function formatMathFormula(raw) {
  let s = escapeHtml(raw);
  s = s.replace(/\^\{([^}]+)\}/g, '<sup>$1</sup>');
  s = s.replace(/\^([0-9A-Za-z.+-]+)/g, '<sup>$1</sup>');
  s = s.replace(/_\{([^}]+)\}/g, '<sub>$1</sub>');
  s = s.replace(/([A-Za-z])_([A-Za-z0-9]+)/g, '$1<sub>$2</sub>');
  return s;
}

export function renderMath(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const num = block.num ? `<span class="micro-tag num">${escapeHtml(block.num)}</span>` : '';
  const legend = block.legend ? `<div class="vb-math-legend">${renderInlineMarkdown(block.legend)}</div>` : '';
  return `<section class="vb-block is-m-${morph}"><div class="vb-math"><div class="vb-math-head"><span class="micro-tag vb-math-lbl">${escapeHtml(block.label)}</span>${num}</div><div class="vb-math-expr">${formatMathFormula(block.expr)}</div>${legend}</div></section>`;
}

/* ---------- Markdown Prose / Heading / List / Image ---------- */

export function renderProse(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  return `<p class="vb-prose is-m-${morph}">${renderInlineMarkdown(block.text)}</p>`;
}

export function renderHeading(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const tag = block.level === 1 ? 'h2' : block.level === 2 ? 'h2' : 'h3';
  return `<${tag} class="vb-heading is-m-${morph}">${renderInlineMarkdown(block.text)}</${tag}>`;
}

export function renderList(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const tag = block.ordered ? 'ol' : 'ul';
  const lis = block.items.map((it) => `<li>${renderInlineMarkdown(it)}</li>`).join('');
  return `<${tag} class="vb-list is-m-${morph}">${lis}</${tag}>`;
}

export function renderImage(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const cap = block.alt ? `<figcaption class="micro-tag">${renderInlineMarkdown(block.alt)}</figcaption>` : '';
  return `<section class="vb-block is-m-${morph}"><figure class="vb-annot"><div class="vb-annot-frame"><img src="${escapeAttr(block.src)}" alt="${escapeAttr(block.alt || 'Brief visual')}" style="display:block;width:100%;height:auto;"></div>${cap}</figure></section>`;
}
