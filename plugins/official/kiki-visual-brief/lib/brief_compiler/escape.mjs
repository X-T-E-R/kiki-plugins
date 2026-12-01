/**
 * Safe HTML escaping, finite number validation, and inline BriefMark formatting.
 * Preserves literal `<50ms`, `{k}`, `12:30`, and `http://` without MDX crashes.
 */

const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function escapeAttr(value) {
  return escapeHtml(value);
}

export function isFiniteNum(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function parseStrictNum(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function formatNum(n) {
  if (!isFiniteNum(n)) return '—';
  if (Object.is(n, -0)) return '0';
  const abs = Math.abs(n);
  if (abs !== 0 && (abs < 1e-4 || abs >= 1e9)) {
    return n.toExponential(2).replace(/\.?0+e/, 'e');
  }
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toPrecision(6)));
}

const VALID_TONES = new Set(['ok', 'warn', 'bad', 'accent', 'neutral', 'info', 'note', 'miss', 'muted']);

export function normalizeTone(raw, fallback = 'neutral') {
  const t = String(raw ?? '').trim().toLowerCase();
  if (t === 'good' || t === 'pass' || t === 'tip' || t === 'success') return 'ok';
  if (t === 'danger' || t === 'error' || t === 'fail') return 'bad';
  if (t === 'warning' || t === 'caution') return 'warn';
  if (t === 'verdict' || t === 'primary') return 'accent';
  return VALID_TONES.has(t) ? t : fallback;
}

/**
 * Render inline BriefMark text safely:
 * - Inline `code` spans (single or multi-backtick, protected via collision-free placeholders)
 * - Allowlisted inline `<Badge tone="ok">PASS</Badge>` sugar (protected via placeholders)
 * - ***bold+italic***, **bold**, *italic*, ^sup^, ~sub~ — seamlessly spanning across inline code & badges
 * - Everything else (including `<50ms`, `{k}`, `12:30`, `http://...`) is strictly escaped.
 */
export function renderInlineMarkdown(raw) {
  const input = String(raw ?? '');
  if (!input) return '';

  // Fast path: no inline code spans and no <Badge tags -> skip tokenizer & placeholder restoration
  if (!input.includes('`') && !input.includes('<Badge')) {
    return formatShieldedInline(escapeHtml(input));
  }

  // 0. Pre-index backtick runs in a single O(N) pass so unmatched backtick runs resolve in O(1)
  const tickRunsByLen = new Map();
  if (input.includes('`')) {
    let p = 0;
    while (p < input.length) {
      if (input[p] === '`') {
        let len = 1;
        while (input[p + len] === '`') len += 1;
        let arr = tickRunsByLen.get(len);
        if (!arr) {
          arr = [];
          tickRunsByLen.set(len, arr);
        }
        arr.push(p);
        p += len;
      } else {
        p += 1;
      }
    }
  }
  const tickCursorByLen = new Map();

  // 1. Tokenize protected inline constructs in a single left-to-right scan
  const tokens = [];
  let i = 0;
  let plainStart = 0;

  const flushPlain = (end) => {
    if (end > plainStart) {
      tokens.push({ kind: 'plain', text: input.slice(plainStart, end) });
    }
  };

  while (i < input.length) {
    // 1a. Inline code span: `...` or ``...`` (exact-length backtick matching, amortized O(1) lookup)
    if (input[i] === '`') {
      let tickLen = 1;
      while (input[i + tickLen] === '`') tickLen += 1;
      const runs = tickRunsByLen.get(tickLen);
      let cursor = tickCursorByLen.get(tickLen) || 0;
      while (runs && cursor < runs.length && runs[cursor] <= i) cursor += 1;
      tickCursorByLen.set(tickLen, cursor);
      const closeStart = runs && cursor < runs.length ? runs[cursor] : -1;
      if (closeStart > i + tickLen) {
        flushPlain(i);
        let codeText = input.slice(i + tickLen, closeStart);
        if (codeText.length >= 2 && codeText.startsWith(' ') && codeText.endsWith(' ') && /[^ ]/.test(codeText)) {
          codeText = codeText.slice(1, -1);
        }
        tokens.push({ kind: 'code', text: codeText });
        tickCursorByLen.set(tickLen, cursor + 1);
        i = closeStart + tickLen;
        plainStart = i;
        continue;
      }
      i += tickLen;
      continue;
    }

    // 1b. Allowlisted inline <Badge ...>...</Badge> or <Badge text="..." />
    if (input[i] === '<' && input.slice(i, i + 6) === '<Badge' && /[\s/>]/.test(input[i + 6] || '')) {
      const selfClose = /^<Badge\b([^>]*?)\/>/.exec(input.slice(i));
      if (selfClose) {
        flushPlain(i);
        const attrs = parseInlineAttrs(selfClose[1]);
        tokens.push({
          kind: 'badge',
          tone: normalizeTone(attrs.tone || attrs.type, 'neutral'),
          text: attrs.text || attrs.label || '',
        });
        i += selfClose[0].length;
        plainStart = i;
        continue;
      }
      const openClose = /^<Badge\b([^>]*)>([\s\S]*?)<\/Badge>/.exec(input.slice(i));
      if (openClose) {
        flushPlain(i);
        const attrs = parseInlineAttrs(openClose[1]);
        tokens.push({
          kind: 'badge',
          tone: normalizeTone(attrs.tone || attrs.type, 'neutral'),
          text: openClose[2].trim(),
        });
        i += openClose[0].length;
        plainStart = i;
        continue;
      }
    }

    i += 1;
  }
  flushPlain(input.length);

  // 2. Escape plain text and shield protected HTML spans with collision-free Private-Use sentinels
  const protectedHtml = [];
  let startDelim = '\uE000';
  while (input.includes(startDelim)) startDelim += '\uE001';
  let endDelim = '\uE002';
  while (input.includes(endDelim) || endDelim === startDelim) endDelim += '\uE003';

  let shielded = '';
  for (const tok of tokens) {
    if (tok.kind === 'plain') {
      shielded += escapeHtml(tok.text);
    } else if (tok.kind === 'code') {
      const idx = protectedHtml.length;
      protectedHtml.push(`<code class="vb-inline-code">${escapeHtml(tok.text)}</code>`);
      shielded += `${startDelim}${idx}${endDelim}`;
    } else if (tok.kind === 'badge') {
      const idx = protectedHtml.length;
      const cls = tok.tone === 'neutral' ? '' : ` is-${tok.tone}`;
      protectedHtml.push(`<span class="vb-badge-inline micro-tag${cls}">${escapeHtml(tok.text)}</span>`);
      shielded += `${startDelim}${idx}${endDelim}`;
    }
  }

  // 3. Apply inline emphasis across the unified shielded string so **...** and *...* wrap inline code/badges
  let formatted = formatShieldedInline(shielded);

  // 4. Restore protected HTML spans via callback (immune to JS `$&`/`$$` replacement expansion)
  if (protectedHtml.length > 0) {
    const restoreRx = new RegExp(`${startDelim}(\\d+)${endDelim}`, 'g');
    formatted = formatted.replace(restoreRx, (_, idxStr) => protectedHtml[Number(idxStr)] ?? '');
  }

  return formatted;
}

const PUNCT_OR_SYMBOL_RX = /[\p{P}\p{S}]/u;

function isSpaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 160 || code === 0x3000;
}

function formatStarEmphasis(escapedText) {
  let starPos = escapedText.indexOf('*');
  if (starPos === -1) return escapedText;

  const nodes = [];
  const textLen = escapedText.length;
  let textStart = 0;

  while (starPos !== -1) {
    if (starPos > textStart) {
      nodes.push({ kind: 'text', text: escapedText.slice(textStart, starPos) });
    }
    const start = starPos;
    let end = start + 1;
    while (end < textLen && escapedText.charCodeAt(end) === 42) end += 1;
    const len = end - start;
    const prevIsWs = start > 0 && isSpaceCode(escapedText.charCodeAt(start - 1));
    const nextIsWs = end < textLen && isSpaceCode(escapedText.charCodeAt(end));
    const surroundedByWs = prevIsWs && nextIsWs;
    const atStart = start === 0;
    const atEnd = end === textLen;

    const canOpen = !atEnd && !nextIsWs && !surroundedByWs;
    const canClose = !atStart && (
      !prevIsWs || (len >= 2 && (atEnd || nextIsWs || PUNCT_OR_SYMBOL_RX.test(escapedText[end])))
    );

    nodes.push({
      kind: 'stars',
      len,
      origLen: len,
      canOpen,
      canClose,
      surroundedByWs,
      prefix: '',
      suffix: '',
    });
    textStart = end;
    starPos = escapedText.indexOf('*', end);
  }
  if (textStart < textLen) {
    nodes.push({ kind: 'text', text: escapedText.slice(textStart) });
  }

  // Strictly LIFO delimiter matching with CommonMark openersBottom memoization -> strictly O(N)
  const openers = [];
  const openersBottom = new Int32Array(24);

  for (let idx = 0; idx < nodes.length; idx += 1) {
    const closer = nodes[idx];
    if (closer.kind !== 'stars') continue;

    while (closer.canClose && closer.len > 0 && openers.length > 0) {
      const closerBoth = closer.canOpen && closer.canClose;
      const sig = ((closer.origLen % 3) << 3) | ((closer.origLen === 1 ? 1 : 0) << 2) | ((closerBoth ? 1 : 0) << 1) | (closer.surroundedByWs ? 1 : 0);
      const bottom = openersBottom[sig];
      let matchPos = -1;
      for (let k = openers.length - 1; k >= bottom; k -= 1) {
        const cand = nodes[openers[k]];
        if (cand.len <= 0) continue;
        if (closer.surroundedByWs && cand.len < 2) continue;
        // Guard intraword single-* against splitting **3*4** while preserving **a****b**
        const eitherBoth = (cand.canOpen && cand.canClose) || closerBoth;
        if (eitherBoth && (cand.origLen === 1 || closer.origLen === 1) && (cand.origLen + closer.origLen) % 3 === 0) {
          continue;
        }
        matchPos = k;
        break;
      }
      if (matchPos === -1) {
        openersBottom[sig] = openers.length;
        break;
      }

      // Drop any unmatched inner openers above matchPos so tags never cross-close
      openers.length = matchPos + 1;
      const opener = nodes[openers[matchPos]];
      const use = opener.len >= 2 && closer.len >= 2 ? 2 : 1;
      const tag = use === 2 ? 'strong' : 'em';
      opener.suffix = `<${tag}>${opener.suffix}`;
      closer.prefix = `${closer.prefix}</${tag}>`;
      opener.len -= use;
      closer.len -= use;
      if (opener.len === 0) {
        openers.pop();
      }
      const newLen = openers.length;
      for (let s = 0; s < 24; s += 1) {
        if (openersBottom[s] > newLen) openersBottom[s] = newLen;
      }
    }

    if (closer.canOpen && closer.len > 0) {
      openers.push(idx);
    }
  }

  let out = '';
  for (const node of nodes) {
    if (node.kind === 'text') {
      out += node.text;
    } else {
      out += `${node.prefix}${'*'.repeat(node.len)}${node.suffix}`;
    }
  }
  return out;
}

function formatShieldedInline(escapedText) {
  let s = formatStarEmphasis(escapedText);
  s = s.replace(/\^([^\s^]{1,18})\^/g, '<sup>$1</sup>');
  s = s.replace(/~([^\s~]{1,18})~/g, '<sub>$1</sub>');
  return s;
}

const IGNORED_RAW_SCAN_TAGS = new Set(['code', 'pre', 'script', 'style', 'noscript', 'svg']);

function decodeBasicEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function findHtmlTagEnd(src, ltPos) {
  if (src.startsWith('<!--', ltPos)) {
    const closeComment = src.indexOf('-->', ltPos + 4);
    return closeComment === -1 ? src.length - 1 : closeComment + 2;
  }
  let quote = null;
  for (let p = ltPos + 1; p < src.length; p += 1) {
    const ch = src[p];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return p;
    }
  }
  return -1;
}

function buildPlainSnippetAround(html, matchAbsIndex) {
  const windowStart = Math.max(0, matchAbsIndex - 120);
  const windowEnd = Math.min(html.length, matchAbsIndex + 160);
  const rawWindow = html.slice(windowStart, windowEnd);
  const localIdx = matchAbsIndex - windowStart;

  const beforePlain = decodeBasicEntities(
    rawWindow.slice(0, localIdx).replace(/^[^<]*>/, '').replace(/<[^>]*>/g, '')
  ).replace(/\s+/g, ' ');
  const afterPlain = decodeBasicEntities(
    rawWindow.slice(localIdx).replace(/<[^>]*$/, '').replace(/<[^>]*>/g, '')
  ).replace(/\s+/g, ' ');
  const prefix = beforePlain.slice(-20).trimStart();
  const suffix = afterPlain.slice(0, 44).trimEnd();
  return `${prefix}${suffix}`.trim();
}

/**
 * Scan compiled HTML fragment for raw unparsed Markdown emphasis ('**') leaked into
 * non-code visible text nodes. Ignores <code>, <pre>, <script>, <style>, <noscript>,
 * <svg>, HTML comments, quoted attributes, and `.vb-math-expr` subtrees.
 */
export function scanRawMarkdownEmphasisLeaks(html, { scope = 'poster', maxWarnings = 8 } = {}) {
  const src = String(html || '');
  if (!src || !src.includes('**')) return [];

  const warnings = [];
  const ignoreStack = [];
  const blockStack = [];
  let divDepth = 0;

  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    const textEnd = lt === -1 ? src.length : lt;

    if (textEnd > i && ignoreStack.length === 0) {
      const chunk = src.slice(i, textEnd);
      const starRx = /\*{2,}/g;
      let m;
      while ((m = starRx.exec(chunk)) !== null) {
        const absPos = i + m.index;
        const snippet = buildPlainSnippetAround(src, absPos);
        const curBlock = blockStack.length > 0 ? blockStack[blockStack.length - 1] : null;
        const loc = curBlock ? ` [${curBlock.id}/${curBlock.kind}]` : '';
        warnings.push({
          code: 'RAW_MARKDOWN_EMPHASIS_LEAK',
          scope,
          offset: absPos,
          blockId: curBlock?.id || null,
          blockKind: curBlock?.kind || null,
          snippet,
          message: `Raw unparsed Markdown emphasis ('**') leaked into non-code ${scope} text${loc}: "${snippet}". Check for unclosed '**' or wrap literal '**' in inline \`code\`.`,
        });
        if (warnings.length >= maxWarnings) return warnings;
      }
    }

    if (lt === -1) break;
    const gt = findHtmlTagEnd(src, lt);
    if (gt === -1) break;

    if (src.startsWith('<!--', lt)) {
      i = gt + 1;
      continue;
    }

    const tagContent = src.slice(lt + 1, gt).trim();
    if (!tagContent || tagContent.startsWith('!') || tagContent.startsWith('?')) {
      i = gt + 1;
      continue;
    }

    const isClosing = tagContent.startsWith('/');
    const isSelfClosing = tagContent.endsWith('/');
    const nameMatch = /^\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(tagContent);
    const tagName = nameMatch ? nameMatch[1].toLowerCase() : '';

    if (tagName === 'div') {
      if (isClosing) {
        if (blockStack.length > 0 && blockStack[blockStack.length - 1].depth === divDepth) {
          blockStack.pop();
        }
        divDepth = Math.max(0, divDepth - 1);
      } else if (!isSelfClosing) {
        divDepth += 1;
        const idM = /\bdata-block-id="([^"]+)"/.exec(tagContent);
        const kindM = /\bdata-block-kind="([^"]+)"/.exec(tagContent);
        if (idM) {
          blockStack.push({ id: idM[1], kind: kindM ? kindM[1] : 'unknown', depth: divDepth });
        }
      }
    }

    if (isClosing) {
      if (ignoreStack.length > 0 && ignoreStack[ignoreStack.length - 1].tag === tagName) {
        const top = ignoreStack[ignoreStack.length - 1];
        if (top.depth === undefined || top.depth === divDepth + 1) {
          ignoreStack.pop();
        }
      }
    } else if (!isSelfClosing) {
      if (IGNORED_RAW_SCAN_TAGS.has(tagName)) {
        ignoreStack.push({ tag: tagName });
      } else if (tagName === 'div' && /\bclass="[^"]*\bvb-math-expr\b[^"]*"/.test(tagContent)) {
        ignoreStack.push({ tag: 'div', depth: divDepth });
      }
    }

    i = gt + 1;
  }

  return warnings;
}

export function parseInlineAttrs(raw) {
  const attrs = {};
  const str = String(raw || '').trim();
  if (!str) return attrs;
  const rx = /([A-Za-z_][\w-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'}]+)))?/g;
  let m;
  while ((m = rx.exec(str)) !== null) {
    const key = m[1];
    const val = m[2] ?? m[3] ?? m[4] ?? 'true';
    attrs[key] = val;
  }
  return attrs;
}
