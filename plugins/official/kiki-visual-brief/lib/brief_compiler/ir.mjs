/**
 * BriefMark IR Normalizer, Schema Validator, and Safe Image Resolver.
 * Accepts both lexed BriefMark AST and legacy v0.3 JSON manifests.
 * Reports fail-fast errors with `line <N> [block:<kind>].<field>: <reason>`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isFiniteNum, normalizeTone, parseStrictNum } from './escape.mjs';
import { resolveBriefThemeRequest } from './themes.mjs';

export class BriefValidationError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'BriefValidationError';
    this.line = detail.line ?? null;
    this.kind = detail.kind ?? null;
    this.field = detail.field ?? null;
  }
}

function fail(line, kind, field, reason) {
  const loc = line ? `line ${line} ` : '';
  throw new BriefValidationError(`${loc}[block:${kind}].${field}: ${reason}`, { line, kind, field });
}

/**
 * Parse a pipe-separated key:value item line:
 * `- label: Foo | value: 94.2% | num: 94.2 | tone: ok | spark: [1, 2, null, 4]`
 */
export function parseKvLine(rawLine) {
  const stripped = rawLine.replace(/^\s*[-*]\s+/, '').trim();
  const parts = splitUnquotedPipes(stripped);
  const out = {};
  const positional = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = findUnquotedColon(trimmed);
    if (colon > 0 && /^[a-zA-Z_][\w-]*$/.test(trimmed.slice(0, colon).trim())) {
      const k = trimmed.slice(0, colon).trim().toLowerCase();
      const v = trimmed.slice(colon + 1).trim();
      out[k] = unquote(v);
    } else {
      positional.push(unquote(trimmed));
    }
  }
  if (positional.length > 0) out._pos = positional;
  return out;
}

function splitUnquotedPipes(s) {
  const res = [];
  let cur = '';
  let q = null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      cur += ch;
      if (ch === q && s[i - 1] !== '\\') q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (ch === '[') {
      depth += 1;
      cur += ch;
    } else if (ch === ']') {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === '|' && depth === 0) {
      res.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  res.push(cur);
  return res;
}

function findUnquotedColon(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === q && s[i - 1] !== '\\') q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
    } else if (ch === ':') {
      return i;
    }
  }
  return -1;
}

function unquote(s) {
  const t = String(s ?? '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseBoolStrict(raw, line, kind, field, defaultVal = false) {
  if (raw === undefined || raw === null || raw === '') return defaultVal;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'true') return true;
    if (s === 'false') return false;
  }
  fail(line, kind, field, `expected boolean, got "${raw}"`);
}

function parseNumArray(raw, line, kind, field) {
  if (Array.isArray(raw)) {
    return raw.map((v, idx) => {
      if (v === null || v === 'null' || v === '') return null;
      if (typeof v === 'boolean') fail(line, kind, `${field}[${idx}]`, 'boolean is not a valid number');
      const n = parseStrictNum(v);
      if (n === null) fail(line, kind, `${field}[${idx}]`, `invalid finite number "${v}"`);
      return n;
    });
  }
  const s = String(raw || '').trim();
  if (!s.startsWith('[') || !s.endsWith(']')) {
    fail(line, kind, field, 'expected array like [1, 2, null, 4]');
  }
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(',').map((tok, idx) => {
    const t = tok.trim();
    if (t === 'null' || t === 'None' || t === '-' || t === '—') return null;
    const n = parseStrictNum(t);
    if (n === null) fail(line, kind, `${field}[${idx}]`, `invalid finite number "${t}"`);
    return n;
  });
}

function parseCoord01(raw, line, kind, field, allowBarePercent = false) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) fail(line, kind, field, 'coordinate must be finite');
    if (allowBarePercent && raw > 1 && raw <= 100) return raw / 100;
    if (raw < 0 || raw > 1) fail(line, kind, field, `coordinate ${raw} out of [0, 1]`);
    return raw;
  }
  const s = String(raw ?? '').trim();
  if (!s) fail(line, kind, field, 'missing coordinate');
  if (s.endsWith('%')) {
    const n = parseStrictNum(s.slice(0, -1));
    if (n === null || n < 0 || n > 100) fail(line, kind, field, `percent coordinate "${s}" out of [0%, 100%]`);
    return n / 100;
  }
  const n = parseStrictNum(s);
  if (n === null) fail(line, kind, field, `invalid coordinate "${s}"`);
  if (allowBarePercent && n > 1 && n <= 100) return n / 100;
  if (n < 0 || n > 1) fail(line, kind, field, `coordinate ${s} out of [0, 1] (append % for 0-100%)`);
  return n;
}

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

const MAX_INLINE_IMAGE_BYTES = 3 * 1024 * 1024;

export function resolveImageSrc(rawSrc, options, line, kind, field) {
  const src = String(rawSrc || '').trim();
  if (!src) fail(line, kind, field, 'missing image src');

  if (src.startsWith('data:image/')) {
    if (src.length > MAX_INLINE_IMAGE_BYTES * 1.4) {
      fail(line, kind, field, 'inline data URI exceeds size budget');
    }
    return src;
  }

  if (/^https?:\/\//i.test(src)) {
    fail(line, kind, field, 'external http(s) image URLs are forbidden in offline briefs; pack local image instead');
  }

  if (!options.allowLocalImages) {
    fail(line, kind, field, 'local filesystem image paths are disabled in sandboxed in-memory mode; use inline data:image/* URI');
  }

  const baseDir = options.baseDir || process.cwd();
  const resolved = path.resolve(baseDir, src);
  if (options.workspaceRoot) {
    const rel = path.relative(path.resolve(options.workspaceRoot), resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      fail(line, kind, field, `image path escapes workspace root: ${src}`);
    }
  }
  if (!fs.existsSync(resolved)) {
    fail(line, kind, field, `image file not found: ${src}`);
  }
  const ext = path.extname(resolved).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) fail(line, kind, field, `unsupported image extension "${ext}"`);
  const buf = fs.readFileSync(resolved);
  if (buf.byteLength > MAX_INLINE_IMAGE_BYTES) {
    fail(line, kind, field, `image file exceeds 3 MiB (${buf.byteLength} bytes); resize first`);
  }
  return `data:${mime};base64,${buf.toString('base64')}`;
}

/**
 * Build typed IR document from lexed BriefMark AST.
 */
export function buildIR(lexed, options = {}) {
  const fm = lexed.frontmatter || {};
  const hasSplitSlots = lexed.blocks.some((b) => b.slot === 'left' || b.slot === 'right');

  // Preliminary layout for normalization (flow default); final layout resolved below
  const prelimRawLayout = String(options.layoutOverride || fm.layout || options.defaultLayout || 'auto').trim().toLowerCase();
  const prelimLayout = prelimRawLayout === 'sheet' ? 'sheet' : (prelimRawLayout === 'compact' ? 'compact' : (hasSplitSlots ? 'sheet' : 'compact'));

  const irBlocks = [];
  for (const raw of lexed.blocks) {
    irBlocks.push(normalizeBlock(raw, options, prelimLayout));
  }

  const baseMeta = {
    title: String(fm.title || 'Visual Brief').trim(),
    subtitle: fm.subtitle ? String(fm.subtitle).trim() : '',
    kicker: fm.kicker ? String(fm.kicker).trim() : '',
    verdict: fm.verdict ? String(fm.verdict).trim() : '',
    date: fm.date ? String(fm.date).trim() : '',
    source: fm.source ? String(fm.source).trim() : '',
    docId: (fm.doc_id ?? fm.docId) ? String(fm.doc_id ?? fm.docId).trim() : '',
    badge: fm.badge ? String(fm.badge).trim() : '',
    footerLeft: (fm.footer_left ?? fm.footerLeft) ? String(fm.footer_left ?? fm.footerLeft).trim() : '',
    footerRight: (fm.footer_right ?? fm.footerRight) ? String(fm.footer_right ?? fm.footerRight).trim() : '',
    mustCover: Array.isArray(fm.must_cover ?? fm.mustCover) ? (fm.must_cover ?? fm.mustCover).map(String) : [],
    completenessProof: (fm.completeness_proof ?? fm.completenessProof) !== undefined && (fm.completeness_proof ?? fm.completenessProof) !== null
      ? String(fm.completeness_proof ?? fm.completenessProof).trim()
      : '',
    strictEpistemic: parseBoolStrict(fm.strict_epistemic ?? fm.strictEpistemic, 1, 'frontmatter', 'strict_epistemic', false),
    epistemic: fm.epistemic !== undefined && fm.epistemic !== null ? fm.epistemic : null,
  };

  const posterBlocks = irBlocks.filter((b) => b.slot !== 'deep-dive');
  const resolved = resolveBriefThemeRequest({
    themeOverride: options.themeOverride,
    variantOverride: options.variantOverride,
    accentHueOverride: options.accentHueOverride,
    layoutOverride: options.layoutOverride,
    docTheme: fm.theme,
    docVariant: fm.variant,
    docAccentHue: fm.accentHue !== undefined ? fm.accentHue : fm.accent_hue,
    docLayout: fm.layout,
    defaultTheme: options.defaultTheme ?? 'auto',
    defaultLayout: options.defaultLayout ?? 'auto',
    posterBlocks,
    meta: baseMeta,
    hasSplitSlots,
    onError: (field, msg) => fail(1, 'frontmatter', field, msg),
  });

  // Sync resolved layout onto normalized flow blocks
  for (const b of irBlocks) {
    if (b.kind === 'flow') b.layout = resolved.layout;
  }

  const meta = {
    ...baseMeta,
    theme: resolved.shell,
    shell: resolved.shell,
    variant: resolved.variant,
    accentHue: resolved.accentHue,
    requestedTheme: resolved.requestedTheme,
    requestedSource: resolved.requestedSource,
    reason: resolved.reason,
    autoDecision: resolved.autoDecision,
    layout: resolved.layout,
    requestedLayout: resolved.requestedLayout,
  };

  return { meta, blocks: irBlocks, resolved };
}

function normalizeBlock(raw, options, layout) {
  const { slot, line } = raw;

  if (raw.type === 'prose' || raw.type === 'heading' || raw.type === 'list') {
    return { ...raw };
  }

  if (raw.type === 'image') {
    const resolvedSrc = resolveImageSrc(raw.src, options, line, 'image', 'src');
    return { kind: 'image', alt: raw.alt, src: resolvedSrc, slot, line };
  }

  if (raw.type === 'gfm_table') {
    return normalizeTableBlock(raw.body, {}, slot, line);
  }

  if (raw.type === 'mdx') {
    return normalizeMdxBlock(raw, slot, line);
  }

  if (raw.type === 'directive') {
    return normalizeDirectiveBlock(raw, slot, line);
  }

  if (raw.type === 'fence') {
    return normalizeFenceBlock(raw, options, layout, slot, line);
  }

  fail(line, raw.type || 'unknown', 'type', 'unsupported AST node');
}

function normalizeMdxBlock(raw, slot, line) {
  const { tag, attrs, body } = raw;
  if (tag === 'Callout') {
    return {
      kind: 'callout',
      tone: normalizeTone(attrs.type || attrs.tone, 'info'),
      placement: 'inline',
      title: attrs.title || '',
      body,
      slot,
      line,
    };
  }
  if (tag === 'Banner') {
    return {
      kind: 'callout',
      tone: normalizeTone(attrs.tone || attrs.type, 'warn'),
      placement: 'banner',
      title: attrs.title || '',
      body,
      slot,
      line,
    };
  }
  if (tag === 'Sidenote') {
    return {
      kind: 'callout',
      tone: normalizeTone(attrs.tone || attrs.type, 'note'),
      placement: 'sidenote',
      title: attrs.title || '旁注',
      body,
      slot,
      line,
    };
  }
  if (tag === 'PullQuote') {
    return {
      kind: 'quote',
      author: attrs.author || '',
      role: attrs.role || '',
      source: attrs.source || '',
      body,
      slot,
      line,
    };
  }
  if (tag === 'HeroFact') {
    if (!attrs.value) fail(line, 'HeroFact', 'value', 'missing required value attribute');
    return {
      kind: 'fact',
      value: attrs.value,
      label: attrs.label || '',
      sub: attrs.sub || '',
      tone: normalizeTone(attrs.tone, 'accent'),
      slot,
      line,
    };
  }
  if (tag === 'ProsCons') {
    return normalizeProsConsBody(body, attrs, slot, line);
  }
  if (tag === 'Steps') {
    return normalizeStepsBody(body, attrs.title || '', slot, line);
  }
  fail(line, tag, 'tag', 'unsupported MDX tag');
}

function normalizeDirectiveBlock(raw, slot, line) {
  const { kind, attrs, body } = raw;
  if (kind === 'quote' || kind === 'pull-quote') {
    return {
      kind: 'quote',
      author: attrs.author || attrs.title || '',
      role: attrs.role || '',
      source: attrs.source || '',
      body,
      slot,
      line,
    };
  }
  if (kind === 'pros-cons') {
    return normalizeProsConsBody(body, attrs, slot, line);
  }
  if (kind === 'steps') {
    return normalizeStepsBody(body, attrs.title || '', slot, line);
  }
  if (kind === 'banner') {
    return {
      kind: 'callout',
      tone: normalizeTone(attrs.tone || attrs.type, 'warn'),
      placement: 'banner',
      title: attrs.title || '',
      body,
      slot,
      line,
    };
  }
  if (kind === 'sidenote') {
    return {
      kind: 'callout',
      tone: normalizeTone(attrs.tone || attrs.type, 'note'),
      placement: 'sidenote',
      title: attrs.title || '旁注',
      body,
      slot,
      line,
    };
  }
  // callout / note / tip / info / warn / danger / verdict
  const tone = kind === 'callout'
    ? normalizeTone(attrs.type || attrs.tone, 'info')
    : normalizeTone(kind, 'info');
  return {
    kind: 'callout',
    tone,
    placement: attrs.placement || 'inline',
    title: attrs.title || '',
    body,
    slot,
    line,
  };
}

function normalizeProsConsBody(body, attrsOrTitle, slot, line) {
  const attrs = typeof attrsOrTitle === 'string' ? { title: attrsOrTitle } : (attrsOrTitle || {});
  const title = attrs.title || '';
  const mode = String(attrs.mode || '').trim().toLowerCase();
  const isEpistemic = mode === 'epistemic' || /实证与未验边界|实证\s*vs\s*未验|已核实真源/.test(title);
  const leftLabel = attrs.left || (isEpistemic ? '[已实测/已核原页]' : '');
  const rightLabel = attrs.right || (isEpistemic ? '[未验假设/Mock]' : '');
  const pros = [];
  const cons = [];
  let verdict = '';
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    if (t.startsWith('+ ')) pros.push(t.slice(2).trim());
    else if (t.startsWith('- ') || t.startsWith('− ')) cons.push(t.slice(2).trim());
    else if (/^verdict\s*:/i.test(t)) verdict = t.replace(/^verdict\s*:/i, '').trim();
  }
  if (pros.length === 0 && cons.length === 0) {
    fail(line, 'pros-cons', 'items', 'must provide at least one "+ ..." or "- ..." line');
  }
  return { kind: 'pros-cons', title, epistemic: isEpistemic, leftLabel, rightLabel, pros, cons, verdict, slot, line };
}

function normalizeStepsBody(body, title, slot, line) {
  const items = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const cleaned = t.replace(/^(?:\d+\.\s+|[-*]\s+)/, '');
    const statusMatch = /^\[(done|active|todo|fail|ok|warn|bad)\]\s*(.*)$/i.exec(cleaned);
    let status = 'todo';
    let text = cleaned;
    if (statusMatch) {
      const s = statusMatch[1].toLowerCase();
      status = s === 'ok' ? 'done' : s === 'bad' ? 'fail' : s;
      text = statusMatch[2].trim();
    }
    items.push({ status, text });
  }
  if (items.length === 0) fail(line, 'steps', 'items', 'must provide at least one step');
  return { kind: 'steps', title, items, slot, line };
}

function normalizeFenceBlock(raw, options, layout, slot, line) {
  const { kind, lang, attrs, body, annotations } = raw;
  const title = attrs.title || '';

  switch (kind) {
    case 'code':
      return {
        kind: 'code',
        lang,
        title,
        linesAttr: attrs.lines || '',
        body,
        annotations: annotations || [],
        slot,
        line,
      };
    case 'terminal':
      return {
        kind: 'terminal',
        title,
        exitCode: attrs.exit !== undefined ? Number(attrs.exit) : null,
        body,
        slot,
        line,
      };
    case 'files':
      return { kind: 'files', title, body, slot, line };
    case 'flow':
      return normalizeFlowBlock(body, attrs, layout, slot, line);
    case 'kpi':
      return normalizeKpiBlock(body, attrs, slot, line);
    case 'fact':
      return normalizeFactBlock(body, attrs, slot, line);
    case 'bars':
      return normalizeBarsBlock(body, attrs, slot, line);
    case 'quota':
      return normalizeQuotaBlock(body, attrs, slot, line);
    case 'dumbbell':
      return normalizeDumbbellBlock(body, attrs, slot, line);
    case 'catbar':
      return normalizeCatbarBlock(body, attrs, slot, line);
    case 'tracker':
      return normalizeTrackerBlock(body, attrs, slot, line);
    case 'compare':
      return normalizeCompareBlock(body, attrs, slot, line);
    case 'layers':
      return normalizeLayersBlock(body, attrs, slot, line);
    case 'funnel':
      return normalizeFunnelBlock(body, attrs, slot, line);
    case 'timeline':
      return normalizeTimelineBlock(body, attrs, slot, line);
    case 'steps':
      return normalizeStepsBody(body, title, slot, line);
    case 'table':
      return normalizeTableBlock(body, attrs, slot, line);
    case 'quote':
      return {
        kind: 'quote',
        author: attrs.author || '',
        role: attrs.role || '',
        source: attrs.source || '',
        body: body.trim(),
        slot,
        line,
      };
    case 'pros-cons':
      return normalizeProsConsBody(body, attrs, slot, line);
    case 'annotated':
      return normalizeAnnotatedBlock(body, attrs, options, slot, line);
    case 'shots':
      return normalizeShotsBlock(body, attrs, options, slot, line);
    case 'quadrant':
      return normalizeQuadrantBlock(body, attrs, slot, line);
    case 'specs':
      return normalizeSpecsBlock(body, attrs, slot, line);
    case 'callout':
    case 'banner':
    case 'sidenote':
      return {
        kind: 'callout',
        tone: normalizeTone(attrs.tone || attrs.type, kind === 'banner' ? 'warn' : kind === 'sidenote' ? 'note' : 'info'),
        placement: kind === 'callout' ? (attrs.placement || 'inline') : kind,
        title,
        body: body.trim(),
        slot,
        line,
      };
    case 'badges':
      return normalizeBadgesBlock(body, attrs, slot, line);
    case 'math':
      return normalizeMathBlock(body, attrs, slot, line);
    default:
      fail(line, kind, 'kind', `unsupported block kind "${kind}"`);
  }
}

function normalizeKpiBlock(body, attrs, slot, line) {
  const items = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const kv = parseKvLine(t);
    const label = kv.label || kv._pos?.[0];
    const value = kv.value ?? kv.val ?? kv._pos?.[1];
    if (!label || value === undefined) fail(line, 'kpi', 'items', `missing label or value in "${t}"`);
    const spark = kv.spark !== undefined ? parseNumArray(kv.spark, line, 'kpi', 'spark') : undefined;
    const downIsGood = parseBoolStrict(kv.down_is_good, line, 'kpi', 'down_is_good', false);
    items.push({
      label,
      value: String(value),
      delta: kv.delta || '',
      tone: normalizeTone(kv.tone, 'neutral'),
      downIsGood,
      chip: parseBoolStrict(kv.chip, line, 'kpi', 'chip', false),
      spark,
    });
  }
  if (items.length === 0) fail(line, 'kpi', 'items', 'at least one KPI item is required');
  const cols = attrs.cols ? Number(attrs.cols) : Math.min(3, items.length);
  return { kind: 'kpi', title: attrs.title || '', cols, items, slot, line };
}

function normalizeFactBlock(body, attrs, slot, line) {
  const data = { value: attrs.value || '', label: attrs.label || '', sub: attrs.sub || '', tone: normalizeTone(attrs.tone, 'accent') };
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const c = t.indexOf(':');
    if (c > 0) {
      const k = t.slice(0, c).trim().toLowerCase();
      const v = unquote(t.slice(c + 1).trim());
      if (k === 'value' || k === 'val') data.value = v;
      else if (k === 'label') data.label = v;
      else if (k === 'sub' || k === 'detail' || k === 'note') data.sub = v;
      else if (k === 'tone') data.tone = normalizeTone(v, 'accent');
    }
  }
  if (!data.value) fail(line, 'fact', 'value', 'missing required value');
  return { kind: 'fact', ...data, slot, line };
}

function normalizeBarsBlock(body, attrs, slot, line) {
  const items = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const kv = parseKvLine(t);
    const label = kv.label || kv._pos?.[0];
    const numRaw = kv.num ?? kv.value ?? kv._pos?.[1];
    const num = parseStrictNum(String(numRaw ?? '').replace(/[%a-zA-Z]+$/, ''));
    if (!label || num === null) fail(line, 'bars', 'items', `invalid label or finite numeric value in "${t}"`);
    items.push({
      label,
      num,
      display: kv.display || (kv.value && kv.num !== undefined ? kv.value : null),
      tone: normalizeTone(kv.tone, 'neutral'),
      highlight: parseBoolStrict(kv.highlight, line, 'bars', 'highlight', false),
    });
  }
  if (items.length === 0) fail(line, 'bars', 'items', 'at least one bar item is required');
  return {
    kind: 'bars',
    title: attrs.title || '',
    unit: attrs.unit || '',
    max: attrs.max !== undefined ? parseStrictNum(attrs.max) : null,
    items,
    slot,
    line,
  };
}

function normalizeQuotaBlock(body, attrs, slot, line) {
  const items = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const kv = parseKvLine(t);
    const label = kv.label || kv._pos?.[0];
    const used = parseStrictNum(kv.used ?? kv.numerator ?? kv.n);
    const limit = parseStrictNum(kv.limit ?? kv.denominator ?? kv.d);
    if (!label || used === null || limit === null) {
      fail(line, 'quota', 'items', `quota row requires label, used, and limit: "${t}"`);
    }
    if (limit < 0) fail(line, 'quota', 'limit', 'limit cannot be negative');
    const warn = kv.warn !== undefined ? parseStrictNum(kv.warn) : (kv.threshold !== undefined ? parseStrictNum(kv.threshold) : null);
    items.push({
      label,
      used,
      limit,
      warn,
      unit: kv.unit || attrs.unit || '',
      warnLabel: kv.warn_label || kv.threshold_label || '',
    });
  }
  if (items.length === 0) fail(line, 'quota', 'items', 'at least one quota row is required');
  return { kind: 'quota', title: attrs.title || '', items, slot, line };
}

function normalizeDumbbellBlock(body, attrs, slot, line) {
  const items = [];
  const defaultDownIsGood = parseBoolStrict(attrs.down_is_good, line, 'dumbbell', 'down_is_good', false);
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const kv = parseKvLine(t);
    const label = kv.label || kv._pos?.[0];
    const before = parseStrictNum(kv.before);
    const after = parseStrictNum(kv.after);
    if (!label || before === null || after === null) {
      fail(line, 'dumbbell', 'items', `dumbbell row requires label, before, and after: "${t}"`);
    }
    items.push({
      label,
      before,
      after,
      unit: kv.unit || attrs.unit || '',
      downIsGood: kv.down_is_good !== undefined
        ? parseBoolStrict(kv.down_is_good, line, 'dumbbell', 'down_is_good', defaultDownIsGood)
        : defaultDownIsGood,
    });
  }
  if (items.length === 0) fail(line, 'dumbbell', 'items', 'at least one dumbbell row is required');
  return {
    kind: 'dumbbell',
    title: attrs.title || '',
    beforeLabel: attrs.before_label || '优化前',
    afterLabel: attrs.after_label || '优化后',
    unit: attrs.unit || '',
    items,
    slot,
    line,
  };
}

function normalizeCatbarBlock(body, attrs, slot, line) {
  const segments = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const kv = parseKvLine(t);
    const label = kv.label || kv._pos?.[0];
    const count = parseStrictNum(kv.count ?? kv.value ?? kv._pos?.[1]);
    if (!label || count === null || count < 0) {
      fail(line, 'catbar', 'segments', `segment requires label and non-negative count: "${t}"`);
    }
    segments.push({ label, count, tone: normalizeTone(kv.tone, 'neutral') });
  }
  if (segments.length === 0) fail(line, 'catbar', 'segments', 'at least one segment is required');
  return { kind: 'catbar', title: attrs.title || '', segments, slot, line };
}

function normalizeTrackerBlock(body, attrs, slot, line) {
  let items = [];
  let summary = attrs.summary || '';
  const validStates = new Set(['ok', 'warn', 'bad', 'miss']);
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    if (/^items\s*:/i.test(t)) {
      const rhs = t.replace(/^items\s*:/i, '').trim().replace(/^\[/, '').replace(/\]$/, '');
      items = rhs.split(/[,\s]+/).filter(Boolean).map((s) => s.trim().toLowerCase());
    } else if (/^summary\s*:/i.test(t)) {
      summary = unquote(t.replace(/^summary\s*:/i, '').trim());
    } else {
      items.push(...t.replace(/^[-*]\s+/, '').split(/[,\s]+/).filter(Boolean).map((s) => s.trim().toLowerCase()));
    }
  }
  if (items.length === 0) fail(line, 'tracker', 'items', 'tracker requires at least one status item');
  items.forEach((st, idx) => {
    if (!validStates.has(st)) fail(line, 'tracker', `items[${idx}]`, `unknown status "${st}" (use ok|warn|bad|miss)`);
  });
  return { kind: 'tracker', title: attrs.title || '', items, summary, slot, line };
}

function normalizeCompareBlock(body, attrs, slot, line) {
  let options = [];
  const rows = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    if (/^options\s*:/i.test(t)) {
      const rhs = t.replace(/^options\s*:/i, '').trim().replace(/^\[/, '').replace(/\]$/, '');
      options = rhs.split(',').map((o) => {
        const s = unquote(o.trim());
        const rec = s.endsWith('*');
        return { label: rec ? s.slice(0, -1).trim() : s, recommended: rec };
      });
      continue;
    }
    const cells = splitUnquotedPipes(t.replace(/^\|\s*/, '').replace(/\s*\|$/, '')).map((c) => c.trim());
    if (cells.length >= 2) {
      if (options.length === 0) {
        options = cells.slice(1).map((o) => {
          const rec = o.endsWith('*');
          return { label: rec ? o.slice(0, -1).trim() : o, recommended: rec };
        });
      } else {
        rows.push({ dimension: cells[0], values: cells.slice(1) });
      }
    }
  }
  if (options.length < 2) fail(line, 'compare', 'options', 'compare requires at least 2 options');
  if (rows.length === 0) fail(line, 'compare', 'rows', 'compare requires at least 1 dimension row');
  for (let r = 0; r < rows.length; r++) {
    if (rows[r].values.length < options.length) {
      fail(line, 'compare', `rows[${r}]`, `expected ${options.length} option values, got ${rows[r].values.length}`);
    }
  }
  return { kind: 'compare', title: attrs.title || '', options, rows, slot, line };
}

function normalizeLayersBlock(body, attrs, slot, line) {
  const layers = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const cleaned = t.replace(/^[-*]\s+/, '');
    const toneMatch = /\{tone=([a-z]+)\}\s*$/i.exec(cleaned);
    const tone = toneMatch ? normalizeTone(toneMatch[1], 'neutral') : 'neutral';
    const noTone = toneMatch ? cleaned.slice(0, toneMatch.index).trim() : cleaned;
    const colon = noTone.indexOf(':');
    if (colon <= 0) fail(line, 'layers', 'layers', `expected "LayerName: Node1, Node2" in "${t}"`);
    const name = noTone.slice(0, colon).trim();
    const nodes = noTone.slice(colon + 1).split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    if (nodes.length === 0) fail(line, 'layers', 'nodes', `layer "${name}" has no nodes`);
    layers.push({ name, nodes, tone });
  }
  if (layers.length === 0) fail(line, 'layers', 'layers', 'at least one layer is required');
  return { kind: 'layers', title: attrs.title || '', layers, slot, line };
}

function normalizeFunnelBlock(body, attrs, slot, line) {
  const stages = [];
  const rateMode = (attrs.mode || attrs.rate_mode || 'of_first').toLowerCase();
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const kv = parseKvLine(t);
    const label = kv.label || kv._pos?.[0];
    const count = parseStrictNum(kv.count ?? kv.value ?? kv._pos?.[1]);
    if (!label || count === null || count < 0) {
      fail(line, 'funnel', 'stages', `stage requires label and non-negative count: "${t}"`);
    }
    stages.push({ label, count, tone: normalizeTone(kv.tone, 'accent') });
  }
  if (stages.length === 0) fail(line, 'funnel', 'stages', 'at least one stage is required');
  if (stages[0].count <= 0) fail(line, 'funnel', 'stages[0].count', 'first stage count must be > 0');
  return { kind: 'funnel', title: attrs.title || '', rateMode, stages, slot, line };
}

function normalizeTimelineBlock(body, attrs, slot, line) {
  const items = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const kv = parseKvLine(t);
    const title = kv.title || kv._pos?.[0];
    if (!title) fail(line, 'timeline', 'items', `missing title in "${t}"`);
    items.push({
      time: kv.time || '',
      title,
      detail: kv.detail || kv.desc || '',
      tone: normalizeTone(kv.tone, 'neutral'),
    });
  }
  if (items.length === 0) fail(line, 'timeline', 'items', 'at least one timeline item is required');
  return { kind: 'timeline', title: attrs.title || '', items, slot, line };
}

function normalizeTableBlock(body, attrs, slot, line) {
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
  const heatCols = new Set();
  const barCols = new Set();
  let tableStart = 0;

  // Optional header option lines inside ```table fence
  while (tableStart < lines.length && !lines[tableStart].includes('|')) {
    const mHeat = /^heat\s*:\s*\[([^\]]*)\]/i.exec(lines[tableStart]);
    if (mHeat) mHeat[1].split(',').forEach((c) => heatCols.add(c.trim()));
    const mBar = /^zero_bar\s*:\s*\[([^\]]*)\]/i.exec(lines[tableStart]);
    if (mBar) mBar[1].split(',').forEach((c) => barCols.add(c.trim()));
    tableStart += 1;
  }

  if (attrs.heat) attrs.heat.split(',').forEach((c) => heatCols.add(c.trim()));
  if (attrs.zero_bar) attrs.zero_bar.split(',').forEach((c) => barCols.add(c.trim()));

  const tblLines = lines.slice(tableStart);
  if (tblLines.length < 2) fail(line, 'table', 'rows', 'table requires header and at least one row');

  const splitRow = (r) => r.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const headers = splitRow(tblLines[0]);
  let dataStart = 1;
  if (/^:?-{2,}:?$/.test(splitRow(tblLines[1])[0] || '')) dataStart = 2;

  const rows = tblLines.slice(dataStart).map((r) => splitRow(r));
  return {
    kind: 'table',
    title: attrs.title || '',
    headers,
    rows,
    heatCols: [...heatCols],
    barCols: [...barCols],
    slot,
    line,
  };
}

function normalizeFlowBlock(body, attrs, layout, slot, line) {
  const nodes = new Map();
  const edges = [];

  const ensureNode = (rawSpec) => {
    const toneM = /\{tone=([a-z]+)\}\s*$/i.exec(rawSpec);
    const tone = toneM ? normalizeTone(toneM[1], 'neutral') : null;
    const clean = (toneM ? rawSpec.slice(0, toneM.index) : rawSpec).trim();
    const inner = clean.startsWith('[') && clean.endsWith(']') ? clean.slice(1, -1).trim() : clean;
    const colon = inner.indexOf(':');
    let id = inner;
    let label = inner;
    let sub = '';
    if (colon > 0) {
      id = inner.slice(0, colon).trim();
      const rhs = inner.slice(colon + 1).trim();
      const pipe = rhs.indexOf('|');
      if (pipe > 0) {
        label = rhs.slice(0, pipe).trim();
        sub = rhs.slice(pipe + 1).trim();
      } else {
        label = rhs;
      }
    }
    const existing = nodes.get(id);
    if (!existing) {
      nodes.set(id, { id, label, sub, tone: tone || 'neutral' });
    } else {
      if (colon > 0) {
        existing.label = label;
        if (sub) existing.sub = sub;
      }
      if (tone) existing.tone = tone;
    }
    return id;
  };

  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t || t.startsWith('#') || t.startsWith('//')) continue;
    // Match solid (--label--> or -->) or dashed (-.label.-> or -.->)
    const edgeRx = /^(.+?)\s*(?:--([^-]*)-->|-\.([^.]*)\.->|-->|-\.->)\s*(.+)$/;
    const m = edgeRx.exec(t);
    if (m) {
      const from = ensureNode(m[1].trim());
      const dashed = m[3] !== undefined || t.includes('-.->');
      const label = (m[2] ?? m[3] ?? '').trim();
      const to = ensureNode(m[4].trim());
      edges.push({ from, to, label, dashed });
    } else if (t.startsWith('[')) {
      ensureNode(t);
    }
  }

  if (nodes.size === 0) fail(line, 'flow', 'nodes', 'flow diagram requires at least one node');
  return {
    kind: 'flow',
    title: attrs.title || '',
    dir: (attrs.dir || 'LR').toUpperCase() === 'TB' ? 'TB' : 'LR',
    nodes: [...nodes.values()],
    edges,
    slot,
    layout,
    line,
  };
}

function normalizeAnnotatedBlock(body, attrs, options, slot, line) {
  const src = resolveImageSrc(attrs.src, options, line, 'annotated', 'src');
  const pins = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const kv = parseKvLine(t);
    const u = parseCoord01(kv.x ?? kv.u, line, 'annotated', `pins[${pins.length}].x`);
    const v = parseCoord01(kv.y ?? kv.v, line, 'annotated', `pins[${pins.length}].y`);
    const label = kv.label || kv._pos?.[0] || `点 ${pins.length + 1}`;
    pins.push({ u, v, label, detail: kv.detail || kv.note || '' });
  }
  return {
    kind: 'annotated',
    src,
    caption: attrs.caption || attrs.title || '',
    pins,
    slot,
    line,
  };
}

function normalizeShotsBlock(body, attrs, options, slot, line) {
  const items = [];
  let caption = attrs.caption || '';
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    if (/^caption\s*:/i.test(t)) {
      caption = unquote(t.replace(/^caption\s*:/i, '').trim());
      continue;
    }
    const kv = parseKvLine(t);
    const src = resolveImageSrc(kv.src, options, line, 'shots', `items[${items.length}].src`);
    items.push({
      label: kv.label || `图 ${items.length + 1}`,
      src,
      tone: normalizeTone(kv.tone, 'neutral'),
    });
  }
  if (items.length === 0) fail(line, 'shots', 'items', 'at least one shot item is required');
  return { kind: 'shots', title: attrs.title || '', items, caption, slot, line };
}

function normalizeQuadrantBlock(body, attrs, slot, line) {
  const labels = {
    tl: { text: '高收益 / 低成本', tone: 'ok' },
    tr: { text: '战略投入', tone: 'accent' },
    bl: { text: '常规维护', tone: 'neutral' },
    br: { text: '避坑区', tone: 'bad' },
  };
  const items = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t || /^items\s*:/i.test(t)) continue;
    const qMatch = /^(tl|tr|bl|br)\s*:\s*(.+)$/i.exec(t);
    if (qMatch) {
      const qk = qMatch[1].toLowerCase();
      const kv = parseKvLine(qMatch[2]);
      labels[qk] = {
        text: kv._pos?.[0] || kv.label || qMatch[2].trim(),
        tone: normalizeTone(kv.tone, labels[qk].tone),
      };
      continue;
    }
    const kv = parseKvLine(t);
    const name = kv.name || kv.label || kv._pos?.[0];
    if (!name) continue;
    const x = parseCoord01(kv.x, line, 'quadrant', `items[${items.length}].x`, true);
    const y = parseCoord01(kv.y, line, 'quadrant', `items[${items.length}].y`, true);
    items.push({ name, x, y, tone: normalizeTone(kv.tone, 'accent') });
  }
  return {
    kind: 'quadrant',
    title: attrs.title || '',
    xAxis: attrs.x || 'X 轴',
    yAxis: attrs.y || 'Y 轴',
    labels,
    items,
    slot,
    line,
  };
}

function normalizeSpecsBlock(body, attrs, slot, line) {
  const items = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const kv = parseKvLine(t);
    const key = kv.key || kv.label || kv._pos?.[0];
    const val = kv.val ?? kv.value ?? kv._pos?.[1];
    if (!key || val === undefined) fail(line, 'specs', 'items', `spec row requires key and val: "${t}"`);
    items.push({
      key,
      val: String(val),
      unit: kv.unit || '',
      tag: kv.tag || '',
      note: kv.note || '',
      mono: parseBoolStrict(kv.mono, line, 'specs', 'mono', false),
    });
  }
  if (items.length === 0) fail(line, 'specs', 'items', 'at least one spec item is required');
  return {
    kind: 'specs',
    title: attrs.title || '',
    cols: attrs.cols ? Number(attrs.cols) : 2,
    items,
    slot,
    line,
  };
}

function normalizeBadgesBlock(body, attrs, slot, line) {
  const items = [];
  for (const rawLine of body.split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    const m = /^\[([a-z]+)\]\s*(.+)$/i.exec(t.replace(/^[-*]\s+/, ''));
    if (m) {
      items.push({ tone: normalizeTone(m[1], 'neutral'), text: m[2].trim() });
    } else {
      items.push({ tone: 'neutral', text: t.replace(/^[-*]\s+/, '') });
    }
  }
  if (items.length === 0) fail(line, 'badges', 'items', 'at least one badge is required');
  return { kind: 'badges', title: attrs.title || '', items, slot, line };
}

function normalizeMathBlock(body, attrs, slot, line) {
  const parts = body.split(/\n\s*---\s*\n/);
  const expr = (parts[0] || '').trim();
  const legend = (parts.slice(1).join('\n') || '').trim();
  if (!expr) fail(line, 'math', 'expr', 'math block requires an expression');
  return {
    kind: 'math',
    label: attrs.kind || attrs.title || '公式',
    num: attrs.num || '',
    expr,
    legend,
    slot,
    line,
  };
}

/**
 * Backward-compatibility adapter: convert legacy v0.3 JSON manifest into BriefMark IR.
 */
export function buildIRFromLegacyJson(manifest, options = {}) {
  if (!manifest || typeof manifest !== 'object') {
    fail(1, 'manifest', 'root', 'expected JSON object');
  }
  const blocks = (manifest.blocks || []).map((b, idx) => {
    const line = idx + 1;
    if (b.kind === 'kpi_grid') {
      return {
        kind: 'kpi',
        title: b.title || '',
        cols: b.columns || Math.min(3, (b.items || []).length || 1),
        items: (b.items || []).map((it) => ({
          label: it.label,
          value: String(it.value),
          delta: it.delta?.display || (it.delta?.value !== undefined ? String(it.delta.value) : ''),
          tone: normalizeTone(it.tone, 'neutral'),
          downIsGood: Boolean(it.delta?.down_is_good),
          chip: Boolean(it.delta?.chip),
          spark: it.sparkline,
        })),
        slot: 'main',
        line,
      };
    }
    if (b.kind === 'bar_list') {
      return {
        kind: 'bars',
        title: b.title || '',
        unit: b.unit || '',
        max: null,
        items: (b.items || []).map((it) => ({
          label: it.label,
          num: it.value,
          display: it.display || null,
          tone: normalizeTone(it.tone, 'neutral'),
          highlight: Boolean(it.highlight),
        })),
        slot: 'main',
        line,
      };
    }
    if (b.kind === 'threshold_progress') {
      return {
        kind: 'quota',
        title: b.title || '',
        items: (b.items || []).map((it) => ({
          label: it.label,
          used: it.numerator,
          limit: it.denominator,
          warn: isFiniteNum(it.threshold) ? it.threshold * it.denominator : null,
          unit: it.unit || '',
          warnLabel: it.threshold_label || '',
        })),
        slot: 'main',
        line,
      };
    }
    if (b.kind === 'dumbbell') {
      return {
        kind: 'dumbbell',
        title: b.title || '',
        beforeLabel: b.before_label || '优化前',
        afterLabel: b.after_label || '优化后',
        unit: b.unit || '',
        items: (b.items || []).map((it) => ({
          label: it.label,
          before: it.before,
          after: it.after,
          unit: it.unit || b.unit || '',
          downIsGood: Boolean(b.down_is_good),
        })),
        slot: 'main',
        line,
      };
    }
    if (b.kind === 'category_bar') {
      return {
        kind: 'catbar',
        title: b.title || '',
        segments: (b.segments || []).map((s) => ({
          label: s.label,
          count: s.count,
          tone: normalizeTone(s.tone, 'neutral'),
        })),
        slot: 'main',
        line,
      };
    }
    if (b.kind === 'status_tracker') {
      return {
        kind: 'tracker',
        title: b.title || '',
        items: (b.items || []).map((x) => (typeof x === 'string' ? x : x.status)),
        summary: b.summary || '',
        slot: 'main',
        line,
      };
    }
    if (b.kind === 'compare_matrix') {
      return {
        kind: 'compare',
        title: b.title || '',
        options: (b.options || []).map((o) => ({ label: o.label, recommended: Boolean(o.recommended) })),
        rows: (b.rows || []).map((r) => ({
          dimension: r.dimension,
          values: (b.options || []).map((o) => String(r.values?.[o.key] ?? '—')),
        })),
        slot: 'main',
        line,
      };
    }
    if (b.kind === 'layer_stack') {
      return {
        kind: 'layers',
        title: b.title || '',
        layers: (b.layers || []).map((l) => ({
          name: l.name,
          nodes: l.nodes || [],
          tone: normalizeTone(l.tone, 'neutral'),
        })),
        slot: 'main',
        line,
      };
    }
    if (b.kind === 'stage_funnel') {
      return {
        kind: 'funnel',
        title: b.title || '',
        rateMode: b.rate_mode || 'of_first',
        stages: (b.stages || []).map((s) => ({
          label: s.label,
          count: s.count,
          tone: normalizeTone(s.tone, 'accent'),
        })),
        slot: 'main',
        line,
      };
    }
    if (b.kind === 'timeline') {
      return {
        kind: 'timeline',
        title: b.title || '',
        items: (b.items || []).map((it) => ({
          time: it.time || '',
          title: it.title,
          detail: it.detail || '',
          tone: it.key ? 'accent' : 'neutral',
        })),
        slot: 'main',
        line,
      };
    }
    if (b.kind === 'data_table') {
      const cols = b.columns || [];
      return {
        kind: 'table',
        title: b.title || '',
        headers: cols.map((c) => c.label),
        rows: (b.rows || []).map((r) => cols.map((c) => {
          const cell = r[c.key];
          if (cell === null || cell === undefined) return 'null';
          if (typeof cell === 'object') return cell.display ?? String(cell.value ?? 'null');
          return String(cell);
        })),
        heatCols: cols.filter((c) => c.viz === 'heat').map((c) => c.label),
        barCols: cols.filter((c) => c.viz === 'bar').map((c) => c.label),
        slot: 'main',
        line,
      };
    }
    fail(line, b.kind || 'unknown', 'kind', `unsupported legacy JSON block kind "${b.kind}"`);
  });

  const baseMeta = {
    title: manifest.title || 'Visual Brief',
    subtitle: manifest.subtitle || '',
    kicker: manifest.kicker || '',
    verdict: manifest.verdict || '',
    date: manifest.date || '',
    source: manifest.source || '',
    docId: manifest.doc_id || '',
    badge: manifest.badge || '',
    footerLeft: manifest.footer_left || '',
    footerRight: manifest.footer_right || '',
    mustCover: Array.isArray(manifest.must_cover) ? manifest.must_cover.map(String) : [],
    completenessProof: (manifest.completeness_proof ?? manifest.completenessProof) !== undefined && (manifest.completeness_proof ?? manifest.completenessProof) !== null
      ? String(manifest.completeness_proof ?? manifest.completenessProof).trim()
      : '',
    strictEpistemic: parseBoolStrict(manifest.strict_epistemic ?? manifest.strictEpistemic, 1, 'manifest', 'strict_epistemic', false),
    epistemic: manifest.epistemic !== undefined && manifest.epistemic !== null ? manifest.epistemic : null,
  };

  const resolved = resolveBriefThemeRequest({
    themeOverride: options.themeOverride,
    variantOverride: options.variantOverride,
    accentHueOverride: options.accentHueOverride,
    layoutOverride: options.layoutOverride,
    docTheme: manifest.theme,
    docVariant: manifest.variant,
    docAccentHue: manifest.accentHue !== undefined ? manifest.accentHue : manifest.accent_hue,
    docLayout: manifest.layout || 'compact',
    defaultTheme: options.defaultTheme ?? 'auto',
    defaultLayout: options.defaultLayout ?? 'compact',
    posterBlocks: blocks,
    meta: baseMeta,
    hasSplitSlots: false,
    onError: (field, msg) => fail(1, 'manifest', field, msg),
  });

  return {
    meta: {
      ...baseMeta,
      theme: resolved.shell,
      shell: resolved.shell,
      variant: resolved.variant,
      accentHue: resolved.accentHue,
      requestedTheme: resolved.requestedTheme,
      requestedSource: resolved.requestedSource,
      reason: resolved.reason,
      autoDecision: resolved.autoDecision,
      layout: resolved.layout,
      requestedLayout: resolved.requestedLayout,
    },
    blocks,
    resolved,
  };
}
