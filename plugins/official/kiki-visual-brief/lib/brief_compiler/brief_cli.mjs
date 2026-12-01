#!/usr/bin/env node
/**
 * BriefMark CLI v2 — compiles `.brief.mdx` / `.brief.md` / `.md` / legacy `.json`
 * into 100% offline single-file HTML across 8 heterogeneous macro-topology shells.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { compileBriefFile, BriefValidationError } from './compiler.mjs';
import { queryCatalog } from './catalog.mjs';

function parseArgs(argv) {
  const opts = {
    input: '',
    out: '',
    theme: '',
    variant: '',
    accentHue: undefined,
    layout: '',
    suppressOrnament: false,
    strictGate: false,
    jsonReceipt: false,
    catalog: false,
    section: 'all',
    query: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' || a === '-o') opts.out = argv[++i] || '';
    else if (a === '--theme' || a === '-t' || a === '--shell') opts.theme = argv[++i] || '';
    else if (a === '--variant' || a === '-v') opts.variant = argv[++i] || '';
    else if (a === '--accent-hue' || a === '--hue') opts.accentHue = argv[++i];
    else if (a === '--layout' || a === '-l') opts.layout = argv[++i] || '';
    else if (a === '--suppress-ornament') opts.suppressOrnament = true;
    else if (a === '--strict-gate') opts.strictGate = true;
    else if (a === '--json-receipt') opts.jsonReceipt = true;
    else if (a === '--catalog') opts.catalog = true;
    else if (a === '--section') opts.section = argv[++i] || 'all';
    else if (a === '--query') opts.query = argv[++i] || '';
    else if (!a.startsWith('-') && !opts.input) opts.input = a;
  }
  return opts;
}

function defaultOutPath(inputPath) {
  const clean = inputPath.replace(/\.(?:brief\.mdx|brief\.md|bmx\.md|mdx|md|json)$/i, '');
  return `${clean}.html`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.catalog) {
    process.stdout.write(`${JSON.stringify(queryCatalog({ section: opts.section, query: opts.query }), null, 2)}\n`);
    return 0;
  }
  if (!opts.input) {
    process.stderr.write(
      'Usage: node brief_cli.mjs <input.brief.mdx|input.json> [--out out.html] [--theme <shell|auto|alias>] [--variant <v>] [--accent-hue <0..360>] [--layout auto|compact|sheet] [--strict-gate] [--json-receipt]\n'
    );
    return 2;
  }

  try {
    const absIn = path.resolve(opts.input);
    const outPath = path.resolve(opts.out || defaultOutPath(absIn));
    const result = compileBriefFile(absIn, {
      themeOverride: opts.theme || undefined,
      variantOverride: opts.variant || undefined,
      accentHueOverride: opts.accentHue,
      layoutOverride: opts.layout || undefined,
      suppressOrnament: opts.suppressOrnament,
    });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, result.html, 'utf8');
    const strictErrors = opts.strictGate
      ? (result.warnings || []).filter((w) => w.code === 'RAW_MARKDOWN_EMPHASIS_LEAK')
      : [];
    const ok = strictErrors.length === 0;
    const receipt = {
      ok,
      input: absIn,
      output_html: outPath,
      requestedTheme: result.requestedTheme,
      shell: result.shell,
      theme: result.shell,
      variant: result.variant,
      accentHue: result.accentHue,
      reason: result.reason,
      layout: result.meta.layout,
      title: result.meta.title,
      blockCount: result.blockCount,
      blockCounts: result.blockCounts,
      ownership: result.ownership,
      warnings: result.warnings || [],
      posterWarnings: result.posterWarnings || [],
      errors: strictErrors,
      htmlBytes: result.htmlBytes,
      elapsedMs: result.elapsedMs,
      mustCover: result.meta.mustCover,
    };
    if (opts.jsonReceipt) {
      process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    } else {
      const warnSuffix = receipt.warnings.length > 0 ? `, warnings=${receipt.warnings.length}` : '';
      process.stdout.write(
        `Compiled ${path.basename(absIn)} -> ${outPath} (${result.shell}/${result.variant}, ${result.meta.layout}, ${result.blockCount} blocks, ${result.elapsedMs}ms${warnSuffix})\n`
      );
    }
    return ok ? 0 : 1;
  } catch (err) {
    const payload = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      line: err instanceof BriefValidationError ? err.line : null,
      kind: err instanceof BriefValidationError ? err.kind : null,
      field: err instanceof BriefValidationError ? err.field : null,
    };
    process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 1;
  }
}

process.exit(main());
