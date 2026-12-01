/**
 * Deterministic BriefMark Lexer / Block Parser (.brief.mdx / .brief.md / .md).
 * Supports:
 * - YAML frontmatter (--- ... ---)
 * - Slidev slot markers (::left:: / ::right:: / ::full:: / ::deep-dive::) outside code fences
 * - MyST/Starlight variable-length colon directives (::: / ::::) with safe fallback for unknown :text
 * - Fenced DSL blocks (24 usages) & code blocks (+ attached Quarto numbered footnote lists)
 * - Strict allowlist thin MDX tag sugar (<Callout>, <PullQuote>, <HeroFact>, <Banner>, <Sidenote>)
 *   while preserving literal `<50ms`, `{k}`, `12:30`, `http://` untouched.
 */

import { parseInlineAttrs } from './escape.mjs';

const KNOWN_COLON_DIRECTIVES = new Set([
  'callout', 'note', 'tip', 'info', 'warn', 'warning', 'danger', 'bad', 'ok', 'verdict',
  'quote', 'pull-quote', 'pros-cons', 'steps', 'banner', 'sidenote',
]);

const KNOWN_MDX_TAGS = new Set([
  'Callout', 'PullQuote', 'HeroFact', 'Banner', 'Sidenote', 'ProsCons', 'Steps',
]);

export const FENCED_DSL_KINDS = new Set([
  'kpi', 'fact', 'bars', 'quota', 'dumbbell', 'catbar', 'tracker', 'compare',
  'layers', 'funnel', 'timeline', 'steps', 'table', 'terminal', 'files', 'flow',
  'quote', 'pros-cons', 'annotated', 'shots', 'quadrant', 'specs', 'callout',
  'banner', 'sidenote', 'badges', 'math',
]);

export function parseFrontmatter(lines) {
  if (lines.length === 0 || lines[0].trim() !== '---') {
    return { frontmatter: {}, startIndex: 0 };
  }
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    return { frontmatter: {}, startIndex: 0 };
  }

  const fm = {};
  let currentKey = null;
  for (let i = 1; i < endIdx; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // List item under previous key
    if (/^\s*-\s+/.test(raw) && currentKey) {
      if (!Array.isArray(fm[currentKey])) fm[currentKey] = [];
      fm[currentKey].push(unquoteScalar(raw.replace(/^\s*-\s+/, '').trim()));
      continue;
    }

    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    const key = trimmed.slice(0, colon).trim();
    const valStr = trimmed.slice(colon + 1).trim();
    currentKey = key;

    if (!valStr) {
      fm[key] = [];
    } else if (valStr.startsWith('[') && valStr.endsWith(']')) {
      const inner = valStr.slice(1, -1).trim();
      fm[key] = inner
        ? splitTopLevelCommas(inner).map((v) => unquoteScalar(v.trim()))
        : [];
    } else {
      fm[key] = parseYamlScalar(valStr);
    }
  }

  return { frontmatter: fm, startIndex: endIdx + 1 };
}

function unquoteScalar(s) {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseYamlScalar(s) {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function splitTopLevelCommas(s) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      cur += ch;
      if (ch === q && s[i - 1] !== '\\') q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Parse a BriefMark document into frontmatter + slot-tagged raw blocks with 1-based line numbers.
 */
export function lexBriefMark(source) {
  const text = String(source ?? '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const { frontmatter, startIndex } = parseFrontmatter(lines);

  const blocks = [];
  let currentSlot = 'main';
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    const lineNo = i + 1;

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1. Fenced block (``` or ````) — ALWAYS checked first!
    const fenceMatch = /^(`{3,})([^\s`]*)(?:\s+(.*))?$/.exec(trimmed);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = (fenceMatch[2] || '').trim().toLowerCase();
      const metaRaw = (fenceMatch[3] || '').trim();
      const bodyLines = [];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        if (lines[j].trim() === fence || (lines[j].trim().startsWith(fence) && /^`+$/.test(lines[j].trim()))) {
          closed = true;
          j += 1;
          break;
        }
        bodyLines.push(lines[j]);
        j += 1;
      }
      const attrs = parseInlineAttrs(metaRaw);
      const body = bodyLines.join('\n');

      // Check for Quarto numbered annotation list immediately following a code block
      let annotations = [];
      const isCodeBlock = !FENCED_DSL_KINDS.has(lang);
      if (isCodeBlock && /<(\d{1,2})>/.test(body)) {
        let k = j;
        while (k < lines.length && !lines[k].trim()) k += 1;
        const noteLines = [];
        while (k < lines.length) {
          const nm = /^\s*(\d+)\.\s+(.*)$/.exec(lines[k]);
          if (!nm) break;
          noteLines.push({ num: Number(nm[1]), text: nm[2].trim() });
          k += 1;
        }
        if (noteLines.length > 0) {
          annotations = noteLines;
          j = k;
        }
      }

      blocks.push({
        type: 'fence',
        kind: FENCED_DSL_KINDS.has(lang) ? lang : 'code',
        lang: lang || 'text',
        attrs,
        body,
        annotations,
        slot: currentSlot,
        line: lineNo,
        closed,
      });
      i = j;
      continue;
    }

    // 2. Slidev slot marker: ::left:: / ::right:: / ::full:: / ::deep-dive::
    // Once ::deep-dive:: is entered, it is a hard one-way boundary: later slot markers stay in deep-dive.
    const slotMatch = /^::\s*(left|right|full|deep-dive)\s*::\s*$/.exec(trimmed);
    if (slotMatch) {
      if (currentSlot !== 'deep-dive') {
        currentSlot = slotMatch[1];
      }
      i += 1;
      continue;
    }

    // 3. Colon directive (::: or ::::): only recognized directive names; unknown `:text` stays prose!
    const colonMatch = /^(:{3,})\s*([a-zA-Z][\w-]*)(?:\[([^\]]*)\])?(?:\{([^}]*)\})?\s*$/.exec(trimmed);
    if (colonMatch && KNOWN_COLON_DIRECTIVES.has(colonMatch[2].toLowerCase())) {
      const marker = colonMatch[1];
      const directive = colonMatch[2].toLowerCase();
      const bracketTitle = (colonMatch[3] || '').trim();
      const braceAttrs = parseInlineAttrs(colonMatch[4] || '');
      if (bracketTitle && !braceAttrs.title) braceAttrs.title = bracketTitle;

      const bodyLines = [];
      let j = i + 1;
      while (j < lines.length) {
        const t = lines[j].trim();
        if (t.length >= marker.length && /^:+$/.test(t)) {
          j += 1;
          break;
        }
        bodyLines.push(lines[j]);
        j += 1;
      }

      blocks.push({
        type: 'directive',
        kind: directive,
        attrs: braceAttrs,
        body: bodyLines.join('\n').trim(),
        slot: currentSlot,
        line: lineNo,
      });
      i = j;
      continue;
    }

    // 4. Strict allowlist thin MDX tag sugar (outside fences)
    const mdxStart = /^<(Callout|PullQuote|HeroFact|Banner|Sidenote|ProsCons|Steps)\b([^>]*?)(\/?)>(.*)$/.exec(trimmed);
    if (mdxStart && KNOWN_MDX_TAGS.has(mdxStart[1])) {
      const tag = mdxStart[1];
      const attrs = parseInlineAttrs(mdxStart[2]);
      const isSelfClosing = mdxStart[3] === '/';
      const rest = mdxStart[4] || '';
      const closeTag = `</${tag}>`;

      if (isSelfClosing) {
        blocks.push({ type: 'mdx', tag, attrs, body: '', slot: currentSlot, line: lineNo });
        i += 1;
        continue;
      }

      const inlineCloseIdx = rest.indexOf(closeTag);
      if (inlineCloseIdx !== -1) {
        blocks.push({
          type: 'mdx',
          tag,
          attrs,
          body: rest.slice(0, inlineCloseIdx).trim(),
          slot: currentSlot,
          line: lineNo,
        });
        i += 1;
        continue;
      }

      const bodyLines = rest ? [rest] : [];
      let j = i + 1;
      while (j < lines.length) {
        const closePos = lines[j].indexOf(closeTag);
        if (closePos !== -1) {
          const before = lines[j].slice(0, closePos).trim();
          if (before) bodyLines.push(before);
          j += 1;
          break;
        }
        bodyLines.push(lines[j]);
        j += 1;
      }
      blocks.push({
        type: 'mdx',
        tag,
        attrs,
        body: bodyLines.join('\n').trim(),
        slot: currentSlot,
        line: lineNo,
      });
      i = j;
      continue;
    }

    // 5. Markdown heading (# / ## / ###)
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
        slot: currentSlot,
        line: lineNo,
      });
      i += 1;
      continue;
    }

    // 6. Standalone Markdown image ![alt](src)
    const imgMatch = /^!\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(trimmed);
    if (imgMatch) {
      blocks.push({
        type: 'image',
        alt: imgMatch[1].trim(),
        src: imgMatch[2].trim(),
        slot: currentSlot,
        line: lineNo,
      });
      i += 1;
      continue;
    }

    // 7. GFM pipe table (header + |---|---| separator)
    if (trimmed.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      const tableLines = [lines[i], lines[i + 1]];
      let j = i + 2;
      while (j < lines.length && lines[j].trim() && lines[j].includes('|')) {
        tableLines.push(lines[j]);
        j += 1;
      }
      blocks.push({
        type: 'gfm_table',
        body: tableLines.join('\n'),
        slot: currentSlot,
        line: lineNo,
      });
      i = j;
      continue;
    }

    // 8. Markdown unordered or ordered list
    if (/^(?:[-*+]\s+|\d+\.\s+)/.test(trimmed)) {
      const ordered = /^\d+\.\s+/.test(trimmed);
      const items = [];
      let j = i;
      while (j < lines.length) {
        const t = lines[j].trim();
        const m = ordered ? /^\d+\.\s+(.*)$/.exec(t) : /^[-*+]\s+(.*)$/.exec(t);
        if (!m) break;
        items.push(m[1].trim());
        j += 1;
      }
      blocks.push({
        type: 'list',
        ordered,
        items,
        slot: currentSlot,
        line: lineNo,
      });
      i = j;
      continue;
    }

    // 9. Plain paragraph prose (stops at blank line or next structural block)
    const paraLines = [trimmed];
    let j = i + 1;
    while (j < lines.length) {
      const t = lines[j].trim();
      if (
        !t ||
        /^`{3,}/.test(t) ||
        /^::\s*(left|right|full|deep-dive)\s*::\s*$/.test(t) ||
        /^#{1,3}\s+/.test(t) ||
        /^(?:[-*+]\s+|\d+\.\s+)/.test(t) ||
        /^!\[[^\]]*\]\([^)]+\)\s*$/.test(t)
      ) {
        break;
      }
      const cm = /^(:{3,})\s*([a-zA-Z][\w-]*)/.exec(t);
      if (cm && KNOWN_COLON_DIRECTIVES.has(cm[2].toLowerCase())) break;
      const mx = /^<(Callout|PullQuote|HeroFact|Banner|Sidenote|ProsCons|Steps)\b/.exec(t);
      if (mx && KNOWN_MDX_TAGS.has(mx[1])) break;
      paraLines.push(t);
      j += 1;
    }
    blocks.push({
      type: 'prose',
      text: paraLines.join(' '),
      slot: currentSlot,
      line: lineNo,
    });
    i = j;
  }

  return { frontmatter, blocks };
}
