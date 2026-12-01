#!/usr/bin/env python3
"""
Self-Contained Visual Brief Renderer & Deterministic Quality Gate (visual-brief v0.3.0)

Renders a single-file offline HTML brief into:
1. Self-contained IM Brief Poster PNG (<stem>.poster.png) captured from #poster-card:
   - compact (single-column self-contained card): 440-480px CSS width (+6px tol, recommended 460px @3x -> 1380px PNG; legacy 400px compatible)
   - sheet (two-column Bento one-pager): 720-780px CSS width (+6px tol, recommended 740px @2x -> 1480px PNG)
2. Mobile (390x844@2x) & Desktop (1280x840@2x) HTML verification screenshots (skipped when --poster-only is set).
3. Structured render.json receipt with hard pass/fail gates and non-blocking diagnostics:
   - Hard errors (exit 1): external HTTP(S) or non-self local file:// requests or dormant DOM resource refs (EXTERNAL_OR_LOCAL_FILE_BLOCKED),
     Feishu 12 MB HTML cap, missing #poster-card, broken poster/mobile/desktop <img> (BROKEN_POSTER_IMAGE / BROKEN_EMBEDDED_IMAGE),
     missing required screenshots (--require-screenshots across #poster-card or #deep-dive),
     #poster-card width/font-floor/clipping/truncation (POSTER_TEXT_TRUNCATED via Range line-box vs effective ancestor clip rects),
     missing --must-cover entities in genuinely visible poster text (PROMISED_ITEM_MISSING_ON_POSTER),
     nested <details>, or 390px/1280px horizontal overflow.
   - Non-blocking warnings: height/aspect ratio split hints with longestTextBlock,
     WIDE_TABLE_IN_SHEET_POSTER, TEASER_POSTER_BAIT, POSTER_TITLE_WIDOW_CHAR,
     HOLLOW_POSTER_TITLE, POSTER_JARGON_DENSITY, OPAQUE_OPTION_LABEL,
     RAW_MARKDOWN_EMPHASIS_LEAK (promoted to hard error exit 1 when --strict-gate is set),
     REDUNDANT_DEEP_DIVE_OPENING, TABLE_TOO_MANY_COLUMNS, END_LOADED_CAVEAT_BIN,
     CONSIDER_REAL_SCREENSHOTS.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional


LAYOUT_SPECS: Dict[str, Dict[str, Any]] = {
    "compact": {
        "valid_ranges": [(394.0, 406.0), (434.0, 486.0)],
        "range_label": "440-480px (or legacy 400px)",
        "default_width": 460,
        "viewport_width": 500,
        "viewport_height": 1600,
        "default_dpr": 3,
        "min_body_font": 14.5,
        "min_meta_font": 12.0,
        "min_svg_font": 11.5,
        "advisory_max_height": 1020.0,
        "advisory_max_ratio": 2.25,
        "split_hint_ratio": 2.30,
    },
    "sheet": {
        "valid_ranges": [(714.0, 786.0)],
        "range_label": "720-780px",
        "default_width": 740,
        "viewport_width": 800,
        "viewport_height": 2000,
        "default_dpr": 2,
        "min_body_font": 13.0,
        "min_meta_font": 11.0,
        "min_svg_font": 11.0,
        "advisory_max_height": 1400.0,
        "advisory_max_ratio": 1.75,
        "split_hint_ratio": 1.75,
    },
}


DECODE_ASSETS_JS = r"""
async () => {
  for (const img of Array.from(document.images)) {
    if (img.hasAttribute("data-lightbox-img") || img.closest("[hidden]")) continue;
    const cs = getComputedStyle(img);
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    if (img.loading === "lazy") img.loading = "eager";
    img.__vbDecodeFailed = false;
    try {
      await img.decode();
    } catch (_) {
      img.__vbDecodeFailed = true;
    }
  }
  if (document.fonts) {
    try { await document.fonts.ready; } catch (_) {}
  }
}
"""


PROBE_LAYOUT_JS = r"""
(selector) => {
  const card = document.querySelector(selector);
  if (!card) return { exists: false, attrLayout: "", widthCssPx: 0 };
  const attrLayout = (card.getAttribute("data-layout") || "").trim().toLowerCase();
  const rect = card.getBoundingClientRect();
  return {
    exists: true,
    attrLayout,
    widthCssPx: Math.round(rect.width * 10) / 10,
  };
}
"""


OFFLINE_DOM_AUDIT_JS = r"""
() => {
  const refs = [];
  const checkRaw = (raw, tag) => {
    const val = (raw || "").trim();
    if (!val || val.startsWith("#") || val.startsWith("data:") || val.startsWith("blob:") || val.startsWith("javascript:")) return;
    let resolved = val;
    try { resolved = new URL(val, document.baseURI).href; } catch (_) {}
    refs.push({ tag, raw: val.slice(0, 120), resolved });
  };
  const checkSrcset = (srcset, tag) => {
    const s = (srcset || "").trim();
    if (!s) return;
    const rx = /(data:[^,\s]+,[^\s,]+|[^\s,]+)(?:\s+[\d.]+[wx])?/gi;
    let m;
    while ((m = rx.exec(s)) !== null) {
      if (m[1]) checkRaw(m[1], tag);
    }
  };
  for (const el of Array.from(document.querySelectorAll("img, source, script, video, audio, iframe, embed"))) {
    if (el.hasAttribute("src")) checkRaw(el.getAttribute("src"), el.tagName.toLowerCase());
    if (el.hasAttribute("srcset")) checkSrcset(el.getAttribute("srcset"), el.tagName.toLowerCase());
    if (el.hasAttribute("poster")) checkRaw(el.getAttribute("poster"), el.tagName.toLowerCase());
  }
  for (const el of Array.from(document.querySelectorAll("object[data]"))) {
    checkRaw(el.getAttribute("data"), "object");
  }
  for (const el of Array.from(document.querySelectorAll("link[href]"))) {
    const rel = (el.getAttribute("rel") || "").toLowerCase();
    if (/(stylesheet|icon|preload|prefetch|modulepreload|manifest)/.test(rel)) {
      checkRaw(el.getAttribute("href"), "link");
    }
  }
  for (const el of Array.from(document.querySelectorAll("a[href]"))) {
    const rawHref = (el.getAttribute("href") || "").trim();
    if (!rawHref || rawHref.startsWith("#") || /^(https?:|mailto:|tel:|data:|blob:|javascript:)/i.test(rawHref)) continue;
    checkRaw(rawHref, "a");
  }
  // Scan CSS url(...) inside <style> tags (stripping CSS comments first) and inline style attributes
  const urlRx = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi;
  for (const st of Array.from(document.querySelectorAll("style"))) {
    const css = (st.textContent || "").replace(/\/\*[\s\S]*?\*\//g, "");
    let m;
    while ((m = urlRx.exec(css)) !== null) checkRaw(m[2], "style");
  }
  for (const el of Array.from(document.querySelectorAll("[style]"))) {
    const css = el.getAttribute("style") || "";
    let m;
    while ((m = urlRx.exec(css)) !== null) checkRaw(m[2], "inline-style");
  }
  return refs;
}
"""


POSTER_GATE_JS = r"""
(cfg) => {
  const { selector, layout, minBodyFont, minMetaFont, minSvgFont } = cfg;
  const card = document.querySelector(selector);
  if (!card) return { exists: false };
  const cRect = card.getBoundingClientRect();

  const isVisibleElement = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) <= 0.001) {
        return false;
      }
      if (cur === card) break;
      cur = cur.parentElement;
    }
    return true;
  };

  const getEffectiveClipBox = (el) => {
    let left = cRect.left;
    let right = cRect.right;
    let top = cRect.top;
    let bottom = cRect.bottom;
    let clipReasonX = null;
    let clipReasonY = null;

    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      const r = cur.getBoundingClientRect();
      if (cs.overflowX === "hidden" || cs.overflowX === "clip" || cs.overflowX === "scroll" || cs.overflowX === "auto") {
        if (r.left > left) left = r.left;
        if (r.right < right) right = r.right;
        if (!clipReasonX) clipReasonX = cur;
      }
      if (cs.overflowY === "hidden" || cs.overflowY === "clip" || cs.overflowY === "scroll" || cs.overflowY === "auto") {
        if (r.top > top) top = r.top;
        if (r.bottom < bottom) bottom = r.bottom;
        if (!clipReasonY) clipReasonY = cur;
      }
      if (cur === card) break;
      cur = cur.parentElement;
    }
    return {
      left,
      right,
      top,
      bottom,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top),
      clipReasonX,
      clipReasonY,
    };
  };

  const smallTextIssues = [];
  const clippedIssues = [];
  const truncatedIssues = [];
  const truncatedSeen = new Set();
  const visibleTextChunks = [];
  const rawMarkdownLeaks = [];
  const deepDiveMarkdownLeaks = [];

  const getDomPath = (root, node) => {
    const parts = [];
    let cur = node;
    while (cur && cur !== root) {
      const parent = cur.parentNode;
      if (!parent) break;
      const idx = Array.prototype.indexOf.call(parent.childNodes, cur);
      parts.push(`${cur.nodeType === 1 ? cur.tagName.toLowerCase() : "#t"}[${idx}]`);
      cur = parent;
    }
    return parts.reverse().join("/");
  };

  const buildLeakSnippet = (tn, rawText, localStar) => {
    const beforeLocal = rawText.slice(0, localStar).replace(/\s+/g, " ");
    const afterLocal = rawText.slice(localStar).replace(/\s+/g, " ");
    const prevSib = beforeLocal.trim().length < 12 ? (tn.previousSibling?.textContent || "").replace(/\s+/g, " ") : "";
    const nextSib = (tn.nextSibling?.textContent || "").replace(/\s+/g, " ");
    return `${prevSib.slice(-14)}${beforeLocal.slice(-20)}${afterLocal.slice(0, 32)}${nextSib.slice(0, 28)}`
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 64);
  };

  const pushTruncated = (el, textSnippet, detail) => {
    const key = `${el.tagName}:${textSnippet.slice(0, 24)}`;
    if (truncatedSeen.has(key)) return;
    truncatedSeen.add(key);
    truncatedIssues.push({
      tag: el.tagName.toLowerCase(),
      text: textSnippet.replace(/\s+/g, " ").slice(0, 48),
      ...detail,
    });
  };

  // 1. Explicit ellipsis / -webkit-line-clamp check on visible text-bearing elements
  for (const el of Array.from(card.querySelectorAll("*"))) {
    if (el.closest("svg")) continue;
    if (["SCRIPT", "STYLE", "IMG", "BR", "HR"].includes(el.tagName)) continue;
    if (!isVisibleElement(el)) continue;
    const cs = getComputedStyle(el);
    const hasClamp = Boolean(cs.webkitLineClamp && cs.webkitLineClamp !== "none");
    const hasEllipsis = cs.textOverflow === "ellipsis";
    if (!hasClamp && !hasEllipsis) continue;
    const txt = (el.innerText || "").trim();
    if (!txt) continue;
    const clipsX = cs.overflowX === "hidden" || cs.overflowX === "clip";
    const clipsY = cs.overflowY === "hidden" || cs.overflowY === "clip";
    if (hasClamp && clipsY && el.scrollHeight > el.clientHeight + 2) {
      pushTruncated(el, txt, {
        reason: "line-clamp",
        scrollWidth: Math.round(el.scrollWidth),
        clientWidth: Math.round(el.clientWidth),
        scrollHeight: Math.round(el.scrollHeight),
        clientHeight: Math.round(el.clientHeight),
      });
    } else if (hasEllipsis && clipsX && el.scrollWidth > el.clientWidth + 2) {
      // Verify actual text content (not a decorative non-text child) overflows el's horizontal box
      const eRect = el.getBoundingClientRect();
      const padR = parseFloat(cs.paddingRight) || 0;
      const padL = parseFloat(cs.paddingLeft) || 0;
      const innerRight = eRect.right - padR;
      const innerLeft = eRect.left + padL;
      let textOverflowsX = false;
      const eWalker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let etn;
      while ((etn = eWalker.nextNode())) {
        if (!(etn.nodeValue || "").trim()) continue;
        const tr = document.createRange();
        tr.selectNodeContents(etn);
        for (const r of Array.from(tr.getClientRects())) {
          if (r.right > innerRight + 1.5 || r.left < innerLeft - 1.5) {
            textOverflowsX = true;
            break;
          }
        }
        if (textOverflowsX) break;
      }
      // Single-line ellipsis with nowrap also truncates even when Chrome clamps text range to clientWidth
      if (!textOverflowsX && cs.whiteSpace === "nowrap") {
        const probe = document.createElement("span");
        probe.style.cssText = `position:fixed;visibility:hidden;white-space:nowrap;font:${cs.font};letter-spacing:${cs.letterSpacing};`;
        probe.textContent = txt;
        document.body.appendChild(probe);
        const textNaturalW = probe.getBoundingClientRect().width;
        document.body.removeChild(probe);
        if (textNaturalW > (innerRight - innerLeft) + 2) {
          textOverflowsX = true;
        }
      }
      if (textOverflowsX) {
        pushTruncated(el, txt, {
          reason: "ellipsis",
          scrollWidth: Math.round(el.scrollWidth),
          clientWidth: Math.round(el.clientWidth),
          scrollHeight: Math.round(el.scrollHeight),
          clientHeight: Math.round(el.clientHeight),
        });
      }
    }
  }

  // 2. Unified text-node Range audit: visibility, ancestor clipping (all 4 sides + zero-size), card bounds, font floor
  const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  let tn;
  while ((tn = walker.nextNode())) {
    const raw = tn.nodeValue || "";
    const trimmed = raw.replace(/\s+/g, " ").trim();
    if (!trimmed) continue;
    const el = tn.parentElement;
    if (!el || el.closest("svg") || ["SCRIPT", "STYLE", "NOSCRIPT"].includes(el.tagName)) continue;
    if (!isVisibleElement(el)) continue;

    // Detect leaked raw Markdown emphasis ('**') in non-code visible text nodes (skipping <code>/<pre>/.vb-math-expr)
    if (!el.closest("code, pre, .vb-math-expr") && raw.includes("**")) {
      const starRx = /\*{2,}/g;
      let sm;
      while ((sm = starRx.exec(raw)) !== null) {
        if (rawMarkdownLeaks.length >= 8) break;
        const snippet = buildLeakSnippet(tn, raw, sm.index);
        rawMarkdownLeaks.push({
          scope: "poster",
          tag: el.tagName.toLowerCase(),
          location: `poster:${getDomPath(card, tn)}@${sm.index}`,
          snippet,
        });
      }
    }

    const clip = getEffectiveClipBox(el);
    const range = document.createRange();
    range.selectNodeContents(tn);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0.2 && r.height > 0.2);

    let anyVisibleArea = false;
    let clippedByAncestor = false;
    let clippedByCard = false;
    let worstOverflow = { right: 0, bottom: 0, left: 0, top: 0 };

    if (clip.width <= 1 || clip.height <= 1) {
      clippedByAncestor = true;
    } else if (rects.length === 0) {
      clippedByAncestor = true;
    } else {
      for (const r of rects) {
        const interW = Math.min(r.right, clip.right) - Math.max(r.left, clip.left);
        const interH = Math.min(r.bottom, clip.bottom) - Math.max(r.top, clip.top);
        if (interW > 1 && interH > 1) {
          anyVisibleArea = true;
        }
        const ovR = r.right - clip.right;
        const ovL = clip.left - r.left;
        const ovB = r.bottom - clip.bottom;
        const ovT = clip.top - r.top;
        if (ovR > 2.5 || ovL > 2.5 || ovB > 2.5 || ovT > 2.5) {
          clippedByAncestor = true;
          worstOverflow = {
            right: Math.max(worstOverflow.right, Math.round(ovR * 10) / 10),
            left: Math.max(worstOverflow.left, Math.round(ovL * 10) / 10),
            bottom: Math.max(worstOverflow.bottom, Math.round(ovB * 10) / 10),
            top: Math.max(worstOverflow.top, Math.round(ovT * 10) / 10),
          };
        }
        if (r.right > cRect.right + 2.5 || r.left < cRect.left - 2.5 || r.bottom > cRect.bottom + 2.5 || r.top < cRect.top - 2.5) {
          clippedByCard = true;
        }
      }
    }

    if (clippedByAncestor) {
      pushTruncated(el, trimmed, {
        reason: clip.width <= 1 || clip.height <= 1 ? "zero-size-clip" : "range-clipped",
        clipWidth: Math.round(clip.width),
        clipHeight: Math.round(clip.height),
        overflow: worstOverflow,
      });
    }

    if (clippedByCard) {
      clippedIssues.push({
        text: trimmed.slice(0, 24),
        overflowRightPx: worstOverflow.right,
        overflowBottomPx: worstOverflow.bottom,
      });
    }

    // Font-size, CSS transform scale, and solid-color invisibility check (exclude unreadable <9px or same-color hidden text from must-cover)
    const PHYSICAL_READABLE_MIN_PX = 9.0;
    const parseRgba = (str) => {
      if (!str || str === "transparent") return [0, 0, 0, 0];
      const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/i);
      if (!m) return null;
      return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), m[4] !== undefined ? parseFloat(m[4]) : 1];
    };
    const relLum = (r, g, b) => {
      const f = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const isCamouflagedOnSolidBg = (node, fgRgba) => {
      if (!fgRgba) return false;
      if (fgRgba[3] < 0.08) return true;
      let cur = node;
      let bg = null;
      while (cur && cur.nodeType === 1) {
        const bcs = getComputedStyle(cur);
        if (bcs.backgroundImage && bcs.backgroundImage !== "none") return false;
        const parsed = parseRgba(bcs.backgroundColor);
        if (parsed && parsed[3] >= 0.85) {
          bg = parsed;
          break;
        }
        cur = cur.parentElement;
      }
      if (!bg) bg = [255, 255, 255, 1];
      const l1 = relLum(fgRgba[0], fgRgba[1], fgRgba[2]);
      const l2 = relLum(bg[0], bg[1], bg[2]);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      return ratio < 1.15;
    };
    const cs = getComputedStyle(el);
    const fs = parseFloat(cs.fontSize) || 16;
    const maxRectH = rects.reduce((mx, r) => Math.max(mx, r.height), 0);
    const effectiveRenderedPx = maxRectH > 0 ? Math.min(fs, maxRectH) : fs;
    const fgRgba = parseRgba(cs.color);
    const camouflaged = isCamouflagedOnSolidBg(el, fgRgba);
    const isMeta = Boolean(el.closest(".poster-meta, .poster-foot, .idx, time, figcaption, th, .micro-tag"));
    const minFs = isMeta ? minMetaFont : minBodyFont;
    if (effectiveRenderedPx + 0.05 < minFs) {
      smallTextIssues.push({
        text: trimmed.slice(0, 24),
        fontSizePx: Math.round(effectiveRenderedPx * 10) / 10,
        requiredMinPx: minFs,
      });
    }

    // Only text with genuinely visible unclipped area, non-camouflaged ink, AND physically legible rendered size (>= 9px) counts toward visible lines & must-cover!
    if (anyVisibleArea && !clippedByAncestor && !camouflaged && effectiveRenderedPx + 0.05 >= PHYSICAL_READABLE_MIN_PX) {
      visibleTextChunks.push({ text: trimmed, top: rects[0].top, el });
    }
  }

  // Group genuinely visible text chunks into ordered reading lines
  const posterVisibleLines = [];
  let curLine = "";
  let prevTop = null;
  let prevBlock = null;
  const getBlockAncestor = (el) => {
    let cur = el;
    while (cur && cur !== card) {
      const d = getComputedStyle(cur).display;
      if (d === "block" || d === "flex" || d === "grid" || d === "list-item" || d === "table-cell" || d === "table-row") {
        return cur;
      }
      cur = cur.parentElement;
    }
    return card;
  };
  for (const ch of visibleTextChunks) {
    const blk = getBlockAncestor(ch.el);
    if (prevBlock && (blk !== prevBlock || (prevTop !== null && Math.abs(ch.top - prevTop) > 10))) {
      if (curLine.trim()) posterVisibleLines.push(curLine.trim());
      curLine = ch.text;
    } else {
      curLine = curLine ? `${curLine} ${ch.text}` : ch.text;
    }
    prevTop = ch.top;
    prevBlock = blk;
  }
  if (curLine.trim()) posterVisibleLines.push(curLine.trim());

  // 3. SVG text visibility & legibility inside poster (strictly filtered by visibility & effective ancestor clip box!)
  const svgTexts = Array.from(card.querySelectorAll("svg text"));
  for (const st of svgTexts) {
    const txt = (st.textContent || "").trim();
    if (!txt) continue;
    if (!isVisibleElement(st)) continue;
    const clip = getEffectiveClipBox(st);
    const r = st.getBoundingClientRect();
    if (clip.width <= 1 || clip.height <= 1) continue;
    const interW = Math.min(r.right, clip.right) - Math.max(r.left, clip.left);
    const interH = Math.min(r.bottom, clip.bottom) - Math.max(r.top, clip.top);
    if (interW <= 1 || interH <= 1) continue;

    const attrFs = parseFloat(st.getAttribute("font-size") || "0") || parseFloat(getComputedStyle(st).fontSize) || 14;
    const svgEl = st.closest("svg");
    let scale = 1;
    if (svgEl && svgEl.viewBox && svgEl.viewBox.baseVal && svgEl.viewBox.baseVal.width > 0) {
      scale = svgEl.getBoundingClientRect().width / svgEl.viewBox.baseVal.width;
    }
    const renderedFs = Math.round(Math.min(attrFs * scale, r.height > 0 ? r.height : attrFs * scale) * 10) / 10;
    if (renderedFs + 0.05 < minSvgFont) {
      smallTextIssues.push({
        text: `[SVG] ${txt.slice(0, 20)}`,
        fontSizePx: renderedFs,
        requiredMinPx: minSvgFont,
      });
    }
    if (renderedFs + 0.05 >= 9.0) {
      posterVisibleLines.push(`[SVG] ${txt}`);
      if (!st.closest("code, pre, .vb-math-expr") && txt.includes("**") && rawMarkdownLeaks.length < 8) {
        const starRx = /\*{2,}/g;
        let sm;
        while ((sm = starRx.exec(txt)) !== null) {
          if (rawMarkdownLeaks.length >= 8) break;
          rawMarkdownLeaks.push({
            scope: "poster",
            tag: "svg:text",
            location: `poster:${getDomPath(card, st)}@${sm.index}`,
            snippet: txt.slice(Math.max(0, sm.index - 16), sm.index + 48),
          });
        }
      }
    }
  }

  // 3b. Scan #deep-dive non-code DOM text nodes directly on poster_page (zero extra page opens; catches leaks even in --poster-only mode)
  const deepRootOnPoster = document.querySelector("#deep-dive");
  if (deepRootOnPoster) {
    const dWalker = document.createTreeWalker(deepRootOnPoster, NodeFilter.SHOW_TEXT);
    let dtn;
    while ((dtn = dWalker.nextNode())) {
      if (deepDiveMarkdownLeaks.length >= 8) break;
      const raw = dtn.nodeValue || "";
      if (!raw.includes("**")) continue;
      const del = dtn.parentElement;
      if (!del || del.closest("[hidden], code, pre, .vb-math-expr, script, style, noscript")) continue;
      const isSvgText = Boolean(del.closest("svg")) && Boolean(del.closest("text"));
      if (del.closest("svg") && !isSvgText) continue;
      const starRx = /\*{2,}/g;
      let sm;
      while ((sm = starRx.exec(raw)) !== null) {
        if (deepDiveMarkdownLeaks.length >= 8) break;
        deepDiveMarkdownLeaks.push({
          scope: "deep-dive",
          tag: isSvgText ? "svg:text" : del.tagName.toLowerCase(),
          location: `deep-dive:${getDomPath(deepRootOnPoster, dtn)}@${sm.index}`,
          snippet: buildLeakSnippet(dtn, raw, sm.index),
        });
      }
    }
  }

  const visibleFullText = posterVisibleLines.join("\n");
  const cjkMatches = visibleFullText.match(/[\u4e00-\u9fff]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;

  // 4. Poster embedded image verification (currentSrc + decode outcome)
  const brokenPosterImages = [];
  let posterImageCount = 0;
  for (const img of Array.from(card.querySelectorAll("img"))) {
    if (img.hasAttribute("data-lightbox-img") || img.closest("[hidden]")) continue;
    if (!isVisibleElement(img)) continue;
    const effectiveSrc = img.currentSrc || img.getAttribute("src") || "";
    if (!effectiveSrc || !img.complete || img.naturalWidth === 0 || Boolean(img.__vbDecodeFailed)) {
      brokenPosterImages.push((img.getAttribute("alt") || effectiveSrc || "unnamed-img").slice(0, 48));
    } else {
      posterImageCount += 1;
    }
  }

  // 5. Wide multi-column table check in sheet mode (phone 2x pinch-zoom horizontal drag risk)
  // On 390px phone zoomed 2x, visible width is ~sheetWidth/2 (~370px). Any >=3-col table wider than sheetWidth/2 triggers warning.
  const wideTables = [];
  if (layout === "sheet") {
    const panLimit = Math.floor(cRect.width / 2);
    for (const tbl of Array.from(card.querySelectorAll("table"))) {
      if (!isVisibleElement(tbl)) continue;
      const tRect = tbl.getBoundingClientRect();
      let maxCols = 0;
      for (const tr of Array.from(tbl.querySelectorAll("tr"))) {
        let cols = 0;
        for (const cell of Array.from(tr.children)) {
          cols += parseInt(cell.getAttribute("colspan") || "1", 10) || 1;
        }
        if (cols > maxCols) maxCols = cols;
      }
      if (tRect.width > panLimit && maxCols >= 3) {
        wideTables.push({
          widthPx: Math.round(tRect.width),
          limitPx: panLimit,
          columns: maxCols,
          firstHeader: (tbl.querySelector("th, td")?.innerText || "").trim().slice(0, 24),
        });
      }
    }
  }

  // 6. Longest continuous text block (for cold-read diagnostics when poster is tall)
  let longestTextBlock = null;
  for (const el of Array.from(card.querySelectorAll("p, li, td, figcaption, .card-body, .bento-item"))) {
    if (!isVisibleElement(el)) continue;
    const hasSubBlock = Array.from(el.children).some((ch) =>
      ["P", "UL", "OL", "TABLE", "DIV", "SECTION", "ARTICLE"].includes(ch.tagName)
    );
    if (hasSubBlock) continue;
    const txt = (el.innerText || "").replace(/\s+/g, " ").trim();
    if (!txt) continue;
    const chars = txt.length;
    if (!longestTextBlock || chars > longestTextBlock.charCount) {
      longestTextBlock = {
        tag: el.tagName.toLowerCase(),
        charCount: chars,
        snippet: txt.slice(0, 64),
      };
    }
  }

  // 7. Title widow single CJK character detection (supports .poster-title OR semantic <h1>)
  let titleWidow = null;
  const titleEl = card.querySelector(".poster-title, h1");
  const titleText = (titleEl?.innerText || "").replace(/\s+/g, " ").trim();
  if (titleEl && titleText && isVisibleElement(titleEl)) {
    const lineBuckets = [];
    const tWalker = document.createTreeWalker(titleEl, NodeFilter.SHOW_TEXT);
    let ttn;
    while ((ttn = tWalker.nextNode())) {
      const val = ttn.nodeValue || "";
      for (let i = 0; i < val.length; i++) {
        const ch = val[i];
        if (!ch.trim()) continue;
        const r = document.createRange();
        r.setStart(ttn, i);
        r.setEnd(ttn, i + 1);
        const rects = r.getClientRects();
        if (!rects || rects.length === 0) continue;
        const top = rects[0].top;
        let bucket = lineBuckets.find((b) => Math.abs(b.top - top) <= 6);
        if (!bucket) {
          bucket = { top, text: "" };
          lineBuckets.push(bucket);
        }
        bucket.text += ch;
      }
    }
    lineBuckets.sort((a, b) => a.top - b.top);
    if (lineBuckets.length >= 2) {
      const lastRaw = lineBuckets[lineBuckets.length - 1].text;
      const lastCore = lastRaw.replace(/[。！？：；、，.!?:;）」】》"'”’）\]\s]+$/g, "");
      if (/^[\u4e00-\u9fff]$/.test(lastCore)) {
        titleWidow = {
          title: titleText,
          lineCount: lineBuckets.length,
          lastLine: lastRaw,
          orphanChar: lastCore,
        };
      }
    }
  }

  // 8. Poster-level cognitive warnings
  const posterWarnings = [];
  if (/^(关于|针对|对于).*(报告|汇总|分析|调研|方案|概述|说明)$/.test(titleText)) {
    posterWarnings.push({
      code: "HOLLOW_POSTER_TITLE",
      message: `Poster title '${titleText}' uses a low-scent topic wrapper; front-load the concrete object + verdict in the first 6 chars.`,
    });
  }

  if (titleWidow) {
    posterWarnings.push({
      code: "POSTER_TITLE_WIDOW_CHAR",
      message: `Poster heading wraps onto ${titleWidow.lineCount} lines with a single orphaned CJK character '${titleWidow.orphanChar}' on the last line ('${titleWidow.title}'). Tighten wording or font-size slightly.`,
    });
  }

  for (const leak of rawMarkdownLeaks.slice(0, 8)) {
    posterWarnings.push({
      code: "RAW_MARKDOWN_EMPHASIS_LEAK",
      scope: "poster",
      tag: leak.tag,
      location: leak.location,
      snippet: leak.snippet,
      message: `Raw unparsed Markdown emphasis ('**') leaked into visible #poster-card <${leak.tag}> text: '${leak.snippet}'. Fix unclosed '**' or wrap literal '**' in inline \`code\`.`,
    });
  }

  const teaserPatterns = [
    /点(?:开|击)?(?:随附|下方|附件)?\s*HTML/i,
    /打开(?:随附|附件|下方)?\s*HTML/i,
    /(?:详表|全表|实图|大图|清单|详情|细节|对比表|分账表|名单)\s*(?:见|请见|详见)\s*(?:随附|附件)?\s*HTML/i,
    /(?:名单|内容|细节|表格|图片|结果|全文).{0,8}(?:打开|点开|点击|查看|见).{0,6}HTML/i,
    /点\s*HTML\s*看/i,
    /下翻看(?:全表|详表|实图|完整)/,
    /下附\s*\d*\s*(?:张|组|幅)?\s*图实证/,
    /查差异表与一键复制/,
    /详见(?:随附|附件)\s*HTML/i,
  ];
  for (const rx of teaserPatterns) {
    const m = visibleFullText.match(rx);
    if (m) {
      posterWarnings.push({
        code: "TEASER_POSTER_BAIT",
        message: `Poster contains teaser-deferral phrasing '${m[0]}'. A visual-brief PNG must answer core questions self-sufficiently instead of baiting readers into opening HTML.`,
      });
      break;
    }
  }

  const jargonDict = ["硬锁", "弱版", "真空", "闭环", "兜底", "解耦", "分流", "回执", "打空", "归因", "链路", "口径", "基线", "减步", "改码"];
  const hitJargon = jargonDict.filter((w) => visibleFullText.includes(w));
  if (hitJargon.length >= 4) {
    posterWarnings.push({
      code: "POSTER_JARGON_DENSITY",
      message: `#poster-card piles up ${hitJargon.length} internal shorthand/jargon terms (${hitJargon.join("、")}). Rewrite in plain user-facing verbs so a cold reader understands without prior chat context.`,
    });
  }

  const optionNodes = Array.from(card.querySelectorAll("li, .option-card, .choice-item, .route-item")).filter((el) =>
    isVisibleElement(el) && /(方案\s*[A-D]|选项\s*[A-D]|Option\s*[A-D]|\b[A-D]\+)/i.test(el.innerText || "")
  );
  for (const opt of optionNodes) {
    const optText = (opt.innerText || "").replace(/\s+/g, " ").trim();
    const optCjk = (optText.match(/[\u4e00-\u9fff]/g) || []).length;
    const optJargon = jargonDict.filter((w) => optText.includes(w));
    if (optCjk < 16 || optJargon.length >= 2) {
      posterWarnings.push({
        code: "OPAQUE_OPTION_LABEL",
        message: `Decision option '${optText.slice(0, 36)}' may be too cryptic for a cold reader (cjk=${optCjk}, jargon=${optJargon.join("、") || "none"}). Spell out what changes in plain language.`,
      });
    }
  }

  // 9. Non-blocking hierarchy advisories (explicit [data-primary-kpi] / .vb-kpi-val only; never affects warnings or exit code)
  const posterAdvisories = [];
  const primaryKpiNodes = Array.from(card.querySelectorAll("[data-primary-kpi], .vb-kpi-val")).filter((el) =>
    isVisibleElement(el) && Boolean((el.innerText || "").trim())
  );
  if (primaryKpiNodes.length > 0) {
    const bodySamples = [];
    for (const el of Array.from(card.querySelectorAll("p, li, td, .poster-verdict, .vb-bar-name, .vb-db-label, .vb-cm-cell, .vb-tl-body"))) {
      if (!isVisibleElement(el) || !(el.innerText || "").trim()) continue;
      if (el.closest(".poster-meta, .poster-foot, .micro-tag")) continue;
      const bfs = parseFloat(getComputedStyle(el).fontSize) || 0;
      if (bfs > 0) bodySamples.push(bfs);
    }
    bodySamples.sort((a, b) => a - b);
    const refBodyFs = bodySamples.length > 0 ? bodySamples[Math.floor(bodySamples.length / 2)] : minBodyFont;
    for (const kpiEl of primaryKpiNodes) {
      const kfs = parseFloat(getComputedStyle(kpiEl).fontSize) || 0;
      const ratio = refBodyFs > 0 ? kfs / refBodyFs : 0;
      if (ratio < 1.45) {
        const snippet = (kpiEl.innerText || "").replace(/\s+/g, " ").trim().slice(0, 24);
        posterAdvisories.push({
          code: "FLAT_KPI_HIERARCHY",
          message: `Primary KPI '${snippet}' renders at ${Math.round(kfs * 10) / 10}px vs body ${Math.round(refBodyFs * 10) / 10}px (ratio ${Math.round(ratio * 100) / 100}x < 1.45x); lift primary KPI to 24-26px for 3-second scannability.`,
        });
        break;
      }
    }
  }

  const aspectRatio = cRect.width > 0 ? Math.round((cRect.height / cRect.width) * 100) / 100 : 0;

  return {
    exists: true,
    layout,
    widthCssPx: Math.round(cRect.width * 10) / 10,
    heightCssPx: Math.round(cRect.height * 10) / 10,
    aspectRatio,
    cjkCharCount: cjkCount,
    posterImageCount,
    brokenPosterImages: brokenPosterImages.slice(0, 6),
    posterVisibleLines,
    smallTextIssues: smallTextIssues.slice(0, 6),
    clippedIssues: clippedIssues.slice(0, 6),
    truncatedIssues: truncatedIssues.slice(0, 6),
    wideTables: wideTables.slice(0, 4),
    longestTextBlock,
    titleWidow,
    rawMarkdownLeaks: rawMarkdownLeaks.slice(0, 8),
    deepDiveMarkdownLeaks: deepDiveMarkdownLeaks.slice(0, 8),
    hasDeepDive: Boolean(document.querySelector("#deep-dive")),
    posterWarnings,
    posterAdvisories,
  };
}
"""


OVERFLOW_CHECK_JS = r"""
() => {
  const vw = window.innerWidth;
  const sw = Math.max(
    document.documentElement.scrollWidth,
    document.body ? document.body.scrollWidth : 0
  );
  const nestedDetailsCount = document.querySelectorAll("details details").length;
  const hasDeepDive = Boolean(document.querySelector("#deep-dive"));

  const isVisibleElement = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) <= 0.001) {
        return false;
      }
      cur = cur.parentElement;
    }
    return true;
  };

  const cognitiveWarnings = [];
  const title = (document.querySelector(".poster-title, #poster-card h1")?.innerText || "").trim();

  if (hasDeepDive) {
    const verdict = (document.querySelector(".poster-verdict")?.innerText || "").replace(/\s+/g, "");
    const firstDeepP = (document.querySelector("#deep-dive p")?.innerText || "").replace(/\s+/g, "");
    if (verdict.length >= 16 && firstDeepP.includes(verdict.slice(0, 16))) {
      cognitiveWarnings.push({
        code: "REDUNDANT_DEEP_DIVE_OPENING",
        message: "#deep-dive opening repeats .poster-verdict verbatim (Sweller redundancy effect). Open #deep-dive directly with extended matrices, zoomable galleries, or copy wells.",
      });
    }

    for (const tbl of document.querySelectorAll("#deep-dive table")) {
      const firstRow = tbl.querySelector("tr");
      const cols = firstRow ? firstRow.children.length : 0;
      if (cols > 5) {
        cognitiveWarnings.push({
          code: "TABLE_TOO_MANY_COLUMNS",
          message: `Deep-dive comparison table has ${cols} columns (> 5 compensatory decision limit). Cut non-differentiating columns.`,
        });
      }
    }

    const headings = Array.from(document.querySelectorAll("#deep-dive h2, #deep-dive h3, #deep-dive summary")).map((el) => el.innerText.trim());
    const lastHeading = headings[headings.length - 1] || "";
    if (/^(注意事项|补充说明|边界情况|限制条件|免责声明|Caveats?|Limitations?)$/i.test(lastHeading)) {
      cognitiveWarnings.push({
        code: "END_LOADED_CAVEAT_BIN",
        message: `Trailing section '${lastHeading}' dumps caveats at the end. Place actionable constraints right beside the step/option they govern.`,
      });
    }

    const deepRoot = document.querySelector("#deep-dive");
    if (deepRoot) {
      const getDeepDomPath = (node) => {
        const parts = [];
        let cur = node;
        while (cur && cur !== deepRoot) {
          const parent = cur.parentNode;
          if (!parent) break;
          const idx = Array.prototype.indexOf.call(parent.childNodes, cur);
          parts.push(`${cur.nodeType === 1 ? cur.tagName.toLowerCase() : "#t"}[${idx}]`);
          cur = parent;
        }
        return parts.reverse().join("/");
      };
      let deepLeakCount = 0;
      const dWalker = document.createTreeWalker(deepRoot, NodeFilter.SHOW_TEXT);
      let dtn;
      while ((dtn = dWalker.nextNode())) {
        if (deepLeakCount >= 8) break;
        const raw = dtn.nodeValue || "";
        if (!raw.includes("**")) continue;
        const el = dtn.parentElement;
        if (!el || el.closest("code, pre, .vb-math-expr") || ["SCRIPT", "STYLE", "NOSCRIPT"].includes(el.tagName)) continue;
        const isSvgText = Boolean(el.closest("svg")) && Boolean(el.closest("text"));
        if (el.closest("svg") && !isSvgText) continue;
        if (!isVisibleElement(el)) continue;
        const starRx = /\*{2,}/g;
        let sm;
        while ((sm = starRx.exec(raw)) !== null) {
          if (deepLeakCount >= 8) break;
          const beforeLocal = raw.slice(0, sm.index).replace(/\s+/g, " ");
          const afterLocal = raw.slice(sm.index).replace(/\s+/g, " ");
          const prevSib = beforeLocal.trim().length < 12 ? (dtn.previousSibling?.textContent || "").replace(/\s+/g, " ") : "";
          const nextSib = (dtn.nextSibling?.textContent || "").replace(/\s+/g, " ");
          const snippet = `${prevSib.slice(-14)}${beforeLocal.slice(-20)}${afterLocal.slice(0, 32)}${nextSib.slice(0, 28)}`.replace(/\s+/g, " ").trim().slice(0, 64);
          const tagLabel = isSvgText ? "svg:text" : el.tagName.toLowerCase();
          cognitiveWarnings.push({
            code: "RAW_MARKDOWN_EMPHASIS_LEAK",
            scope: "deep-dive",
            tag: tagLabel,
            location: `deep-dive:${getDeepDomPath(dtn)}@${sm.index}`,
            snippet,
            message: `Raw unparsed Markdown emphasis ('**') leaked into visible #deep-dive <${tagLabel}> text: '${snippet}'. Fix unclosed '**' or wrap literal '**' in inline \`code\`.`,
          });
          deepLeakCount += 1;
        }
      }
    }
  }

  const allImgs = Array.from(document.querySelectorAll("img"));
  const brokenImages = [];
  for (const img of allImgs) {
    if (img.hasAttribute("data-lightbox-img") || img.closest("[hidden]")) continue;
    if (!isVisibleElement(img)) continue;
    const effectiveSrc = img.currentSrc || img.getAttribute("src") || "";
    if (!effectiveSrc || !img.complete || img.naturalWidth === 0 || Boolean(img.__vbDecodeFailed)) {
      brokenImages.push((img.getAttribute("alt") || effectiveSrc || "unnamed-img").slice(0, 48));
    }
  }

  const deepDiveImgs = Array.from(document.querySelectorAll("#deep-dive img")).filter((img) => {
    if (img.hasAttribute("data-lightbox-img") || img.closest("[hidden]")) return false;
    if (!isVisibleElement(img)) return false;
    const effectiveSrc = img.currentSrc || img.getAttribute("src") || "";
    return Boolean(effectiveSrc) && img.complete && img.naturalWidth > 0 && !img.__vbDecodeFailed;
  });

  const allHeadings = Array.from(document.querySelectorAll("h1, h2, h3")).map((el) => el.innerText.trim());

  return {
    viewportWidth: vw,
    scrollWidth: sw,
    horizontalOverflowPx: Math.round((sw - vw) * 100) / 100,
    hasDeepDive,
    nestedDetailsCount,
    deepDiveImageCount: deepDiveImgs.length,
    brokenImages: brokenImages.slice(0, 6),
    visualTopicCorpus: [title, ...allHeadings].join(" "),
    cognitiveWarnings,
  };
}
"""


def is_allowed_request(req_url: str, html_file: pathlib.Path) -> bool:
    if req_url.startswith("data:") or req_url.startswith("blob:"):
        return True
    if req_url.startswith("file://"):
        parsed = urllib.parse.urlsplit(req_url)
        if parsed.netloc and parsed.netloc.lower() != "localhost":
            return False
        local_path = urllib.request.url2pathname(parsed.path)
        try:
            resolved = pathlib.Path(local_path).resolve()
            if resolved.exists() and html_file.exists():
                return os.path.samefile(resolved, html_file)
        except Exception:
            return False
        return os.path.normcase(str(resolved)) == os.path.normcase(str(html_file))
    return False


def width_matches_layout(w_css: float, spec: Dict[str, Any]) -> bool:
    return any(lo <= w_css <= hi for lo, hi in spec["valid_ranges"])


def parse_must_cover(raw_values: List[str]) -> List[str]:
    terms: List[str] = []
    for raw in raw_values:
        for part in re.split(r"[,，]", raw):
            token = part.strip()
            if token and token not in terms:
                terms.append(token)
    return terms


def check_must_cover(poster_lines: List[str], terms: List[str]) -> List[str]:
    if not terms:
        return []
    full_text = "\n".join(poster_lines)
    haystack_lower = full_text.lower()
    haystack_compact = re.sub(r"\s+", "", full_text).lower()
    missing: List[str] = []
    for term in terms:
        t_low = term.lower()
        t_compact = re.sub(r"\s+", "", term).lower()
        if t_low not in haystack_lower and t_compact not in haystack_compact:
            missing.append(term)
    return missing


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Render self-contained #poster-card PNG (compact/sheet) + optional HTML verification previews and enforce visual-brief v0.5 gates."
    )
    parser.add_argument("html_path", help="Path to standalone offline .html brief or BriefMark .brief.mdx/.brief.md/.md source")
    parser.add_argument("--theme", default="", help="Optional theme override when compiling BriefMark .brief.mdx/.md input")
    parser.add_argument("--out-html", default="", help="Optional HTML output path when compiling BriefMark .brief.mdx/.md input")
    parser.add_argument("--poster-out", default="", help="Output PNG path for #poster-card (default: <html_stem>.poster.png)")
    parser.add_argument("--preview-dir", default="", help="Directory for verification screenshots + render.json")
    parser.add_argument("--selector", default="#poster-card", help="CSS selector for poster element (default: #poster-card)")
    parser.add_argument(
        "--layout",
        choices=("auto", "compact", "sheet"),
        default="auto",
        help="Poster layout contract: auto (read #poster-card[data-layout] or width), compact (440-480px or legacy 400px @3x), or sheet (720-780px @2x)",
    )
    parser.add_argument(
        "--dpr",
        type=int,
        default=None,
        help="Device scale factor for poster PNG (default: 3 for compact, 2 for sheet)",
    )
    parser.add_argument(
        "--max-height",
        type=float,
        default=None,
        help="Optional advisory max logical CSS height of #poster-card (default: 1020 for compact, 1400 for sheet)",
    )
    parser.add_argument(
        "--max-cjk",
        type=int,
        default=None,
        help="Optional legacy CJK char advisory cap (disabled by default in v0.5)",
    )
    parser.add_argument(
        "--require-screenshots",
        action="store_true",
        help="Require at least 1 valid embedded <img> in #poster-card (or #deep-dive when not --poster-only)",
    )
    parser.add_argument(
        "--poster-only",
        action="store_true",
        help="Export and gate #poster-card only (skip 390px/1280px HTML deep-read captures)",
    )
    parser.add_argument(
        "--must-cover",
        action="append",
        default=[],
        help="Comma-separated required entities/terms that MUST appear in genuinely visible #poster-card text (hard gate)",
    )
    parser.add_argument(
        "--strict-gate",
        action="store_true",
        help="Opt-in strict gate: promote RAW_MARKDOWN_EMPHASIS_LEAK warnings to hard errors (exit 1)",
    )
    args = parser.parse_args()

    t0 = time.perf_counter()
    input_file = pathlib.Path(args.html_path).resolve()
    if not input_file.exists():
        print(json.dumps({"ok": False, "error": f"Input file not found: {input_file}"}, ensure_ascii=False))
        return 2

    compiled_from_mdx: Optional[Dict[str, Any]] = None
    must_cover_terms = parse_must_cover(args.must_cover)
    if re.search(r"\.(?:brief\.mdx|brief\.md|bmx\.md|mdx|md)$", input_file.name, re.IGNORECASE):
        cli_candidates = [
            pathlib.Path(__file__).resolve().parent / "brief_compiler" / "brief_cli.mjs",
            pathlib.Path(__file__).resolve().parent.parent / "brief_compiler" / "brief_cli.mjs",
            pathlib.Path(__file__).resolve().parent.parent / "lib" / "brief_compiler" / "brief_cli.mjs",
        ]
        cli_path = next((p for p in cli_candidates if p.exists()), None)
        if cli_path is None:
            print(json.dumps({"ok": False, "error": "brief_cli.mjs not found beside render_brief.py"}, ensure_ascii=False))
            return 2
        stem_base = re.sub(r"\.(?:brief\.mdx|brief\.md|bmx\.md|mdx|md)$", "", str(input_file), flags=re.IGNORECASE)
        target_html = pathlib.Path(args.out_html).resolve() if args.out_html else pathlib.Path(f"{stem_base}.html")
        cmd = ["node", str(cli_path), str(input_file), "--out", str(target_html), "--json-receipt"]
        if args.theme:
            cmd.extend(["--theme", args.theme])
        if args.layout != "auto":
            cmd.extend(["--layout", args.layout])
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
        if proc.returncode != 0:
            print(json.dumps({"ok": False, "error": f"BriefMark compile failed: {proc.stderr.strip() or proc.stdout.strip()}"}, ensure_ascii=False))
            return 1
        compiled_from_mdx = json.loads(proc.stdout)
        for mc in compiled_from_mdx.get("mustCover") or []:
            if mc and mc not in must_cover_terms:
                must_cover_terms.append(mc)
        html_file = target_html
    else:
        html_file = input_file

    html_bytes = html_file.stat().st_size
    poster_out = pathlib.Path(args.poster_out).resolve() if args.poster_out else html_file.with_suffix(".poster.png")
    poster_out.parent.mkdir(parents=True, exist_ok=True)

    preview_dir = pathlib.Path(args.preview_dir).resolve() if args.preview_dir else poster_out.parent / f".{html_file.stem}-verify"
    preview_dir.mkdir(parents=True, exist_ok=True)
    blocked_requests: List[str] = []
    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []
    advisories: List[Dict[str, Any]] = []

    if html_bytes > 12 * 1024 * 1024:
        errors.append({
            "code": "HTML_EXCEEDS_FEISHU_12MB",
            "message": f"HTML size {html_bytes} bytes exceeds Feishu 12 MB native preview limit.",
        })

    from playwright.sync_api import sync_playwright

    file_uri = html_file.as_uri()

    def make_blocker(record: bool = True):
        def block_external(route):
            req_url = route.request.url
            if is_allowed_request(req_url, html_file):
                route.continue_()
            else:
                if record and req_url not in blocked_requests:
                    blocked_requests.append(req_url)
                route.abort()
        return block_external

    mob_check: Optional[Dict[str, Any]] = None
    desk_check: Optional[Dict[str, Any]] = None
    mob_shot: Optional[pathlib.Path] = None
    desk_shot: Optional[pathlib.Path] = None
    static_dom_external: List[str] = []

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)

        # 0. Resolve layout (auto detects #poster-card[data-layout] or measured width)
        resolved_layout = args.layout
        if resolved_layout == "auto":
            probe_ctx = browser.new_context(viewport={"width": 840, "height": 1000}, device_scale_factor=1)
            probe_page = probe_ctx.new_page()
            probe_page.route("**/*", make_blocker(record=False))
            probe_page.goto(file_uri, wait_until="load", timeout=15000)
            probe_page.evaluate("() => { document.documentElement.setAttribute('data-render', 'poster'); }")
            probe_info = probe_page.evaluate(PROBE_LAYOUT_JS, args.selector)
            probe_ctx.close()
            attr_layout = probe_info.get("attrLayout", "")
            if attr_layout in LAYOUT_SPECS:
                resolved_layout = attr_layout
            elif probe_info.get("exists") and probe_info.get("widthCssPx", 0) >= 620.0:
                resolved_layout = "sheet"
            else:
                resolved_layout = "compact"

        spec = LAYOUT_SPECS[resolved_layout]
        effective_dpr = args.dpr if args.dpr is not None else spec["default_dpr"]
        advisory_max_height = args.max_height if args.max_height is not None else spec["advisory_max_height"]

        # 1. Poster Export Pass (compact @3x or sheet @2x)
        poster_ctx = browser.new_context(
            viewport={"width": spec["viewport_width"], "height": spec["viewport_height"]},
            device_scale_factor=effective_dpr,
        )
        poster_page = poster_ctx.new_page()
        poster_page.route("**/*", make_blocker(record=True))
        poster_page.goto(file_uri, wait_until="load", timeout=15000)
        poster_page.evaluate(
            "(ly) => { document.documentElement.setAttribute('data-render', 'poster'); document.documentElement.setAttribute('data-poster-layout', ly); }",
            resolved_layout,
        )
        poster_page.evaluate(DECODE_ASSETS_JS)
        poster_page.wait_for_timeout(80)

        # Audit static DOM resource references (catches dormant/lazy/closed-<details> external or sibling file refs)
        dom_refs = poster_page.evaluate(OFFLINE_DOM_AUDIT_JS)
        for ref in dom_refs:
            res_url = ref.get("resolved", "")
            if res_url and not is_allowed_request(res_url, html_file):
                tag_label = f"<{ref.get('tag')}> {ref.get('raw')}"
                if tag_label not in static_dom_external:
                    static_dom_external.append(tag_label)

        poster_gate = poster_page.evaluate(
            POSTER_GATE_JS,
            {
                "selector": args.selector,
                "layout": resolved_layout,
                "minBodyFont": spec["min_body_font"],
                "minMetaFont": spec["min_meta_font"],
                "minSvgFont": spec["min_svg_font"],
            },
        )

        if not poster_gate.get("exists"):
            errors.append({
                "code": "MISSING_POSTER_CARD",
                "message": f"Selector '{args.selector}' not found in {html_file.name}.",
            })
        else:
            w_css = poster_gate["widthCssPx"]
            h_css = poster_gate["heightCssPx"]
            aspect = poster_gate["aspectRatio"]
            cjk_n = poster_gate["cjkCharCount"]

            if not width_matches_layout(w_css, spec):
                advisories.append({
                    "code": "POSTER_WIDTH_MISMATCH",
                    "message": (
                        f"Advisory: #poster-card logical width is {w_css}px, outside '{resolved_layout}' reference range "
                        f"{spec['range_label']} (recommended {spec['default_width']}px)."
                    ),
                })

            if poster_gate.get("brokenPosterImages"):
                errors.append({
                    "code": "BROKEN_POSTER_IMAGE",
                    "message": f"#poster-card embedded <img> failed to decode: {poster_gate['brokenPosterImages'][0]}",
                })

            if poster_gate["smallTextIssues"]:
                advisories.append({
                    "code": "POSTER_FONT_TOO_SMALL",
                    "message": f"Advisory: poster text below '{resolved_layout}' reference font size: {poster_gate['smallTextIssues'][0]}",
                })

            if poster_gate["clippedIssues"]:
                errors.append({
                    "code": "POSTER_TEXT_CLIPPED",
                    "message": f"Poster text overflows/clips card bounds: {poster_gate['clippedIssues'][0]}",
                })

            if poster_gate.get("truncatedIssues"):
                first_trunc = poster_gate["truncatedIssues"][0]
                errors.append({
                    "code": "POSTER_TEXT_TRUNCATED",
                    "message": (
                        f"Poster text is truncated/clipped ({len(poster_gate['truncatedIssues'])} hit(s), "
                        f"reason={first_trunc.get('reason')}): '{first_trunc['text']}'. "
                        "Never truncate or hide facts on a brief poster."
                    ),
                })

            # Must-cover entity verification against genuinely visible unclipped poster text
            missing_terms = check_must_cover(poster_gate.get("posterVisibleLines", []), must_cover_terms)
            if missing_terms:
                errors.append({
                    "code": "PROMISED_ITEM_MISSING_ON_POSTER",
                    "message": f"#poster-card visible text is missing required --must-cover term(s): {', '.join(missing_terms)}",
                })
            poster_gate["mustCoverMissing"] = missing_terms

            # Height & aspect-ratio diagnostics (non-blocking)
            longest_block = poster_gate.get("longestTextBlock")
            longest_hint = (
                f" Longest text block ({longest_block['charCount']} chars): '{longest_block['snippet']}'."
                if longest_block
                else ""
            )
            if resolved_layout == "compact":
                if aspect > spec["split_hint_ratio"] or h_css > advisory_max_height:
                    warnings.append({
                        "code": "POSTER_TOO_TALL",
                        "message": (
                            f"Compact #poster-card is {w_css}x{h_css}px (H/W={aspect}, advisory <= {advisory_max_height}px / H/W <= {spec['advisory_max_ratio']}). "
                            f"Consider switching to data-layout='sheet' (740px two-column Bento) or splitting into numbered cards.{longest_hint}"
                        ),
                    })
                elif aspect > spec["advisory_max_ratio"]:
                    warnings.append({
                        "code": "POSTER_TOO_TALL",
                        "message": f"Compact #poster-card aspect ratio H/W={aspect} exceeds {spec['advisory_max_ratio']}.{longest_hint}",
                    })
            else:
                if aspect > spec["advisory_max_ratio"] or (args.max_height is not None and h_css > advisory_max_height):
                    warnings.append({
                        "code": "POSTER_TOO_TALL",
                        "message": (
                            f"Sheet #poster-card is {w_css}x{h_css}px (H/W={aspect}, advisory H/W <= {spec['advisory_max_ratio']}). "
                            f"Consider splitting into numbered sheets rather than shrinking fonts or truncating copy.{longest_hint}"
                        ),
                    })

            if h_css < 320.0:
                warnings.append({
                    "code": "POSTER_UNDERFILLED",
                    "message": f"#poster-card logical height is {h_css}px (< 320px); verify the card carries complete self-contained detail.",
                })

            if args.max_cjk is not None and cjk_n > args.max_cjk:
                advisories.append({
                    "code": "POSTER_COPY_OVER_BUDGET",
                    "message": f"Advisory: #poster-card contains {cjk_n} Chinese chars (> optional --max-cjk {args.max_cjk}).",
                })

            for wt in poster_gate.get("wideTables", []):
                warnings.append({
                    "code": "WIDE_TABLE_IN_SHEET_POSTER",
                    "message": (
                        f"Sheet poster contains a wide {wt['columns']}-column table ({wt['widthPx']}px > {wt['limitPx']}px, starts with '{wt['firstHeader']}'). "
                        "On a 390px phone at 2x pinch-zoom, readers must pan horizontally per row; prefer <=350px self-contained left/right Bento modules."
                    ),
                })

            for pw_warn in poster_gate.get("posterWarnings", []):
                warnings.append(pw_warn)

            if args.poster_only:
                for dl in poster_gate.get("deepDiveMarkdownLeaks", []):
                    warnings.append({
                        "code": "RAW_MARKDOWN_EMPHASIS_LEAK",
                        "scope": "deep-dive",
                        "tag": dl.get("tag", ""),
                        "location": dl.get("location", ""),
                        "snippet": dl.get("snippet", ""),
                        "message": (
                            f"Raw unparsed Markdown emphasis ('**') leaked into #deep-dive <{dl.get('tag', '')}> text: "
                            f"'{dl.get('snippet', '')}'. Fix unclosed '**' or wrap literal '**' in inline `code`."
                        ),
                    })

            for pw_adv in poster_gate.get("posterAdvisories", []):
                advisories.append(pw_adv)

            poster_page.locator(args.selector).screenshot(path=str(poster_out), type="png")
        poster_ctx.close()

        # 2 & 3. Mobile (390x844@2x) & Desktop (1280x840@2x) HTML Deep-Read Passes (unless --poster-only)
        has_deep_dive = bool(poster_gate.get("hasDeepDive"))
        deep_dive_img_count = 0
        visual_corpus = " ".join(poster_gate.get("posterVisibleLines", [])[:4])
        reported_broken = set(poster_gate.get("brokenPosterImages", []))

        if not args.poster_only:
            mob_ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2)
            mob_page = mob_ctx.new_page()
            mob_page.route("**/*", make_blocker(record=True))
            mob_page.goto(file_uri, wait_until="load", timeout=15000)
            mob_page.evaluate(DECODE_ASSETS_JS)
            mob_page.wait_for_timeout(80)
            mob_check = mob_page.evaluate(OVERFLOW_CHECK_JS)
            mob_shot = preview_dir / "mobile_390x844.png"
            mob_page.screenshot(path=str(mob_shot), full_page=False)
            has_deep_dive = bool(mob_check.get("hasDeepDive"))
            deep_dive_img_count = max(deep_dive_img_count, int(mob_check.get("deepDiveImageCount", 0)))
            visual_corpus = mob_check.get("visualTopicCorpus", visual_corpus)

            if mob_check["horizontalOverflowPx"] > 2:
                errors.append({
                    "code": "MOBILE_DEEP_READ_OVERFLOW",
                    "message": f"Mobile 390px view has {mob_check['horizontalOverflowPx']}px horizontal overflow.",
                })
            if mob_check.get("nestedDetailsCount", 0) > 0:
                advisories.append({
                    "code": "NESTED_DETAILS_ACCORDION",
                    "message": f"Advisory: found {mob_check['nestedDetailsCount']} nested <details> accordion(s); prefer single-level disclosure when possible.",
                })
            for b_img in mob_check.get("brokenImages", []):
                if b_img not in reported_broken:
                    reported_broken.add(b_img)
                    errors.append({
                        "code": "BROKEN_EMBEDDED_IMAGE",
                        "message": f"Mobile 390px view embedded <img> failed to decode: {b_img}",
                    })
            seen_cognitive_keys = set()
            for cw in mob_check.get("cognitiveWarnings", []):
                ckey = (cw.get("code"), cw.get("location") or cw.get("message"))
                if ckey not in seen_cognitive_keys:
                    seen_cognitive_keys.add(ckey)
                    warnings.append(cw)
            mob_ctx.close()

            desk_ctx = browser.new_context(viewport={"width": 1280, "height": 840}, device_scale_factor=2)
            desk_page = desk_ctx.new_page()
            desk_page.route("**/*", make_blocker(record=True))
            desk_page.goto(file_uri, wait_until="load", timeout=15000)
            desk_page.evaluate(DECODE_ASSETS_JS)
            desk_page.wait_for_timeout(80)
            desk_check = desk_page.evaluate(OVERFLOW_CHECK_JS)
            desk_shot = preview_dir / "desktop_1280x840.png"
            desk_page.screenshot(path=str(desk_shot), full_page=False)
            deep_dive_img_count = max(deep_dive_img_count, int(desk_check.get("deepDiveImageCount", 0)))

            if desk_check["horizontalOverflowPx"] > 2:
                errors.append({
                    "code": "DESKTOP_DEEP_READ_OVERFLOW",
                    "message": f"Desktop 1280px view has {desk_check['horizontalOverflowPx']}px horizontal overflow.",
                })
            for b_img in desk_check.get("brokenImages", []):
                if b_img not in reported_broken:
                    reported_broken.add(b_img)
                    errors.append({
                        "code": "BROKEN_EMBEDDED_IMAGE",
                        "message": f"Desktop 1280px view embedded <img> failed to decode: {b_img}",
                    })
            for cw in desk_check.get("cognitiveWarnings", []):
                ckey = (cw.get("code"), cw.get("location") or cw.get("message"))
                if ckey not in seen_cognitive_keys:
                    seen_cognitive_keys.add(ckey)
                    warnings.append(cw)
            desk_ctx.close()

        browser.close()

    # Screenshot requirement spans #poster-card (and #deep-dive when not --poster-only)
    total_valid_imgs = int(poster_gate.get("posterImageCount", 0)) + (0 if args.poster_only else deep_dive_img_count)
    if args.require_screenshots and total_valid_imgs < 1:
        errors.append({
            "code": "MISSING_REQUIRED_SCREENSHOTS",
            "message": (
                "--require-screenshots is set, but #poster-card contains 0 valid embedded <img>."
                if args.poster_only
                else "--require-screenshots is set, but neither #poster-card nor #deep-dive contains a valid embedded <img>."
            ),
        })
    elif total_valid_imgs == 0 and re.search(
        r"(看板|站点|网站|界面|面板|主题|桌面|前端|客户端|软件选型|WebUI|Dashboard|UI|App|显示器|摄像头|手机外观|实渲|渲染对比)",
        visual_corpus,
        re.IGNORECASE,
    ):
        warnings.append({
            "code": "CONSIDER_REAL_SCREENSHOTS",
            "message": "Visual/UI/render topic detected with 0 embedded images. Embed key comparison visuals directly in #poster-card (or #deep-dive gallery) via scripts/pack_screenshots.py.",
        })

    if args.strict_gate:
        for w in warnings:
            if w.get("code") == "RAW_MARKDOWN_EMPHASIS_LEAK":
                err_entry: Dict[str, Any] = {
                    "code": "RAW_MARKDOWN_EMPHASIS_LEAK",
                    "message": w.get("message", "Raw unparsed Markdown emphasis ('**') leaked into non-code text."),
                }
                if "snippet" in w:
                    err_entry["snippet"] = w["snippet"]
                if "scope" in w:
                    err_entry["scope"] = w["scope"]
                if "location" in w:
                    err_entry["location"] = w["location"]
                errors.append(err_entry)

    all_external = blocked_requests + [r for r in static_dom_external if r not in blocked_requests]
    if all_external:
        errors.append({
            "code": "EXTERNAL_OR_LOCAL_FILE_BLOCKED",
            "message": f"Brief is not 100% self-contained offline; found {len(all_external)} external or local-file resource(s): {all_external[:3]}",
        })

    if compiled_from_mdx:
        def merge_compiler_list(target_list: List[Dict[str, Any]], source_list: Optional[List[Dict[str, Any]]]) -> None:
            for cw in source_list or []:
                if not isinstance(cw, dict) or cw.get("code") == "RAW_MARKDOWN_EMPHASIS_LEAK":
                    continue
                dup = any(
                    isinstance(ex, dict)
                    and ex.get("code") == cw.get("code")
                    and ex.get("field") == cw.get("field")
                    and ex.get("phrase") == cw.get("phrase")
                    for ex in target_list
                )
                if not dup:
                    target_list.append(cw)

        merge_compiler_list(warnings, compiled_from_mdx.get("warnings"))
        if isinstance(poster_gate, dict) and isinstance(poster_gate.get("posterWarnings"), list):
            merge_compiler_list(poster_gate["posterWarnings"], compiled_from_mdx.get("posterWarnings"))

    poster_bytes = poster_out.stat().st_size if poster_out.exists() else 0
    elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
    ok = len(errors) == 0

    receipt = {
        "ok": ok,
        "version": "0.4.3",
        "compiler_validated": compiled_from_mdx is not None,
        "layout": resolved_layout,
        "poster_only": bool(args.poster_only),
        "hasDeepDive": has_deep_dive,
        "html_path": str(html_file),
        "html_bytes": html_bytes,
        "poster_png": str(poster_out) if poster_out.exists() else None,
        "poster_bytes": poster_bytes,
        "dpr": effective_dpr,
        "total_valid_images": total_valid_imgs,
        "elapsed_ms": elapsed_ms,
        "errors": errors,
        "warnings": warnings,
        "advisories": advisories,
        "poster_gate": poster_gate,
        "mobile_deep_read": ({**mob_check, "screenshot": str(mob_shot)} if mob_check and mob_shot else None),
        "desktop_deep_read": ({**desk_check, "screenshot": str(desk_shot)} if desk_check and desk_shot else None),
    }
    (preview_dir / "render.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(receipt, ensure_ascii=False, indent=2))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
