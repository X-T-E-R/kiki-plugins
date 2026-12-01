/**
 * Renderer Families 9–11: Code Listing (C9), Terminal Transcript (C10),
 * File Tree (C11), and Region-Width-Aware Architecture Flow (C12).
 * - ZERO fake window traffic-light controls
 * - Uses actual `ctx.slotWidthPx` for LR vs TB
 * - Emits complete edge register on cycles, maxFan > 3, edges > 10, OR ambiguous unlabeled branching graphs
 */

import { escapeHtml, renderInlineMarkdown } from '../escape.mjs';
import { highlightCodeLineHtml, parseCodeLineMeta } from '../code_highlight.mjs';

function blockWrap(title, bodyHtml, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const head = title ? `<h3 class="vb-block-title is-m-${morph}">${renderInlineMarkdown(title)}</h3>` : '';
  return `<section class="vb-block is-m-${morph}">${head}${bodyHtml}</section>`;
}

/* ---------- Family 9: Code Listing (C9) & Terminal Transcript (C10) ---------- */

export function renderCode(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const rawLines = String(block.body || '').split('\n');
  let startLine = 1;
  const lm = /^(\d+)/.exec(block.linesAttr || '');
  if (lm) startLine = Number(lm[1]);

  const renderedLines = rawLines.map((raw, idx) => {
    const meta = parseCodeLineMeta(raw, block.lang);
    const hlHtml = highlightCodeLineHtml(meta.text, block.lang);
    const cls = meta.kind ? ` ${meta.kind}` : '';
    const prefix = meta.kind === 'diff-add' ? '+' : meta.kind === 'diff-del' ? '−' : '';
    const lnLabel = prefix ? `${prefix}${startLine + idx}` : String(startLine + idx);
    const pinHtml = meta.pin !== null ? `<span class="vb-code-pin micro-tag">${meta.pin}</span>` : '';
    return `<div class="vb-code-line${cls}"><span class="vb-code-ln micro-tag">${lnLabel}</span><span class="vb-code-txt">${hlHtml}${pinHtml}</span></div>`;
  }).join('');

  const barTitle = block.title || block.lang || 'code';
  const notesHtml = block.annotations && block.annotations.length > 0
    ? `<ol class="vb-code-notes">${block.annotations.map((a) => `<li>${renderInlineMarkdown(a.text)}</li>`).join('')}</ol>`
    : '';

  return `<section class="vb-block is-m-${morph}"><figure class="vb-code-win"><figcaption class="vb-code-bar"><span class="micro-tag vb-code-title">${escapeHtml(barTitle)}</span><span class="micro-tag">${escapeHtml(block.lang.toUpperCase())}</span></figcaption><pre class="vb-code-pre">${renderedLines}</pre>${notesHtml}</figure></section>`;
}

export function renderTerminal(block, ctx = {}) {
  const morph = ctx.morphology || 'swiss';
  const rawLines = String(block.body || '').split('\n');
  const cmds = [];
  const lineHtml = rawLines.map((raw) => {
    const trimmed = raw.trimStart();
    if (trimmed.startsWith('$ ')) {
      const cmdText = trimmed.slice(2);
      cmds.push(cmdText);
      return `<div class="vb-code-line"><span class="vb-code-txt vb-term-cmd"><span class="vb-term-prompt">$</span>${escapeHtml(cmdText)}</span></div>`;
    }
    const isErr = /\b(?:error|failed|exception|fatal|exit\s+[1-9])\b/i.test(raw);
    return `<div class="vb-code-line"><span class="vb-code-txt vb-term-out${isErr ? ' is-err' : ''}">${escapeHtml(raw || ' ')}</span></div>`;
  }).join('');

  const exitBadge = block.exitCode !== null
    ? `<span class="vb-term-exit micro-tag${block.exitCode === 0 ? '' : ' is-bad'}">EXIT ${block.exitCode}</span>`
    : '<span class="micro-tag">TRANSCRIPT</span>';

  const copyPayload = cmds.join('\n');
  const copyBar = copyPayload && ctx.includeInteractiveScript !== false
    ? `<div class="copy-well deep-dive-only"><span class="micro-tag">命令已与输出分离</span><button type="button" class="copy-btn" data-copy="${escapeHtml(copyPayload)}">复制命令</button></div>`
    : '';

  return `<section class="vb-block is-m-${morph}"><figure class="vb-term"><figcaption class="vb-code-bar"><span class="micro-tag vb-code-title">${escapeHtml(block.title || 'Command Transcript')}</span>${exitBadge}</figcaption><pre class="vb-code-pre">${lineHtml}</pre>${copyBar}</figure></section>`;
}

/* ---------- Family 10: File Tree (C11, Pure ASCII/Box-Drawing Parser, Zero FS Access) ---------- */

const FOLDER_SVG = '<svg class="vb-ft-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M1.5 3.5h4.5l1.5 1.5h7v8h-13z"/></svg>';
const FILE_SVG = '<svg class="vb-ft-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M3 1.5h6.5L13 5v9.5H3z"/><path d="M9.5 1.5V5H13"/></svg>';

function parseFileTreeLines(body) {
  const root = { depth: -1, children: [] };
  const stack = [root];

  for (const rawLine of String(body || '').split('\n')) {
    if (!rawLine.trim()) continue;
    const m = /^([\s│├└─|`+-]*)(.+)$/.exec(rawLine);
    if (!m) continue;
    const prefix = m[1];
    let rest = m[2].trim();
    if (!rest) continue;

    let note = '';
    const hashIdx = rest.indexOf(' # ');
    if (hashIdx !== -1) {
      note = rest.slice(hashIdx + 3).trim();
      rest = rest.slice(0, hashIdx).trim();
    } else {
      const m2 = /\s+#\s+(.+)$/.exec(rest);
      if (m2) {
        note = m2[1].trim();
        rest = rest.slice(0, m2.index).trim();
      }
    }

    const highlight = rest.startsWith('**') && rest.endsWith('**');
    const name = highlight ? rest.slice(2, -2).trim() : rest;
    const isDir = name.endsWith('/');
    const depth = prefix.length;

    while (stack.length > 1 && stack[stack.length - 1].depth >= depth) {
      stack.pop();
    }
    const node = { name, note, highlight, isDir, depth, children: [] };
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  return root.children;
}

function renderFileNodes(nodes) {
  if (!nodes || nodes.length === 0) return '';
  const items = nodes.map((n) => {
    const isDir = n.isDir || n.children.length > 0;
    const ico = isDir ? FOLDER_SVG : FILE_SVG;
    const nameCls = n.highlight ? 'vb-ft-name is-hl' : 'vb-ft-name';
    const noteHtml = n.note ? `<span class="vb-ft-note micro-tag">${escapeHtml(n.note)}</span>` : '';
    const subHtml = n.children.length > 0 ? renderFileNodes(n.children) : '';
    return `<li class="vb-ft-item"><div class="vb-ft-row${isDir ? ' is-dir' : ''}">${ico}<span class="${nameCls}">${escapeHtml(n.name)}</span>${noteHtml}</div>${subHtml}</li>`;
  }).join('');
  return `<ul class="vb-ft-list">${items}</ul>`;
}

export function renderFiles(block, ctx = {}) {
  const tree = parseFileTreeLines(block.body);
  return blockWrap(block.title, `<div class="vb-ft">${renderFileNodes(tree)}</div>`, ctx);
}

/* ---------- Family 11: Arch Flow (C12, Region-Width LR->TB + Ambiguous Branching Edge Register) ---------- */

function computeTopoLayers(nodes, edges) {
  const inDeg = new Map();
  const adj = new Map();
  for (const n of nodes) {
    inDeg.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of edges) {
    if (adj.has(e.from) && inDeg.has(e.to)) {
      adj.get(e.from).push(e.to);
      inDeg.set(e.to, inDeg.get(e.to) + 1);
    }
  }

  const queue = [];
  const rank = new Map();
  for (const [id, deg] of inDeg.entries()) {
    if (deg === 0) {
      queue.push(id);
      rank.set(id, 0);
    }
  }

  let visited = 0;
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    visited += 1;
    const ur = rank.get(u) || 0;
    for (const v of adj.get(u) || []) {
      rank.set(v, Math.max(rank.get(v) || 0, ur + 1));
      inDeg.set(v, inDeg.get(v) - 1);
      if (inDeg.get(v) === 0) queue.push(v);
    }
  }

  const hasCycle = visited < nodes.length;
  const layers = new Map();
  for (const n of nodes) {
    const r = rank.has(n.id) ? rank.get(n.id) : 0;
    if (!layers.has(r)) layers.set(r, []);
    layers.get(r).push(n);
  }
  const orderedLayers = [...layers.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list);
  const maxFan = Math.max(0, ...orderedLayers.map((l) => l.length));
  return { hasCycle, orderedLayers, maxFan };
}

export function renderFlow(block, ctx = {}) {
  const { hasCycle, orderedLayers, maxFan } = computeTopoLayers(block.nodes, block.edges);
  const nodeIndex = new Map(block.nodes.map((n, i) => [n.id, i + 1]));
  const nodeMap = new Map(block.nodes.map((n) => [n.id, n]));

  const slotWidthPx = ctx.slotWidthPx || (block.layout === 'sheet' ? 660 : 380);
  const estLrWidth = orderedLayers.length * 145 + Math.max(0, orderedLayers.length - 1) * 28;
  const useFallbackList = hasCycle || maxFan > 3 || block.edges.length > 10;

  if (useFallbackList) {
    const badgeNodes = block.nodes.map((n) => {
      const idx = nodeIndex.get(n.id);
      const toneCls = n.tone && n.tone !== 'neutral' ? ` is-${n.tone}` : '';
      const sub = n.sub ? `<span class="micro-tag">${escapeHtml(n.sub)}</span>` : '';
      return `<div class="vb-flow-node${toneCls}"><div class="vb-flow-node-title"><span class="vb-flow-badge micro-tag">${idx}</span>${renderInlineMarkdown(n.label)}</div>${sub}</div>`;
    }).join('');

    const edgeRows = block.edges.map((e) => {
      const fi = nodeIndex.get(e.from);
      const ti = nodeIndex.get(e.to);
      const fl = nodeMap.get(e.from)?.label || e.from;
      const tl = nodeMap.get(e.to)?.label || e.to;
      const arrow = e.dashed ? '⇢' : '→';
      const lbl = e.label ? ` <span class="micro-tag">[${renderInlineMarkdown(e.label)}]</span>` : '';
      return `<li class="vb-flow-edge-item"><span class="vb-flow-badge micro-tag">${fi}</span>${renderInlineMarkdown(fl)} ${arrow} <span class="vb-flow-badge micro-tag">${ti}</span>${renderInlineMarkdown(tl)}${lbl}</li>`;
    }).join('');

    const note = hasCycle ? '<div class="micro-tag">检测到反馈环路 · 切换为编号节点与完整边表防丢节点</div>' : '<div class="micro-tag">高扇出拓扑 · 编号节点与完整边表</div>';
    return blockWrap(block.title, `<div class="vb-flow is-tb">${note}<div class="vb-flow-stages is-grid">${badgeNodes}</div><ul class="vb-flow-edges">${edgeRows}</ul></div>`, ctx);
  }

  const effectiveDir = block.dir === 'LR' && estLrWidth <= slotWidthPx ? 'LR' : 'TB';
  const arrowGlyph = effectiveDir === 'LR' ? '→' : '↓';

  const stageHtml = orderedLayers.map((layer, idx) => {
    const cards = layer.map((n) => {
      const toneCls = n.tone && n.tone !== 'neutral' ? ` is-${n.tone}` : '';
      const sub = n.sub ? `<span class="micro-tag">${escapeHtml(n.sub)}</span>` : '';
      return `<div class="vb-flow-node${toneCls}"><div class="vb-flow-node-title">${renderInlineMarkdown(n.label)}</div>${sub}</div>`;
    }).join('');
    const sep = idx < orderedLayers.length - 1 ? `<div class="vb-flow-arrow micro-tag" aria-hidden="true">${arrowGlyph}</div>` : '';
    return `<div class="vb-flow-col">${cards}</div>${sep}`;
  }).join('');

  // List EVERY edge whenever a branching graph would otherwise be ambiguous between ranks!
  const hasBranching = maxFan > 1 || block.edges.length > Math.max(0, orderedLayers.length - 1);
  const edgesToShow = hasBranching ? block.edges : block.edges.filter((e) => e.label || e.dashed);

  const edgeLegend = edgesToShow.length > 0
    ? `<ul class="vb-flow-edges">${edgesToShow.map((e) => {
        const fl = nodeMap.get(e.from)?.label || e.from;
        const tl = nodeMap.get(e.to)?.label || e.to;
        const arrow = e.dashed ? '⇢ (可选)' : '→';
        const lbl = e.label ? `：${renderInlineMarkdown(e.label)}` : '';
        return `<li class="vb-flow-edge-item micro-tag">${renderInlineMarkdown(fl)} ${arrow} ${renderInlineMarkdown(tl)}${lbl}</li>`;
      }).join('')}</ul>`
    : '';

  return blockWrap(block.title, `<div class="vb-flow is-${effectiveDir.toLowerCase()}"><div class="vb-flow-stages">${stageHtml}</div>${edgeLegend}</div>`, ctx);
}
