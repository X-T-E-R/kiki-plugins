/**
 * Renderer Families 1–8: Quantitative Data Primitives (Grammar-Aware Morphologies).
 * Every renderer receives `(block, ctx)` where `ctx = { shell, morphology, region, slotWidthPx, layout, outputMode }`.
 * Preserves 100% of quantitative math (`null` spark breaks, signed zero axis, `limit===0 -> 未定义`,
 * actual over-quota %, equal dumbbell `持平`, zero-length zero bars) while emitting genuinely distinct
 * child-role DOM structures per morphology.
 */

import { escapeHtml, formatNum, parseStrictNum, renderInlineMarkdown } from '../escape.mjs';

function blockWrap(title, bodyHtml, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const head = title ? `<h3 class="vb-block-title is-m-${morph}">${renderInlineMarkdown(title)}</h3>` : '';
  return `<section class="vb-block is-m-${morph}">${head}${bodyHtml}</section>`;
}

/* ---------- Family 1: KPI Grid (P1) & Hero Fact (C22) ---------- */

function renderSparklineSvg(series, tone, wide = false) {
  if (series === undefined) return '';
  const valid = series.filter((v) => v !== null);
  if (valid.length === 0) return '<span class="vb-spark-empty micro-tag">无序列</span>';

  const W = wide ? 116 : 68;
  const H = wide ? 26 : 20;
  const padY = 3.5;
  const strokeColor = tone === 'ok' ? 'var(--ok)' : tone === 'bad' ? 'var(--bad)' : tone === 'warn' ? 'var(--warn)' : 'var(--accent)';

  if (valid.length === 1) {
    return `<svg class="vb-spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true"><circle cx="${(W / 2).toFixed(1)}" cy="${(H / 2).toFixed(1)}" r="2.6" fill="${strokeColor}"/></svg>`;
  }

  const minV = Math.min(...valid);
  const maxV = Math.max(...valid);
  const span = maxV - minV;
  const stepX = series.length > 1 ? (W - 6) / (series.length - 1) : 0;
  const yOf = (v) => (span === 0 ? H / 2 : padY + ((maxV - v) / span) * (H - padY * 2));

  // Split into contiguous non-null runs so `null` strictly breaks the stroke path!
  const runs = [];
  let cur = [];
  for (let i = 0; i < series.length; i++) {
    const v = series[i];
    if (v === null) {
      if (cur.length > 0) {
        runs.push(cur);
        cur = [];
      }
    } else {
      cur.push([3 + i * stepX, yOf(v)]);
    }
  }
  if (cur.length > 0) runs.push(cur);

  const parts = [];
  for (const run of runs) {
    if (run.length === 1) {
      const [x, y] = run[0];
      parts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.2" fill="${strokeColor}"/>`);
    } else {
      const d = run.map(([x, y], idx) => `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      parts.push(`<path d="${d}" fill="none" stroke="${strokeColor}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`);
      const [lx, ly] = run[run.length - 1];
      parts.push(`<circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="2.2" fill="${strokeColor}"/>`);
    }
  }
  return `<svg class="vb-spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">${parts.join('')}</svg>`;
}

function renderDeltaSpan(it) {
  if (!it.delta) return '';
  const dText = String(it.delta).trim();
  const isNeg = dText.startsWith('-') || dText.startsWith('−') || dText.startsWith('↓');
  const isPos = dText.startsWith('+') || dText.startsWith('↑');
  let sem = 'is-neutral';
  if (isPos) sem = it.downIsGood ? 'is-bad' : 'is-good';
  else if (isNeg) sem = it.downIsGood ? 'is-good' : 'is-bad';
  const chipCls = it.chip ? ' is-chip' : '';
  return `<span class="vb-delta micro-tag ${sem}${chipCls}">${escapeHtml(dText)}</span>`;
}

export function renderKpi(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const region = ctx.region || '';

  // Morphology 1: Swiss Flood Cell — giant lead value + secondary ledger rows inside the flood cell
  if (morph === 'swiss' && region === 'flood') {
    const [lead, ...rest] = block.items;
    const leadSpark = renderSparklineSvg(lead.spark, lead.tone, false);
    const leadDelta = renderDeltaSpan(lead);
    const restHtml = rest.length > 0
      ? `<dl class="vb-flood-ledger">${rest.map((it) => {
          const d = it.delta ? ` <span class="vb-flood-delta micro-tag">${escapeHtml(it.delta)}</span>` : '';
          return `<div class="vb-flood-row"><dt class="micro-tag">${renderInlineMarkdown(it.label)}</dt><dd class="num"><strong>${escapeHtml(it.value)}</strong>${d}</dd></div>`;
        }).join('')}</dl>`
      : '';
    return (
      `<section class="vb-block is-m-swiss-flood">` +
      `<div class="vb-flood-hero">` +
      `<span class="vb-flood-label micro-tag">${renderInlineMarkdown(lead.label)}</span>` +
      `<div class="vb-flood-val num" data-primary-kpi="true">${escapeHtml(lead.value)}</div>` +
      `${leadSpark}${leadDelta}` +
      `</div>` +
      `${restHtml}` +
      `</section>`
    );
  }

  // Morphology 2A: Gazette compact horizontal ticker strip (3-col ruled broadsheet strip) vs sheet unboxed <dl>
  if (morph === 'gazette' && ctx.layout === 'compact' && block.items.length >= 2) {
    const cols = Math.min(3, block.items.length);
    const cells = block.items.map((it, idx) => {
      const tCls = it.tone && it.tone !== 'neutral' ? ` is-${it.tone}` : '';
      const primaryAttr = idx === 0 ? ' data-primary-kpi="true"' : '';
      const valCls = idx === 0 ? 'vb-kpi-val' : 'vb-kpi-subval';
      return (
        `<div class="vb-gz-ticker-cell">` +
        `<dt class="micro-tag">${renderInlineMarkdown(it.label)}</dt>` +
        `<dd><span class="${valCls} num${tCls}"${primaryAttr}>${escapeHtml(it.value)}</span>${renderDeltaSpan(it)}</dd>` +
        `</div>`
      );
    }).join('');
    return blockWrap(block.title, `<dl class="vb-gz-ticker" style="--vb-cols:${cols}">${cells}</dl>`, ctx);
  }

  // Morphology 2B: Gazette (sheet) / Folio — semantic unboxed <dl> paired term/value ledger (zero card tiles!)
  if (morph === 'gazette' || morph === 'folio') {
    const [lead, ...rest] = block.items;
    const leadTone = lead.tone && lead.tone !== 'neutral' ? ` is-${lead.tone}` : '';
    const leadRow =
      `<div class="vb-kpi-dl-lead">` +
      `<dt class="micro-tag">${renderInlineMarkdown(lead.label)}</dt>` +
      `<dd><span class="vb-kpi-val num${leadTone}" data-primary-kpi="true">${escapeHtml(lead.value)}</span>${renderSparklineSvg(lead.spark, lead.tone)}${renderDeltaSpan(lead)}</dd>` +
      `</div>`;
    const subRows = rest.map((it) => {
      const tCls = it.tone && it.tone !== 'neutral' ? ` is-${it.tone}` : '';
      return (
        `<div class="vb-kpi-dl-row">` +
        `<dt>${renderInlineMarkdown(it.label)}</dt>` +
        `<dd class="num"><strong class="vb-kpi-subval${tCls}">${escapeHtml(it.value)}</strong>${renderSparklineSvg(it.spark, it.tone)}${renderDeltaSpan(it)}</dd>` +
        `</div>`
      );
    }).join('');
    return blockWrap(block.title, `<dl class="vb-kpi-dl">${leadRow}${subRows}</dl>`, ctx);
  }

  // Morphology 3: Synth OLED Multi-Channel Scoped Readout (CH01 dominant + secondary channel rows)
  if (morph === 'synth') {
    const [lead, ...rest] = block.items;
    const leadSpark = renderSparklineSvg(lead.spark, lead.tone, true);
    const chRows = rest.map((it, i) => {
      const ch = `CH${String(i + 2).padStart(2, '0')}`;
      return (
        `<li class="vb-oled-ch">` +
        `<span class="vb-oled-chid micro-tag">${ch}</span>` +
        `<span class="vb-oled-chlabel">${renderInlineMarkdown(it.label)}</span>` +
        `<span class="vb-oled-chval num">${escapeHtml(it.value)}</span>` +
        `${renderSparklineSvg(it.spark, it.tone)}${renderDeltaSpan(it)}` +
        `</li>`
      );
    }).join('');
    return blockWrap(
      block.title,
      `<div class="vb-oled-readout">` +
      `<div class="vb-oled-main">` +
      `<div class="vb-oled-main-meta"><span class="vb-oled-chid micro-tag">CH01</span><span class="vb-oled-main-lbl micro-tag">${renderInlineMarkdown(lead.label)}</span></div>` +
      `<div class="vb-oled-main-row"><span class="vb-kpi-val vb-oled-val num" data-primary-kpi="true">${escapeHtml(lead.value)}</span>${leadSpark}${renderDeltaSpan(lead)}</div>` +
      `</div>` +
      `${chRows ? `<ol class="vb-oled-channels">${chRows}</ol>` : ''}` +
      `</div>`,
      ctx
    );
  }

  // Morphology 4: Atelier Recto Statement — one monumental focal figure + secondary footnote list
  if (morph === 'atelier' && region === 'atelier-recto') {
    const [lead, ...rest] = block.items;
    const footRows = rest.map((it) =>
      `<div class="vb-recto-foot-item"><span class="micro-tag">${renderInlineMarkdown(it.label)}</span><strong class="num">${escapeHtml(it.value)}</strong>${renderDeltaSpan(it)}</div>`
    ).join('');
    return (
      `<section class="vb-block is-m-atelier-recto">` +
      `<figure class="vb-recto-stat">` +
      `<figcaption class="micro-tag vb-recto-kicker">${renderInlineMarkdown(lead.label)}</figcaption>` +
      `<div class="vb-recto-val num" data-primary-kpi="true">${escapeHtml(lead.value)}</div>` +
      `<div class="vb-recto-meta">${renderSparklineSvg(lead.spark, lead.tone, true)}${renderDeltaSpan(lead)}</div>` +
      `${footRows ? `<div class="vb-recto-foot">${footRows}</div>` : ''}` +
      `</figure>` +
      `</section>`
    );
  }

  // Morphology 5: Obsidian Unboxed Luminous Strip
  if (morph === 'obsidian') {
    const [lead, ...rest] = block.items;
    const leadTone = lead.tone && lead.tone !== 'neutral' ? ` is-${lead.tone}` : '';
    const subRows = rest.map((it) => {
      const tCls = it.tone && it.tone !== 'neutral' ? ` is-${it.tone}` : '';
      return `<div class="vb-obs-kpi-sub"><span class="micro-tag">${renderInlineMarkdown(it.label)}</span><strong class="num${tCls}">${escapeHtml(it.value)}</strong>${renderDeltaSpan(it)}</div>`;
    }).join('');
    return blockWrap(
      block.title,
      `<div class="vb-obs-kpi">` +
      `<div class="vb-obs-kpi-lead"><span class="micro-tag">${renderInlineMarkdown(lead.label)}</span><div class="vb-obs-kpi-num-row"><span class="vb-kpi-val num${leadTone}" data-primary-kpi="true">${escapeHtml(lead.value)}</span>${renderSparklineSvg(lead.spark, lead.tone, true)}${renderDeltaSpan(lead)}</div></div>` +
      `${subRows ? `<div class="vb-obs-kpi-subs">${subRows}</div>` : ''}` +
      `</div>`,
      ctx
    );
  }

  // Default / Zine / Plate / Swiss-body: single designated primary (index 0) + secondary metrics
  const cols = ctx.slotWidthPx && ctx.slotWidthPx < 300 ? Math.min(2, block.items.length) : Math.min(block.cols || 3, block.items.length);
  const cells = block.items.map((it, idx) => {
    const valTone = it.tone && it.tone !== 'neutral' ? ` is-${it.tone}` : '';
    const primaryAttr = idx === 0 ? ' data-primary-kpi="true"' : '';
    const valCls = idx === 0 ? 'vb-kpi-val' : 'vb-kpi-subval';
    const sparkHtml = renderSparklineSvg(it.spark, it.tone);
    return (
      `<div class="vb-kpi${idx === 0 ? ' is-lead' : ''}">` +
      `<span class="vb-kpi-label micro-tag">${renderInlineMarkdown(it.label)}</span>` +
      `<div class="vb-kpi-main"><span class="${valCls} num${valTone}"${primaryAttr}>${escapeHtml(it.value)}</span>${sparkHtml}</div>` +
      `${renderDeltaSpan(it)}` +
      `</div>`
    );
  }).join('');
  return blockWrap(block.title, `<div class="vb-kpi-grid" style="--vb-cols:${cols}">${cells}</div>`, ctx);
}

export function renderFact(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const toneCls = block.tone && block.tone !== 'neutral' ? ` is-${block.tone}` : '';
  const sub = block.sub ? `<div class="vb-fact-sub micro-tag">${renderInlineMarkdown(block.sub)}</div>` : '';

  if (morph === 'swiss' && ctx.region === 'flood') {
    return `<section class="vb-block is-m-swiss-flood"><div class="vb-flood-hero"><span class="vb-flood-label micro-tag">${renderInlineMarkdown(block.label)}</span><div class="vb-flood-val num" data-primary-kpi="true">${escapeHtml(block.value)}</div>${sub}</div></section>`;
  }
  if (morph === 'atelier' && ctx.region === 'atelier-recto') {
    return `<section class="vb-block is-m-atelier-recto"><figure class="vb-recto-stat"><figcaption class="micro-tag vb-recto-kicker">${renderInlineMarkdown(block.label)}</figcaption><div class="vb-recto-val num" data-primary-kpi="true">${escapeHtml(block.value)}</div>${sub}</figure></section>`;
  }
  if (morph === 'gazette' || morph === 'folio' || morph === 'obsidian') {
    return `<section class="vb-block is-m-${morph}"><div class="vb-fact-unboxed${toneCls}"><div class="vb-fact-val num${toneCls}" data-primary-kpi="true">${escapeHtml(block.value)}</div><div class="vb-fact-label">${renderInlineMarkdown(block.label)}</div>${sub}</div></section>`;
  }
  return `<section class="vb-block is-m-${morph}"><div class="vb-fact${toneCls}"><div class="vb-fact-val num${toneCls}" data-primary-kpi="true">${escapeHtml(block.value)}</div><div class="vb-fact-label">${renderInlineMarkdown(block.label)}</div>${sub}</div></section>`;
}

/* ---------- Family 2: BarList (P2a) & Quota (P2b) ---------- */

function formatUnitVal(num, unit) {
  const s = formatNum(num);
  const u = unit || '';
  if (/^[$¥€£]$/.test(u)) {
    return num < 0 ? `-${u}${formatNum(Math.abs(num))}` : `${u}${s}`;
  }
  return `${s}${u}`;
}

function computeBarMetrics(block) {
  const vals = block.items.map((it) => it.num);
  const minV = Math.min(0, ...vals);
  const maxV = block.max !== null ? Math.max(block.max, ...vals) : Math.max(0, ...vals);
  const hasNeg = minV < 0;
  const span = maxV - minV;
  const zeroPct = hasNeg && span > 0 ? ((0 - minV) / span) * 100 : 0;

  const computed = block.items.map((it) => {
    const disp = it.display ?? formatUnitVal(it.num, block.unit);
    let leftPct = 0;
    let widthPct = 0;
    if (span > 0 && it.num !== 0) {
      if (hasNeg) {
        if (it.num > 0) {
          leftPct = zeroPct;
          widthPct = (it.num / span) * 100;
        } else {
          widthPct = (Math.abs(it.num) / span) * 100;
          leftPct = zeroPct - widthPct;
        }
      } else {
        widthPct = Math.max(0, (it.num / span) * 100);
      }
    }
    return { it, disp, leftPct, widthPct };
  });

  return { minV, maxV, hasNeg, span, zeroPct, computed };
}

export function renderBars(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const { minV, maxV, hasNeg, zeroPct, computed } = computeBarMetrics(block);
  const u = block.unit || '';

  // Morphology 1: Gazette direct-labelled bars beside a common numeric baseline axis (zero boxed track!)
  if (morph === 'gazette') {
    const rows = computed.map(({ it, disp, leftPct, widthPct }) => {
      const toneCls = it.tone && it.tone !== 'neutral' ? ` is-${it.tone}` : '';
      const hlCls = it.highlight ? ' is-highlight' : '';
      const zeroMark = hasNeg ? `<span class="vb-bar-zero" style="left:${zeroPct.toFixed(4)}%"></span>` : '';
      return (
        `<div class="vb-axis-row${hlCls}">` +
        `<span class="vb-axis-lbl">${renderInlineMarkdown(it.label)}</span>` +
        `<div class="vb-axis-plot">${zeroMark}<span class="vb-axis-bar${toneCls}" style="left:${leftPct.toFixed(4)}%;width:${widthPct.toFixed(4)}%"></span></div>` +
        `<span class="vb-axis-val num">${escapeHtml(disp)}</span>` +
        `</div>`
      );
    }).join('');
    const axisTicks = `<div class="vb-axis-scale micro-tag num"><div class="vb-axis-scale-track"><span>${escapeHtml(formatUnitVal(minV, u))}</span><span>${escapeHtml(formatUnitVal(maxV, u))}</span></div></div>`;
    return blockWrap(block.title, `<div class="vb-axis-bars">${rows}${axisTicks}</div>`, ctx);
  }

  // Morphology 2: Cyanotype Plate centered ruled measurement figure + keyed HTML legend
  if (morph === 'plate') {
    const svgW = 360;
    const rowH = ctx.layout === 'compact' ? 21 : 25;
    const svgH = Math.max(48, computed.length * rowH + 18);
    const plotL = 34;
    const plotR = 344;
    const plotW = plotR - plotL;
    const zeroX = plotL + (zeroPct / 100) * plotW;

    const svgRows = computed.map(({ it, leftPct, widthPct }, idx) => {
      const y = 10 + idx * rowH;
      const bx = plotL + (leftPct / 100) * plotW;
      const bw = (widthPct / 100) * plotW;
      const fill = it.tone === 'ok' ? 'var(--ok)' : it.tone === 'bad' ? 'var(--bad)' : it.tone === 'warn' ? 'var(--warn)' : it.highlight ? 'var(--accent)' : 'var(--rule-strong)';
      return (
        `<text x="6" y="${y + 13}" font-size="14" fill="var(--fg)" font-family="var(--font-mono)">${String(idx + 1).padStart(2, '0')}</text>` +
        `<line x1="${plotL}" y1="${y + 10}" x2="${plotR}" y2="${y + 10}" stroke="var(--rule)" stroke-width="0.8" stroke-dasharray="2 3"/>` +
        (bw > 0 ? `<rect x="${bx.toFixed(1)}" y="${y + 4}" width="${bw.toFixed(1)}" height="12" fill="${fill}"/>` : '')
      );
    }).join('');

    const figSvg =
      `<svg class="vb-plate-svg" viewBox="0 0 ${svgW} ${svgH}" width="100%" aria-hidden="true">` +
      `<line x1="${zeroX.toFixed(1)}" y1="4" x2="${zeroX.toFixed(1)}" y2="${svgH - 14}" stroke="var(--fg)" stroke-width="1.2"/>` +
      `${svgRows}` +
      `<line x1="${plotL}" y1="${svgH - 14}" x2="${plotR}" y2="${svgH - 14}" stroke="var(--rule-strong)" stroke-width="1"/>` +
      `</svg>`;

    const keyItems = computed.map(({ it, disp }, idx) =>
      `<li><span class="vb-plate-key-idx micro-tag">${String(idx + 1).padStart(2, '0')}</span><span class="vb-plate-key-lbl">${renderInlineMarkdown(it.label)}</span><strong class="num">${escapeHtml(disp)}</strong></li>`
    ).join('');

    return blockWrap(
      block.title,
      `<figure class="vb-plate-fig">${figSvg}<figcaption class="micro-tag num">SCALE: ${formatNum(minV)}${escapeHtml(u)} — ${formatNum(maxV)}${escapeHtml(u)}</figcaption><ol class="vb-fig-key">${keyItems}</ol></figure>`,
      ctx
    );
  }

  // Morphology 3: Synth shared readout scale + channel-indexed meter rows
  if (morph === 'synth') {
    const scaleBar = `<div class="vb-synth-scale micro-tag num"><span>SCALE</span><span>${formatNum(minV)}${escapeHtml(u)}</span><span>${formatNum((minV + maxV) / 2)}${escapeHtml(u)}</span><span>${formatNum(maxV)}${escapeHtml(u)}</span></div>`;
    const rows = computed.map(({ it, disp, leftPct, widthPct }, idx) => {
      const toneCls = it.tone && it.tone !== 'neutral' ? ` is-${it.tone}` : '';
      const hlCls = it.highlight ? ' is-highlight' : '';
      const zeroMark = hasNeg ? `<span class="vb-bar-zero" style="left:${zeroPct.toFixed(4)}%"></span>` : '';
      return (
        `<div class="vb-synth-bar-row${hlCls}">` +
        `<span class="vb-synth-ch micro-tag">B${idx + 1}</span>` +
        `<div class="vb-synth-bar-main">` +
        `<div class="vb-bar-head"><span class="vb-bar-name">${renderInlineMarkdown(it.label)}</span><span class="vb-bar-val num">${escapeHtml(disp)}</span></div>` +
        `<div class="vb-bar-track">${zeroMark}<span class="vb-bar-fill${toneCls}" style="left:${leftPct.toFixed(4)}%;width:${widthPct.toFixed(4)}%"></span></div>` +
        `</div>` +
        `</div>`
      );
    }).join('');
    return blockWrap(block.title, `<div class="vb-synth-bars">${scaleBar}${rows}</div>`, ctx);
  }

  // Morphology 4: Obsidian compact ledger rows with embedded luminous hairline trace (zero boxed track)
  if (morph === 'obsidian') {
    const rows = computed.map(({ it, disp, leftPct, widthPct }) => {
      const toneCls = it.tone && it.tone !== 'neutral' ? ` is-${it.tone}` : '';
      const hlCls = it.highlight ? ' is-highlight' : '';
      const zeroMark = hasNeg ? `<span class="vb-bar-zero" style="left:${zeroPct.toFixed(4)}%"></span>` : '';
      return (
        `<div class="vb-trace-row${hlCls}">` +
        `<span class="vb-trace-lbl">${renderInlineMarkdown(it.label)}</span>` +
        `<div class="vb-trace-rail">${zeroMark}<span class="vb-trace-beam${toneCls}" style="left:${leftPct.toFixed(4)}%;width:${widthPct.toFixed(4)}%"></span></div>` +
        `<span class="vb-trace-val num">${escapeHtml(disp)}</span>` +
        `</div>`
      );
    }).join('');
    return blockWrap(block.title, `<div class="vb-trace-ledger">${rows}</div>`, ctx);
  }

  // Default / Swiss / Folio / Zine / Atelier
  const rows = computed.map(({ it, disp, leftPct, widthPct }) => {
    const toneCls = it.tone && it.tone !== 'neutral' ? ` is-${it.tone}` : '';
    const hlCls = it.highlight ? ' is-highlight' : '';
    const zeroMark = hasNeg ? `<span class="vb-bar-zero" style="left:${zeroPct.toFixed(4)}%"></span>` : '';
    return `<div class="vb-bar-item${hlCls}"><div class="vb-bar-head"><span class="vb-bar-name">${renderInlineMarkdown(it.label)}</span><span class="vb-bar-val num">${escapeHtml(disp)}</span></div><div class="vb-bar-track">${zeroMark}<span class="vb-bar-fill${toneCls}" style="left:${leftPct.toFixed(4)}%;width:${widthPct.toFixed(4)}%"></span></div></div>`;
  }).join('');

  return blockWrap(block.title, `<div class="vb-barlist">${rows}</div>`, ctx);
}

export function renderQuota(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const rows = block.items.map((it, idx) => {
    if (it.limit === 0) {
      return `<div class="vb-prog-item"><div class="vb-prog-head"><span class="vb-prog-name">${renderInlineMarkdown(it.label)}</span><span class="vb-prog-meta num"><strong>${formatNum(it.used)}</strong> / 0${escapeHtml(it.unit)} <em class="vb-pct-tag micro-tag">未定义</em></span></div><div class="vb-prog-rail-wrap"><div class="vb-prog-rail"></div></div></div>`;
    }
    const ratio = it.used / it.limit;
    const pct = ratio * 100;
    const clampedPct = Math.min(100, Math.max(0, pct));
    const isOver = it.used > it.limit;
    const warnRatio = it.warn !== null ? it.warn / it.limit : 0.8;
    const tone = isOver ? 'bad' : ratio >= warnRatio ? 'warn' : 'ok';
    const overCls = isOver ? ' is-over' : '';
    const threshMark = it.warn !== null && warnRatio > 0 && warnRatio <= 1
      ? `<span class="vb-prog-thresh" style="left:${(warnRatio * 100).toFixed(2)}%"></span>`
      : '';
    const threshText = it.warn !== null
      ? `<span class="micro-tag">${escapeHtml(it.warnLabel || '预警线')} ${formatNum(it.warn)}${escapeHtml(it.unit)} (${Math.round(warnRatio * 100)}%)</span>`
      : '';
    const overText = isOver ? `<span class="micro-tag vb-over-flag">超额 +${formatNum(it.used - it.limit)}${escapeHtml(it.unit)}</span>` : '';
    const subRow = threshText || overText ? `<div class="vb-prog-sub">${threshText}${overText}</div>` : '';
    const chPrefix = morph === 'synth' ? `<span class="vb-synth-ch micro-tag">Q${idx + 1}</span>` : '';

    return (
      `<div class="vb-prog-item${morph === 'obsidian' ? ' is-obsidian-row' : ''}">` +
      `<div class="vb-prog-head"><span class="vb-prog-name">${chPrefix}${renderInlineMarkdown(it.label)}</span><span class="vb-prog-meta num"><strong>${formatNum(it.used)}</strong> / ${formatNum(it.limit)}${escapeHtml(it.unit)} <em class="vb-pct-tag micro-tag is-${tone}">${pct.toFixed(1)}%</em></span></div>` +
      `<div class="vb-prog-rail-wrap"><div class="vb-prog-rail"><div class="vb-prog-fill is-${tone}${overCls}" style="width:${clampedPct.toFixed(4)}%"></div></div>${threshMark}</div>` +
      `${subRow}` +
      `</div>`
    );
  }).join('');

  return blockWrap(block.title, `<div class="vb-prog-list">${rows}</div>`, ctx);
}

/* ---------- Family 3: Dumbbell (P3) ---------- */

export function renderDumbbell(block, ctx = {}) {
  const allVals = block.items.flatMap((it) => [it.before, it.after]);
  const minV = Math.min(...allVals);
  const maxV = Math.max(...allVals);
  const pad = maxV === minV ? (Math.abs(minV) * 0.1 || 1) : (maxV - minV) * 0.06;
  const lo = minV >= 0 ? Math.max(0, minV - pad) : minV - pad;
  const hi = maxV + pad;
  const span = hi - lo || 1;
  const pos = (v) => ((v - lo) / span) * 100;

  const legend = `<div class="vb-db-legend micro-tag"><span>○ ${escapeHtml(block.beforeLabel)} → ● ${escapeHtml(block.afterLabel)}</span><span class="num">${formatNum(lo)}${escapeHtml(block.unit)} – ${formatNum(hi)}${escapeHtml(block.unit)}</span></div>`;

  const rows = block.items.map((it) => {
    const diff = it.after - it.before;
    const isEqual = diff === 0;
    const u = it.unit || block.unit || '';
    let sem = 'is-neutral';
    let deltaText = '持平';
    if (!isEqual) {
      const improved = it.downIsGood ? diff < 0 : diff > 0;
      sem = improved ? 'is-good' : 'is-bad';
      const sign = diff > 0 ? '+' : '';
      deltaText = `${sign}${formatNum(diff)}${u}`;
    }
    const pBefore = pos(it.before);
    const pAfter = pos(it.after);
    const segLeft = Math.min(pBefore, pAfter);
    const segWidth = Math.abs(pAfter - pBefore);
    const segTone = sem === 'is-bad' ? ' is-bad' : sem === 'is-neutral' ? ' is-neutral' : '';
    const dotsHtml = isEqual
      ? `<span class="vb-db-dot is-equal" style="left:${pBefore.toFixed(3)}%"></span>`
      : `<span class="vb-db-seg${segTone}" style="left:${segLeft.toFixed(3)}%;width:${segWidth.toFixed(3)}%"></span><span class="vb-db-dot is-before" style="left:${pBefore.toFixed(3)}%"></span><span class="vb-db-dot is-after${segTone}" style="left:${pAfter.toFixed(3)}%"></span>`;

    return `<div class="vb-db-row"><div class="vb-db-head"><span class="vb-db-label">${renderInlineMarkdown(it.label)}</span><span class="vb-db-nums num">${formatNum(it.before)}${escapeHtml(u)} → <strong>${formatNum(it.after)}${escapeHtml(u)}</strong><span class="vb-db-delta ${sem}">${escapeHtml(deltaText)}</span></span></div><div class="vb-db-track"><span class="vb-db-rail"></span>${dotsHtml}</div></div>`;
  }).join('');

  return blockWrap(block.title, `<div class="vb-dumbbell">${legend}${rows}</div>`, ctx);
}

/* ---------- Family 4: CategoryBar (P4a) & StatusTracker (P4b) ---------- */

export function renderCatbar(block, ctx = {}) {
  const total = block.segments.reduce((s, x) => s + x.count, 0);
  if (total === 0) {
    return blockWrap(block.title, '<div class="vb-empty micro-tag">总计 N=0（无分布样本）</div>', ctx);
  }
  const segsHtml = block.segments.map((s) => {
    const w = (s.count / total) * 100;
    return `<span class="vb-cat-seg is-${s.tone}" style="width:${w.toFixed(4)}%"></span>`;
  }).join('');
  const legHtml = block.segments.map((s) => {
    const pct = ((s.count / total) * 100).toFixed(1);
    return `<span class="vb-cat-leg-item micro-tag"><span class="vb-cat-swatch is-${s.tone}"></span>${escapeHtml(s.label)} <strong>${formatNum(s.count)}/${formatNum(total)}</strong> (${pct}%)</span>`;
  }).join('');
  return blockWrap(block.title, `<div class="vb-catbar-wrap"><div class="vb-catbar">${segsHtml}</div><div class="vb-catbar-legend">${legHtml}</div></div>`, ctx);
}

export function renderTracker(block, ctx = {}) {
  const cells = block.items.map((st, idx) => `<span class="vb-tr-cell is-${st}" title="#${idx + 1} ${st}"></span>`).join('');
  const counts = { ok: 0, warn: 0, bad: 0, miss: 0 };
  block.items.forEach((st) => { counts[st] = (counts[st] || 0) + 1; });
  const sumParts = [
    counts.ok ? `正常 ${counts.ok}` : '',
    counts.warn ? `预警 ${counts.warn}` : '',
    counts.bad ? `异常 ${counts.bad}` : '',
    counts.miss ? `缺失 ${counts.miss}` : '',
  ].filter(Boolean).join(' · ');
  const summary = block.summary ? `${block.summary} · ${sumParts}` : `${block.items.length} 项：${sumParts}`;
  return blockWrap(block.title, `<div class="vb-tracker-wrap"><div class="vb-tracker">${cells}</div><div class="vb-tracker-summary micro-tag">${escapeHtml(summary)}</div></div>`, ctx);
}

/* ---------- Family 5: CompareMatrix (P5) ---------- */

export function renderCompare(block, ctx = {}) {
  const cols = block.options.length;
  const headCells = block.options.map((o) => {
    const recCls = o.recommended ? ' is-rec' : '';
    const flag = o.recommended ? '<span class="vb-pct-tag micro-tag is-ok">推荐</span>' : '';
    return `<div class="vb-cm-opt-hd micro-tag${recCls}"><span>${renderInlineMarkdown(o.label)}</span>${flag}</div>`;
  }).join('');
  const rowsHtml = block.rows.map((r) => {
    const cells = block.options.map((o, idx) => {
      const recCls = o.recommended ? ' is-rec' : '';
      return `<div class="vb-cm-cell${recCls}">${renderInlineMarkdown(r.values[idx] ?? '—')}</div>`;
    }).join('');
    return `<div class="vb-cm-row"><div class="vb-cm-dim micro-tag">${renderInlineMarkdown(r.dimension)}</div>${cells}</div>`;
  }).join('');
  return blockWrap(block.title, `<div class="vb-cm-wrap"><div class="vb-cm" style="--vb-opt-cols:${cols}"><div class="vb-cm-head"><div class="vb-cm-head-dim micro-tag">维度</div>${headCells}</div>${rowsHtml}</div></div>`, ctx);
}

/* ---------- Family 6: LayerStack (P6a) & StageFunnel (P6b) ---------- */

export function renderLayers(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  // Morphology 1: Editorial / Unboxed semantic definition-list layer ledger (<dl>)
  if (morph === 'gazette' || morph === 'folio' || morph === 'atelier' || morph === 'obsidian') {
    const rows = block.layers.map((l, idx) => {
      const ord = `L${idx + 1}`;
      const items = l.nodes.map((n) => `<li>${renderInlineMarkdown(n)}</li>`).join('');
      return (
        `<div class="vb-layer-dl-row is-${l.tone}">` +
        `<dt class="vb-layer-dl-term"><span class="vb-layer-dl-ord micro-tag">${ord}</span><strong>${renderInlineMarkdown(l.name)}</strong></dt>` +
        `<dd class="vb-layer-dl-desc"><ul class="vb-layer-dl-list">${items}</ul></dd>` +
        `</div>`
      );
    }).join('');
    return blockWrap(block.title, `<dl class="vb-layer-dl">${rows}</dl>`, ctx);
  }

  // Morphology 2: Grid / Chassis / Plate architectural tier stack
  const rows = block.layers.map((l) => {
    const chips = l.nodes.map((n) => `<span class="vb-layer-chip">${renderInlineMarkdown(n)}</span>`).join('');
    return `<div class="vb-layer is-${l.tone}"><div class="vb-layer-tag micro-tag">${renderInlineMarkdown(l.name)}</div><div class="vb-layer-nodes">${chips}</div></div>`;
  }).join('');
  return blockWrap(block.title, `<div class="vb-stack">${rows}</div>`, ctx);
}

export function renderFunnel(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const first = block.stages[0].count;
  const modeLabel = block.rateMode === 'of_prev' ? '比例口径：较上层 (n_i / n_{i-1})' : '比例口径：较首层 (n_i / n_0)';
  const computed = block.stages.map((s, idx) => {
    const widthPct = first > 0 && s.count > 0 ? Math.min(100, (s.count / first) * 100) : 0;
    let rateText = '100.0%';
    if (idx > 0) {
      const denom = block.rateMode === 'of_prev' ? block.stages[idx - 1].count : first;
      rateText = denom > 0 ? `${((s.count / denom) * 100).toFixed(1)}%` : '—';
    }
    return { s, idx, widthPct, rateText };
  });

  // Morphology 1: Editorial / Instrument inline ordered conversion ledger (<figure>/<ol>/<li>)
  if (morph === 'gazette' || morph === 'folio' || morph === 'atelier' || morph === 'obsidian' || morph === 'synth') {
    const items = computed.map(({ s, idx, widthPct, rateText }) => {
      const ord = String(idx + 1).padStart(2, '0');
      return (
        `<li class="vb-fn-li">` +
        `<span class="vb-fn-ord micro-tag">${ord}</span>` +
        `<span class="vb-fn-name">${renderInlineMarkdown(s.label)}</span>` +
        `<span class="vb-fn-bar"><i class="vb-fn-fill is-${s.tone}" style="width:${widthPct.toFixed(3)}%"></i></span>` +
        `<strong class="vb-fn-val num">${formatNum(s.count)}</strong>` +
        `<span class="vb-fn-rate micro-tag num">${rateText}</span>` +
        `</li>`
      );
    }).join('');
    return blockWrap(
      block.title,
      `<figure class="vb-fn-ledger"><figcaption class="micro-tag">${modeLabel}</figcaption><ol class="vb-fn-ol">${items}</ol></figure>`,
      ctx
    );
  }

  // Morphology 2: Stacked bar funnel (<div class="vb-funnel">)
  const rows = computed.map(({ s, widthPct, rateText }) =>
    `<div class="vb-fn-row"><div class="vb-fn-head"><span class="vb-fn-label">${renderInlineMarkdown(s.label)}</span><span class="vb-fn-stats num">${formatNum(s.count)} <span class="micro-tag">(${rateText})</span></span></div><div class="vb-fn-track"><div class="vb-fn-fill is-${s.tone}" style="width:${widthPct.toFixed(3)}%"></div></div></div>`
  ).join('');
  return blockWrap(block.title, `<div class="vb-funnel"><div class="micro-tag">${modeLabel}</div>${rows}</div>`, ctx);
}

/* ---------- Family 7: Timeline (P7) & Steps Checklist (C21) ---------- */

export function renderTimeline(block, ctx = {}) {
  const hasTime = block.items.some((it) => Boolean(it.time));
  const singleCls = block.items.length === 1 ? ' is-single' : '';
  const noTimeCls = hasTime ? '' : ' no-time';
  const rows = block.items.map((it) => {
    const timeCol = hasTime ? `<span class="vb-tl-time micro-tag">${escapeHtml(it.time || '')}</span>` : '';
    const detail = it.detail ? `<span class="vb-tl-detail">${renderInlineMarkdown(it.detail)}</span>` : '';
    return `<li class="vb-tl-item is-${it.tone}">${timeCol}<span class="vb-tl-rail"><span class="vb-tl-dot"></span></span><div class="vb-tl-body"><strong>${renderInlineMarkdown(it.title)}</strong>${detail}</div></li>`;
  }).join('');
  return blockWrap(block.title, `<ol class="vb-timeline${noTimeCls}${singleCls}">${rows}</ol>`, ctx);
}

const STEP_STATUS_TEXT = {
  done: 'DONE',
  active: 'NOW',
  fail: 'FAIL',
  todo: 'NEXT',
};

export function renderSteps(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const symbolMap = { done: '✓', fail: '✕' };

  // Morphology 1: Gazette / Folio hanging numbered procedure (zero circle badges, zero rail boxes)
  if (morph === 'gazette' || morph === 'folio') {
    const rows = block.items.map((it, idx) => {
      const ord = String(idx + 1).padStart(2, '0');
      const state = it.status !== 'todo' ? `<span class="vb-proc-state micro-tag is-${it.status}">[${STEP_STATUS_TEXT[it.status] || it.status}]</span> ` : '';
      return `<li class="vb-proc-item is-${it.status}"><span class="vb-proc-num num">${ord}.</span><div class="vb-proc-txt">${state}${renderInlineMarkdown(it.text)}</div></li>`;
    }).join('');
    return blockWrap(block.title, `<ol class="vb-proc-list">${rows}</ol>`, ctx);
  }

  // Morphology 2: Zine numbered paste-up cuts
  if (morph === 'zine') {
    const rows = block.items.map((it, idx) => {
      const mark = symbolMap[it.status] || String(idx + 1).padStart(2, '0');
      return `<li class="vb-cut-step is-${it.status}"><span class="vb-cut-step-num micro-tag">${mark}</span><span class="vb-cut-step-txt">${renderInlineMarkdown(it.text)}</span></li>`;
    }).join('');
    return blockWrap(block.title, `<ol class="vb-cuts">${rows}</ol>`, ctx);
  }

  // Morphology 3: Synth indexed module step rows
  if (morph === 'synth' || morph === 'obsidian') {
    const rows = block.items.map((it, idx) => {
      const code = `S${String(idx + 1).padStart(2, '0')}`;
      const statusLbl = STEP_STATUS_TEXT[it.status] || 'NEXT';
      return `<li class="vb-mod-step is-${it.status}"><span class="vb-mod-code micro-tag">${code}</span><span class="vb-mod-txt">${renderInlineMarkdown(it.text)}</span><span class="vb-mod-state micro-tag is-${it.status}">${statusLbl}</span></li>`;
    }).join('');
    return blockWrap(block.title, `<ol class="vb-mod-steps">${rows}</ol>`, ctx);
  }

  // Default / Swiss / Plate / Atelier
  const singleCls = block.items.length === 1 ? ' is-single' : '';
  const rows = block.items.map((it, idx) => {
    const mark = symbolMap[it.status] || String(idx + 1);
    return `<li class="vb-tl-item is-${it.status}"><span class="vb-tl-rail"><span class="vb-step-badge micro-tag">${mark}</span></span><div class="vb-tl-body">${renderInlineMarkdown(it.text)}</div></li>`;
  }).join('');
  return blockWrap(block.title, `<ol class="vb-timeline vb-steps no-time${singleCls}">${rows}</ol>`, ctx);
}

/* ---------- Family 8: DataTable (P8) — Booktabs Table OR Sheet-Safe Row-Record Ledger ---------- */

function renderCellContent(raw, colIdx, header, range, heatSet) {
  if (raw === undefined || raw === null || raw === 'null' || raw === 'None' || raw === '') {
    return { cls: 'is-null', html: '—' };
  }
  const isHeat = heatSet.has(header) || heatSet.has(`col${colIdx + 1}`);
  const numVal = parseStrictNum(String(raw).replace(/[%a-zA-Z+]+$/g, '').replace(/^\+/, ''));

  if (range && numVal !== null) {
    const span = range.max - range.min;
    const zeroPct = span > 0 ? ((0 - range.min) / span) * 100 : 0;
    let leftPct = 0;
    let wPct = 0;
    if (span > 0 && numVal !== 0) {
      if (numVal > 0) {
        leftPct = zeroPct;
        wPct = (numVal / span) * 100;
      } else {
        wPct = (Math.abs(numVal) / span) * 100;
        leftPct = zeroPct - wPct;
      }
    }
    const tone = numVal > 0 ? 'is-good' : numVal < 0 ? 'is-bad' : 'is-neutral';
    const zeroEl = range.min < 0 ? `<span class="vb-zero" style="left:${zeroPct.toFixed(2)}%"></span>` : '';
    return {
      cls: 'num vb-cell-bar',
      html: `${zeroEl}<span class="vb-cbar ${tone}" style="left:${leftPct.toFixed(2)}%;width:${wPct.toFixed(2)}%"></span><span class="vb-cval">${escapeHtml(raw)}</span>`,
    };
  }

  if (isHeat) {
    let lvl = 'neutral';
    if (numVal !== null) {
      lvl = numVal >= 85 ? 'good' : numVal >= 65 ? 'warn' : 'bad';
    } else if (/pass|ok|通过|优/i.test(raw)) lvl = 'good';
    else if (/warn|中|警告/i.test(raw)) lvl = 'warn';
    else if (/fail|bad|差|失败/i.test(raw)) lvl = 'bad';
    return { cls: `num vb-heat vb-heat-${lvl}`, html: escapeHtml(raw) };
  }

  return { cls: '', html: renderInlineMarkdown(raw) };
}

export function renderTable(block, ctx = {}) {
  const heatSet = new Set(block.heatCols || []);
  const barSet = new Set(block.barCols || []);

  const colRanges = block.headers.map((h, colIdx) => {
    if (!barSet.has(h) && !barSet.has(`col${colIdx + 1}`)) return null;
    const nums = block.rows
      .map((r) => parseStrictNum(String(r[colIdx] ?? '').replace(/[%a-zA-Z]+$/, '')))
      .filter((n) => n !== null);
    if (nums.length === 0) return { min: 0, max: 0 };
    return { min: Math.min(0, ...nums), max: Math.max(0, ...nums) };
  });

  // Sheet guard (LOCKED_SPEC §2): any >=3-col <table> in sheet poster must be <= 350px!
  // If placed in a wide sheet region (> 350px), render semantic row-record ledgers repeating column names!
  const slotW = ctx.slotWidthPx || (ctx.layout === 'sheet' ? 680 : 420);
  const useRowRecords = ctx.layout === 'sheet' && block.headers.length >= 3 && slotW > 350;

  if (useRowRecords) {
    const recordsHtml = block.rows.map((r) => {
      const headCell = renderCellContent(r[0], 0, block.headers[0], colRanges[0], heatSet);
      const pairs = block.headers.slice(1).map((h, i) => {
        const colIdx = i + 1;
        const cell = renderCellContent(r[colIdx], colIdx, h, colRanges[colIdx], heatSet);
        return `<div class="vb-rec-pair"><dt class="micro-tag">${renderInlineMarkdown(h)}</dt><dd class="${cell.cls}">${cell.html}</dd></div>`;
      }).join('');
      return `<article class="vb-record"><div class="vb-rec-head"><span class="micro-tag">${renderInlineMarkdown(block.headers[0])}</span><strong>${headCell.html}</strong></div><dl class="vb-rec-fields">${pairs}</dl></article>`;
    }).join('');
    return blockWrap(block.title, `<div class="vb-records">${recordsHtml}</div>`, ctx);
  }

  const ths = block.headers.map((h, idx) => {
    const isNumCol = colRanges[idx] !== null || heatSet.has(h) || heatSet.has(`col${idx + 1}`);
    return `<th${isNumCol ? ' class="num"' : ''}>${renderInlineMarkdown(h)}</th>`;
  }).join('');

  const trs = block.rows.map((r) => {
    const tds = block.headers.map((h, colIdx) => {
      const cell = renderCellContent(r[colIdx], colIdx, h, colRanges[colIdx], heatSet);
      return `<td${cell.cls ? ` class="${cell.cls}"` : ''}>${cell.html}</td>`;
    }).join('');
    return `<tr>${tds}</tr>`;
  }).join('');

  return blockWrap(block.title, `<div class="vb-dtable-scroll"><table class="vb-dtable"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`, ctx);
}
