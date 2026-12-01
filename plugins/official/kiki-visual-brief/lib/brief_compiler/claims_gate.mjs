/**
 * Deterministic Normalized-IR Claim Verification Gates (`kiki-visual-brief` v0.4.3).
 * Runs after BriefMark MDX and legacy JSON normalization, before rendering, so
 * `brief_compile`, Studio preview, `brief_cli`, and `brief_render` enforce identical rules:
 * 1. Precision-aware proportion-percentage math gate (`a/b` paired with `p%`).
 * 2. Unverified scarcity / exclusivity claim gate (`completeness_proof` + `strict_epistemic`).
 */

import { BriefValidationError } from './ir.mjs';

const NUM_TOKEN = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?';
const PCT_TOKEN = '\\d+(?:\\.\\d+)?';

const RATIO_BEFORE_PCT_RX = new RegExp(
  `(?<![0-9A-Za-z_/.+-])(${NUM_TOKEN})\\s*([/÷])\\s*(${NUM_TOKEN})(?![0-9A-Za-z_/.])` +
  `(?:` +
    `\\s*(?:[例片项次条支人个题页家台份组篇]\\s*)?[（(]\\s*(?:约|占|即|为|共|=|≈|~)?\\s*(${PCT_TOKEN})\\s*[%％](?:\\s*[,，·][^()（）]{0,20})?\\s*[)）]` +
    `|` +
    `\\s*(?:==|=|≈|->|→|·|•|占|即|为)\\s*(${PCT_TOKEN})\\s*[%％]` +
  `)`,
  'g'
);

const PCT_BEFORE_RATIO_RX = new RegExp(
  `(?<![0-9A-Za-z_.+-])(${PCT_TOKEN})\\s*[%％]\\s*[（(]\\s*(?:共|即|=|n\\s*=\\s*)?(${NUM_TOKEN})\\s*([/÷])\\s*(${NUM_TOKEN})(?![0-9A-Za-z_/.])\\s*(?:[例片项次条支人个题页家台份组篇]|cases|items|runs)?\\s*[)）]`,
  'gi'
);

const SCARCITY_RULES = [
  { id: 'one_page_only', rx: /仅\s*[1一]\s*页|只有第?\s*[1一]\s*页|仅此\s*[1一]\s*页/, impliesIncomplete: true },
  { id: 'fragment_only', rx: /残卷/, impliesIncomplete: true },
  { id: 'unfound_full_version', rx: /求完整版未果|都在求完整版/, impliesIncomplete: true },
  { id: 'global_exclusivity', rx: /全网唯一|全网仅有?|全网只有/, impliesIncomplete: false },
  { id: 'zero_collision', rx: /(?:零|0\s*)撞车/, impliesIncomplete: false },
];

const PROOF_MULTIPAGE_RX = /(?:共|完整|全套|实抓|已核)\s*(?:[2-9]\d*|[1-9]\d+)\s*页|page_0?[2-9]|page_[1-9]\d|pages?\s*1\s*[-–~]\s*(?:[2-9]\d*|[1-9]\d+)|完整版已|原帖[^，。；;]{0,16}完整|自评[^，。；;]{0,16}完整/i;
const PROOF_NO_WEIBO_RX = /0\s*条微博|微博\s*0|无微博命中|未检索微博/;

const PLACEHOLDER_PROOF_RX = /^(?:true|false|yes|no|ok|done|verified|verified_completeness|checked|pass|n\/a|none|null)$/i;

/**
 * Remove inline code spans (`...` / ``...``) while replacing them with a neutral
 * token separator so adjacent text on either side never fuses into a false pair.
 */
function stripInlineCodeSpans(text) {
  const input = String(text ?? '');
  if (!input.includes('`')) return input;
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input[i] === '`') {
      let len = 1;
      while (input[i + len] === '`') len += 1;
      const needle = '`'.repeat(len);
      let close = -1;
      let searchFrom = i + len;
      while (searchFrom < input.length) {
        const hit = input.indexOf(needle, searchFrom);
        if (hit === -1) break;
        const beforeTick = hit > 0 && input[hit - 1] === '`';
        const afterTick = input[hit + len] === '`';
        if (!beforeTick && !afterTick) {
          close = hit;
          break;
        }
        searchFrom = hit + 1;
      }
      if (close > i + len) {
        out += ' # ';
        i = close + len;
        continue;
      }
      out += needle;
      i += len;
      continue;
    }
    out += input[i];
    i += 1;
  }
  return out;
}

/**
 * Strip URLs, file paths, 3-part slash dates, and well-known non-proportion ratios
 * (24/7, 7/24, 16/9, 16/10) before matching proportion-percentage pairs.
 */
function sanitizeForProportionScan(rawText) {
  let s = stripInlineCodeSpans(rawText);
  // Unwrap bold & numeric-italic emphasis markers so "**16/30** (56.7%)" and "*16/30* (56.7%)" are checked identically
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/(?<!\*)\*(\d[^*]{0,32})\*(?!\*)/g, '$1');
  // URLs
  s = s.replace(/\b(?:https?:\/\/|www\.|mailto:)[^\s<>()（）"']+/gi, ' # ');
  // Windows absolute paths (e.g. D:/projects/... or C:\workspace\...)
  s = s.replace(/\b[A-Za-z]:[\\/][^\s,，。；;()（）"']+/g, ' # ');
  // Dot-relative paths (./foo/bar, ../foo/bar)
  s = s.replace(/(?<![0-9A-Za-z_])\.{1,2}\/[^\s,，。；;()（）"']+/g, ' # ');
  // Multi-segment file paths with non-numeric extension (requires >=1 ASCII letter so 16/30.5 is never stripped!)
  s = s.replace(/\b[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,8}\b/g, ' # ');
  // 3-part slash dates (2026/12/01, 12/01/2026)
  s = s.replace(/(?<![0-9A-Za-z_/.])\d{1,4}\s*\/\s*\d{1,2}\s*\/\s*\d{1,4}(?![0-9A-Za-z_/.])/g, ' # ');
  // Common non-proportion ratios (24/7, 7/24, 16/9, 16/10)
  s = s.replace(/(?<![0-9A-Za-z_/.])(?:24\s*\/\s*7|7\s*\/\s*24|16\s*\/\s*9|16\s*\/\s*10)(?![0-9A-Za-z_/.])/g, ' # ');
  return s;
}

function isLeadingZeroIntToken(raw) {
  return /^0\d+$/.test(raw);
}

function parseNumToken(raw) {
  return Number(String(raw).replace(/,/g, ''));
}

function checkProportionAssertion(rawA, rawB, rawPct, meta) {
  if (isLeadingZeroIntToken(rawA) || isLeadingZeroIntToken(rawB)) return;
  const a = parseNumToken(rawA);
  const b = parseNumToken(rawB);
  const written = Number(rawPct);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(written)) return;

  if (b === 0) {
    throw new BriefValidationError(
      `line ${meta.line} [block:${meta.blockKind}].${meta.field}: proportion denominator is zero (${rawA}/${rawB} paired with ${rawPct}%)`,
      { line: meta.line, kind: 'proportion_zero_denominator', field: meta.field }
    );
  }

  const dotIdx = rawPct.indexOf('.');
  const decimals = dotIdx === -1 ? 0 : rawPct.length - dotIdx - 1;
  const exact = (a / b) * 100;
  const halfUlp = 0.5 * Math.pow(10, -decimals);
  if (Math.abs(written - exact) > halfUlp + 1e-9) {
    const expected = exact.toFixed(decimals);
    throw new BriefValidationError(
      `line ${meta.line} [block:${meta.blockKind}].${meta.field}: proportion math mismatch — ${rawA}/${rawB} = ${expected}%, got ${rawPct}%`,
      { line: meta.line, kind: 'proportion_math_mismatch', field: meta.field }
    );
  }
}

function scanProportionPairs(text, meta) {
  const clean = sanitizeForProportionScan(text);
  if ((!clean.includes('%') && !clean.includes('％')) || (!clean.includes('/') && !clean.includes('÷'))) return;

  RATIO_BEFORE_PCT_RX.lastIndex = 0;
  let m;
  while ((m = RATIO_BEFORE_PCT_RX.exec(clean)) !== null) {
    const rawA = m[1];
    const rawB = m[3];
    const rawPct = m[4] ?? m[5];
    checkProportionAssertion(rawA, rawB, rawPct, meta);
  }

  PCT_BEFORE_RATIO_RX.lastIndex = 0;
  while ((m = PCT_BEFORE_RATIO_RX.exec(clean)) !== null) {
    const rawPct = m[1];
    const rawA = m[2];
    const rawB = m[4];
    checkProportionAssertion(rawA, rawB, rawPct, meta);
  }
}

export function hasSubstantiveCompletenessProof(proof) {
  const trimmed = String(proof || '').trim();
  if (trimmed.length < 8) return false;
  if (PLACEHOLDER_PROOF_RX.test(trimmed)) return false;
  return true;
}

function proofContradictsClaim(rule, phrase, proof) {
  const trimmed = String(proof || '').trim();
  if (!trimmed) return false;
  if (rule.impliesIncomplete && PROOF_MULTIPAGE_RX.test(trimmed)) return true;
  if (rule.id === 'unfound_full_version' && PROOF_NO_WEIBO_RX.test(trimmed)) return true;
  if (phrase && /仅\s*[1一]\s*页|只有第?\s*[1一]\s*页|残卷/.test(phrase) && PROOF_MULTIPAGE_RX.test(trimmed)) return true;
  return false;
}

function buildSnippet(text, index, matchLen) {
  const start = Math.max(0, index - 16);
  const end = Math.min(text.length, index + matchLen + 24);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

/**
 * Collect normalized visible text entries from meta + non-code IR blocks.
 */
function collectVisibleEntries(ir) {
  const entries = [];
  const push = (text, { line = 1, blockKind = 'meta', field = 'text', slot = 'main', checkMath = true } = {}) => {
    const s = String(text ?? '').trim();
    if (!s) return;
    entries.push({ text: s, line, blockKind, field, slot, checkMath });
  };

  const m = ir.meta || {};
  push(m.title, { field: 'meta.title' });
  push(m.subtitle, { field: 'meta.subtitle' });
  push(m.kicker, { field: 'meta.kicker' });
  push(m.verdict, { field: 'meta.verdict' });
  push(m.badge, { field: 'meta.badge' });
  push(m.footerLeft, { field: 'meta.footer_left' });
  push(m.footerRight, { field: 'meta.footer_right' });

  for (const b of ir.blocks || []) {
    const kind = b.kind || b.type || 'unknown';
    const line = b.line || 1;
    const slot = b.slot || 'main';
    const base = { line, blockKind: kind, slot };

    if (kind === 'code' || kind === 'terminal' || kind === 'files' || kind === 'math') {
      continue;
    }

    if (kind === 'prose' || kind === 'heading') {
      push(b.text, { ...base, field: `${kind}.text` });
    } else if (kind === 'list') {
      (b.items || []).forEach((it, idx) => push(it, { ...base, field: `list.items[${idx}]` }));
    } else if (kind === 'kpi') {
      push(b.title, { ...base, field: 'kpi.title' });
      (b.items || []).forEach((it, idx) => {
        push(it.label, { ...base, field: `kpi.items[${idx}].label` });
        push(it.value, { ...base, field: `kpi.items[${idx}].value` });
        push(it.delta, { ...base, field: `kpi.items[${idx}].delta` });
      });
    } else if (kind === 'fact') {
      push(b.value, { ...base, field: 'fact.value' });
      push(b.label, { ...base, field: 'fact.label' });
      push(b.sub, { ...base, field: 'fact.sub' });
    } else if (kind === 'bars') {
      push(b.title, { ...base, field: 'bars.title' });
      (b.items || []).forEach((it, idx) => {
        push(it.label, { ...base, field: `bars.items[${idx}].label` });
        push(it.display, { ...base, field: `bars.items[${idx}].display` });
      });
    } else if (kind === 'quota') {
      push(b.title, { ...base, field: 'quota.title' });
      (b.items || []).forEach((it, idx) => {
        push(it.label, { ...base, field: `quota.items[${idx}].label` });
        push(it.warnLabel, { ...base, field: `quota.items[${idx}].warn_label` });
      });
    } else if (kind === 'dumbbell') {
      push(b.title, { ...base, field: 'dumbbell.title' });
      push(b.beforeLabel, { ...base, field: 'dumbbell.before_label' });
      push(b.afterLabel, { ...base, field: 'dumbbell.after_label' });
      (b.items || []).forEach((it, idx) => push(it.label, { ...base, field: `dumbbell.items[${idx}].label` }));
    } else if (kind === 'catbar') {
      push(b.title, { ...base, field: 'catbar.title' });
      (b.segments || []).forEach((seg, idx) => push(seg.label, { ...base, field: `catbar.segments[${idx}].label` }));
    } else if (kind === 'tracker') {
      push(b.title, { ...base, field: 'tracker.title' });
      push(b.summary, { ...base, field: 'tracker.summary' });
    } else if (kind === 'compare') {
      push(b.title, { ...base, field: 'compare.title' });
      (b.options || []).forEach((opt, idx) => push(opt.label, { ...base, field: `compare.options[${idx}].label` }));
      (b.rows || []).forEach((row, rIdx) => {
        push(row.dimension, { ...base, field: `compare.rows[${rIdx}].dimension` });
        (row.values || []).forEach((val, cIdx) => push(val, { ...base, field: `compare.rows[${rIdx}].values[${cIdx}]` }));
      });
    } else if (kind === 'layers') {
      push(b.title, { ...base, field: 'layers.title' });
      (b.layers || []).forEach((l, lIdx) => {
        push(l.name, { ...base, field: `layers.layers[${lIdx}].name` });
        (l.nodes || []).forEach((n, nIdx) => push(n, { ...base, field: `layers.layers[${lIdx}].nodes[${nIdx}]` }));
      });
    } else if (kind === 'funnel') {
      push(b.title, { ...base, field: 'funnel.title' });
      (b.stages || []).forEach((st, idx) => push(st.label, { ...base, field: `funnel.stages[${idx}].label` }));
    } else if (kind === 'timeline') {
      push(b.title, { ...base, field: 'timeline.title' });
      (b.items || []).forEach((it, idx) => {
        push(it.time, { ...base, field: `timeline.items[${idx}].time` });
        push(it.title, { ...base, field: `timeline.items[${idx}].title` });
        push(it.detail, { ...base, field: `timeline.items[${idx}].detail` });
      });
    } else if (kind === 'steps') {
      push(b.title, { ...base, field: 'steps.title' });
      (b.items || []).forEach((it, idx) => push(it.text, { ...base, field: `steps.items[${idx}].text` }));
    } else if (kind === 'table') {
      push(b.title, { ...base, field: 'table.title' });
      (b.headers || []).forEach((h, idx) => push(h, { ...base, field: `table.headers[${idx}]` }));
      (b.rows || []).forEach((row, rIdx) => {
        (row || []).forEach((cell, cIdx) => push(cell, { ...base, field: `table.rows[${rIdx}][${cIdx}]` }));
      });
    } else if (kind === 'pros-cons') {
      push(b.title, { ...base, field: 'pros-cons.title' });
      push(b.leftLabel, { ...base, field: 'pros-cons.left' });
      push(b.rightLabel, { ...base, field: 'pros-cons.right' });
      (b.pros || []).forEach((p, idx) => push(p, { ...base, field: `pros-cons.pros[${idx}]` }));
      (b.cons || []).forEach((c, idx) => push(c, { ...base, field: `pros-cons.cons[${idx}]` }));
      push(b.verdict, { ...base, field: 'pros-cons.verdict' });
    } else if (kind === 'annotated') {
      push(b.caption, { ...base, field: 'annotated.caption' });
      (b.pins || []).forEach((p, idx) => {
        push(p.label, { ...base, field: `annotated.pins[${idx}].label` });
        push(p.detail, { ...base, field: `annotated.pins[${idx}].detail` });
      });
    } else if (kind === 'shots') {
      push(b.title, { ...base, field: 'shots.title' });
      push(b.caption, { ...base, field: 'shots.caption' });
      (b.items || []).forEach((it, idx) => push(it.label, { ...base, field: `shots.items[${idx}].label` }));
    } else if (kind === 'quadrant') {
      push(b.title, { ...base, field: 'quadrant.title' });
      push(b.xAxis, { ...base, field: 'quadrant.x' });
      push(b.yAxis, { ...base, field: 'quadrant.y' });
      (b.items || []).forEach((it, idx) => push(it.name, { ...base, field: `quadrant.items[${idx}].name` }));
    } else if (kind === 'specs') {
      push(b.title, { ...base, field: 'specs.title' });
      (b.items || []).forEach((it, idx) => {
        push(it.key, { ...base, field: `specs.items[${idx}].key` });
        push(it.val, { ...base, field: `specs.items[${idx}].val` });
        push(it.tag, { ...base, field: `specs.items[${idx}].tag` });
        push(it.note, { ...base, field: `specs.items[${idx}].note` });
      });
    } else if (kind === 'callout') {
      push(b.title, { ...base, field: 'callout.title' });
      push(b.body, { ...base, field: 'callout.body' });
    } else if (kind === 'badges') {
      push(b.title, { ...base, field: 'badges.title' });
      (b.items || []).forEach((it, idx) => push(it.text, { ...base, field: `badges.items[${idx}].text` }));
    } else if (kind === 'flow') {
      push(b.title, { ...base, field: 'flow.title' });
      (b.nodes || []).forEach((n, idx) => {
        push(n.label, { ...base, field: `flow.nodes[${idx}].label` });
        push(n.sub, { ...base, field: `flow.nodes[${idx}].sub` });
      });
      (b.edges || []).forEach((e, idx) => push(e.label, { ...base, field: `flow.edges[${idx}].label` }));
    } else if (kind === 'quote') {
      // Source quotations are exempt from proportion math assertions (verbatim author quotes),
      // but still checked if scarcity claims are lifted into visible quote framing.
      push(b.body, { ...base, field: 'quote.body', checkMath: false });
    } else if (kind === 'image') {
      push(b.alt, { ...base, field: 'image.alt' });
    }
  }

  return entries;
}

/**
 * Validate proportion math and unverified scarcity/exclusivity claims on normalized IR.
 * Returns `{ warnings, posterWarnings }` for non-blocking advisories; throws
 * `BriefValidationError` on math mismatches, zero denominators, contradictions, or
 * strict_epistemic scarcity violations.
 */
export function validateIRClaims(ir) {
  const entries = collectVisibleEntries(ir);
  const completenessProof = String(ir?.meta?.completenessProof || '').trim();
  const hasValidProof = hasSubstantiveCompletenessProof(completenessProof);
  const strictEpistemic = ir?.meta?.strictEpistemic === true;

  const warnings = [];
  const posterWarnings = [];
  const seenScarcity = new Set();

  for (const entry of entries) {
    if (entry.checkMath) {
      scanProportionPairs(entry.text, entry);
    }

    const stripped = stripInlineCodeSpans(entry.text);
    for (const rule of SCARCITY_RULES) {
      const m = rule.rx.exec(stripped);
      if (!m) continue;
      const phrase = m[0];

      if (proofContradictsClaim(rule, phrase, completenessProof)) {
        throw new BriefValidationError(
          `line ${entry.line} [block:${entry.blockKind}].${entry.field}: scarcity claim "${phrase}" contradicts frontmatter completeness_proof ("${completenessProof}")`,
          { line: entry.line, kind: 'scarcity_claim_contradiction', field: entry.field }
        );
      }

      if (!hasValidProof) {
        if (strictEpistemic) {
          throw new BriefValidationError(
            `line ${entry.line} [block:${entry.blockKind}].${entry.field}: unverified scarcity/exclusivity claim "${phrase}" blocked by strict_epistemic=true (add substantive frontmatter completeness_proof naming verified replies/pages/queries)`,
            { line: entry.line, kind: 'scarcity_claim_unverified', field: entry.field }
          );
        }
        const scope = entry.slot === 'deep-dive' ? 'deep-dive' : 'poster';
        const dedupKey = `${scope}|${entry.field}|${phrase}`;
        if (seenScarcity.has(dedupKey)) continue;
        seenScarcity.add(dedupKey);
        const warning = {
          code: 'SCARCITY_CLAIM_UNVERIFIED',
          scope,
          line: entry.line,
          blockKind: entry.blockKind,
          field: entry.field,
          phrase,
          snippet: buildSnippet(stripped, m.index, phrase.length),
          message: `Unverified scarcity/exclusivity claim "${phrase}" in ${entry.field} without substantive frontmatter completeness_proof (verify reply/thread expansion, page count, or platform query first).`,
        };
        warnings.push(warning);
        if (scope === 'poster') posterWarnings.push(warning);
      }
    }
  }

  return { warnings, posterWarnings };
}
