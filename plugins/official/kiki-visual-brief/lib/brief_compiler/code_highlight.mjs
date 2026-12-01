/**
 * Single-pass raw character scanner for syntax highlighting + Shiki/Quarto annotations.
 * Strictly bans chained regex replacement on HTML strings:
 * raw text -> non-overlapping typed tokens -> escapeHtml() called ONCE per token slice.
 */

import { escapeHtml } from './escape.mjs';

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'delete', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for',
  'from', 'function', 'if', 'impl', 'import', 'in', 'interface', 'let', 'match', 'new',
  'nil', 'none', 'None', 'null', 'pass', 'pub', 'raise', 'return', 'select', 'static',
  'struct', 'switch', 'throw', 'true', 'True', 'False', 'try', 'type', 'typeof', 'undefined',
  'use', 'var', 'void', 'where', 'while', 'with', 'yield',
]);

function getCommentPrefix(lang) {
  const l = String(lang || '').toLowerCase();
  if (['py', 'python', 'sh', 'bash', 'zsh', 'yaml', 'yml', 'toml', 'ruby', 'r'].includes(l)) return '#';
  if (['sql'].includes(l)) return '--';
  return '//';
}

/**
 * Strip Shiki diff/highlight directives and Quarto `# <1>` / `// <1>` pins from a raw code line
 * BEFORE syntax tokenization.
 */
export function parseCodeLineMeta(rawLine, lang) {
  let line = String(rawLine ?? '');
  let kind = '';
  let pin = null;

  // Shiki notation markers: // [!code ++], # [!code --], /* [!code highlight] */, etc.
  const diffAddRx = /\s*(?:\/\/|#|\/\*|--)\s*\[!code\s+\+\+\]\s*(?:\*\/)?\s*$/;
  const diffDelRx = /\s*(?:\/\/|#|\/\*|--)\s*\[!code\s+--\]\s*(?:\*\/)?\s*$/;
  const hlRx = /\s*(?:\/\/|#|\/\*|--)\s*\[!code\s+(?:highlight|hl|focus)\]\s*(?:\*\/)?\s*$/;

  if (diffAddRx.test(line)) {
    kind = 'diff-add';
    line = line.replace(diffAddRx, '');
  } else if (diffDelRx.test(line)) {
    kind = 'diff-del';
    line = line.replace(diffDelRx, '');
  } else if (hlRx.test(line)) {
    kind = 'hl';
    line = line.replace(hlRx, '');
  }

  // Quarto numbered callout pin at end of line: // <1> or # <1>
  const pinRx = /\s*(?:\/\/|#|--)\s*<(\d{1,2})>\s*$/;
  const pm = pinRx.exec(line);
  if (pm) {
    pin = Number(pm[1]);
    line = line.replace(pinRx, '');
  }

  return { text: line, kind, pin };
}

/**
 * Scan raw source line into non-overlapping typed tokens in ONE forward pass.
 */
export function tokenizeCodeLine(rawText, lang) {
  const s = String(rawText ?? '');
  const n = s.length;
  const cmtPrefix = getCommentPrefix(lang);
  const tokens = [];
  let i = 0;

  const push = (type, text) => {
    if (!text) return;
    if (tokens.length > 0 && tokens[tokens.length - 1].type === type) {
      tokens[tokens.length - 1].text += text;
    } else {
      tokens.push({ type, text });
    }
  };

  while (i < n) {
    const ch = s[i];

    // 1. Line comment
    if (
      (cmtPrefix === '//' && ch === '/' && s[i + 1] === '/') ||
      (cmtPrefix === '#' && ch === '#') ||
      (cmtPrefix === '--' && ch === '-' && s[i + 1] === '-')
    ) {
      push('cmt', s.slice(i));
      break;
    }

    // 2. Block comment /* ... */
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      push('cmt', s.slice(i, stop));
      i = stop;
      continue;
    }

    // 3. String literal ('...', "...", `...`)
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (s[j] === '\\' && j + 1 < n) {
          j += 2;
          continue;
        }
        if (s[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      push('str', s.slice(i, j));
      i = j;
      continue;
    }

    // 4. Number literal (not preceded by identifier char)
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(s[i - 1]))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB._]/.test(s[j])) j += 1;
      push('num', s.slice(i, j));
      i = j;
      continue;
    }

    // 5. Identifier / keyword
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(s[j])) j += 1;
      const word = s.slice(i, j);
      push(KEYWORDS.has(word) ? 'kw' : 'plain', word);
      i = j;
      continue;
    }

    // 6. Plain character
    push('plain', ch);
    i += 1;
  }

  return tokens;
}

/**
 * Highlight raw code line safely: each raw token slice is HTML-escaped exactly once.
 */
export function highlightCodeLineHtml(rawText, lang) {
  const tokens = tokenizeCodeLine(rawText, lang);
  if (tokens.length === 0) return '&#8203;';
  return tokens
    .map((tok) => {
      const safe = escapeHtml(tok.text);
      if (tok.type === 'plain') return safe;
      return `<span class="vb-tok-${tok.type}">${safe}</span>`;
    })
    .join('');
}
