/**
 * Kiki Native Plugin Entrypoint for `kiki-visual-brief` (v0.4.3).
 * - Registers `brief_catalog`, `brief_compile`, and `brief_render` with exact definition parity.
 * - `brief_render` directly returns both the rendered poster PNG (`image_url`) and `image_path` / `poster_png`.
 * - Enforces normalized-IR proportion math and scarcity claim gates across compile, Studio, and render.
 * - Uses field-presence theme/variant/accentHue/layout precedence via the authoritative compiler (ZERO source regexes).
 * - Handles `kiki.panel.v1` Studio requests strictly in-memory (ZERO filesystem or shell access from panel!).
 * - Executes bundled `lib/py/render_brief.py` strictly via `execFile` with `shell: false`.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { TOOL_DEFINITIONS } from './lib/definitions.mjs';
import { BriefValidationError, compileBriefFile, compileBriefMark } from './lib/brief_compiler/compiler.mjs';
import {
  COMPONENT_CATALOG,
  COMPONENT_FAMILY_COUNT,
  queryCatalog,
  STUDIO_PRESETS,
} from './lib/brief_compiler/catalog.mjs';
import {
  AUTO_ROUTING_POLICY,
  LEGACY_ALIAS_MAP,
  SHELL_CATALOG,
} from './lib/brief_compiler/themes.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ASSETS_DIR = path.join(__dirname, 'lib', 'assets');
const BUNDLED_RENDER_SCRIPT = path.join(__dirname, 'lib', 'py', 'render_brief.py');
const FIXED_PYTHON_BIN = 'python';
const RENDER_TIMEOUT_MS = 60_000;

function readSetting(context, key, fallback) {
  const val = context?.settings?.[key];
  return typeof val === 'string' && val.trim() ? val.trim() : fallback;
}

function normalizeOptionalString(val) {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function normalizeOptionalHue(val) {
  if (val === undefined || val === null || val === '') return undefined;
  return val;
}

function formatValidationFailure(err) {
  return {
    ok: false,
    error: err instanceof Error ? err.message : String(err),
    line: err instanceof BriefValidationError ? err.line : null,
    kind: err instanceof BriefValidationError ? err.kind : null,
    field: err instanceof BriefValidationError ? err.field : null,
  };
}

async function runBriefCatalog(args) {
  const data = queryCatalog({
    section: args?.section || 'all',
    query: args?.query || '',
  });
  return {
    output: JSON.stringify(data, null, 2),
  };
}

async function runBriefCompile(args, context) {
  const source = typeof args?.source === 'string' ? args.source : '';
  if (!source.trim()) {
    return { isError: true, output: JSON.stringify({ ok: false, error: 'source must be a non-empty string' }) };
  }
  const themeOverride = normalizeOptionalString(args?.theme);
  const variantOverride = normalizeOptionalString(args?.variant);
  const accentHueOverride = normalizeOptionalHue(args?.accentHue);
  const layoutOverride = normalizeOptionalString(args?.layout);
  const defaultTheme = readSetting(context, 'defaultTheme', 'auto');
  const defaultLayout = readSetting(context, 'defaultLayout', 'auto');

  try {
    const res = compileBriefMark(source, {
      assetsDir: ASSETS_DIR,
      allowLocalImages: false,
      themeOverride,
      variantOverride,
      accentHueOverride,
      layoutOverride: layoutOverride && layoutOverride !== 'auto' ? layoutOverride : undefined,
      defaultTheme,
      defaultLayout,
    });
    const payload = {
      ok: true,
      shell: res.shell,
      theme: res.shell,
      variant: res.variant,
      accentHue: res.accentHue,
      requestedTheme: res.requestedTheme,
      reason: res.reason,
      layout: res.meta.layout,
      title: res.meta.title,
      ownership: res.ownership,
      warnings: res.warnings || [],
      posterWarnings: res.posterWarnings || [],
      blockCount: res.blockCount,
      blockCounts: res.blockCounts,
      htmlBytes: res.htmlBytes,
      elapsedMs: res.elapsedMs,
      mustCover: res.meta.mustCover,
      ...(args?.return_html === false ? {} : { html: res.html }),
    };
    return { output: JSON.stringify(payload, null, 2) };
  } catch (err) {
    return { isError: true, output: JSON.stringify(formatValidationFailure(err), null, 2) };
  }
}

function mergeCompilerWarnings(renderList, compilerList) {
  const out = Array.isArray(renderList) ? [...renderList] : [];
  for (const w of Array.isArray(compilerList) ? compilerList : []) {
    if (w?.code === 'RAW_MARKDOWN_EMPHASIS_LEAK') continue;
    const dup = out.some(
      (existing) => existing?.code === w?.code && existing?.field === w?.field && existing?.phrase === w?.phrase
    );
    if (!dup) out.push(w);
  }
  return out;
}

function buildRenderToolResult(
  rawPayload,
  fallbackPosterOut,
  fallbackHtmlOut,
  { returnImage, context, isError, compilerValidated }
) {
  const resolvedPoster = path.resolve(String(rawPayload?.poster_png || fallbackPosterOut));
  const resolvedHtml = path.resolve(String(rawPayload?.html_path || fallbackHtmlOut));
  const succeeded = !isError && rawPayload?.ok === true;
  const canAttachImage = succeeded && returnImage !== false && context?.imageIn !== false;
  let pngBuffer = null;
  if (canAttachImage && fs.existsSync(resolvedPoster)) {
    try {
      const buf = fs.readFileSync(resolvedPoster);
      if (buf.length > 0) pngBuffer = buf;
    } catch {}
  }

  const payload = {
    ...rawPayload,
    ok: succeeded,
    ...(compilerValidated !== undefined ? { compiler_validated: compilerValidated } : {}),
    image_path: resolvedPoster,
    poster_png: resolvedPoster,
    html_path: resolvedHtml,
    image_returned: Boolean(pngBuffer),
    ...(succeeded && context?.imageIn === false && returnImage !== false ? { image_omitted_reason: 'imageIn_disabled' } : {}),
  };
  const jsonText = JSON.stringify(payload, null, 2);

  if (pngBuffer) {
    return {
      isError: false,
      output: [
        { type: 'text', text: jsonText },
        { type: 'image_url', imageUrl: { url: `data:image/png;base64,${pngBuffer.toString('base64')}` } },
      ],
    };
  }
  return {
    isError: !succeeded,
    output: jsonText,
  };
}

async function runBriefRender(args, context) {
  const inputPath = path.resolve(String(args.input_path));
  const outputHtml = path.resolve(String(args.output_html));
  const posterOut = path.resolve(String(args.poster_out));
  const themeOverride = normalizeOptionalString(args?.theme);
  const variantOverride = normalizeOptionalString(args?.variant);
  const accentHueOverride = normalizeOptionalHue(args?.accentHue);
  const explicitLayout = normalizeOptionalString(args?.layout);
  const defaultTheme = readSetting(context, 'defaultTheme', 'auto');
  const defaultLayout = readSetting(context, 'defaultLayout', 'auto');
  const layoutArg = explicitLayout || defaultLayout;
  const posterOnly = args?.poster_only !== false;
  const requireScreenshots = args?.require_screenshots === true;
  const returnImage = args?.return_image !== false;
  const mustCover = Array.isArray(args?.must_cover) ? [...args.must_cover] : [];

  const isRawHtmlInput = /\.html?$/i.test(inputPath);
  const compilerValidated = !isRawHtmlInput;
  let compileSummary = null;
  let resolvedRenderLayout = layoutArg;
  try {
    if (!fs.existsSync(inputPath)) {
      return {
        isError: true,
        output: JSON.stringify({
          ok: false,
          compiler_validated: compilerValidated,
          image_returned: false,
          error: `Input file not found: ${inputPath}`,
        }),
      };
    }
    fs.mkdirSync(path.dirname(outputHtml), { recursive: true });
    fs.mkdirSync(path.dirname(posterOut), { recursive: true });

    if (isRawHtmlInput) {
      if (themeOverride !== undefined || variantOverride !== undefined || accentHueOverride !== undefined) {
        return {
          isError: true,
          output: JSON.stringify({
            ok: false,
            compiler_validated: false,
            image_returned: false,
            error: 'Theme, variant, or accentHue override requires BriefMark (.brief.mdx/.brief.md) or JSON source, not precompiled HTML.',
          }, null, 2),
        };
      }
      if (path.resolve(inputPath) !== path.resolve(outputHtml)) {
        fs.copyFileSync(inputPath, outputHtml);
      }
    } else {
      const res = compileBriefFile(inputPath, {
        assetsDir: ASSETS_DIR,
        allowLocalImages: true,
        workspaceRoot: context?.workspaceRoot || undefined,
        themeOverride,
        variantOverride,
        accentHueOverride,
        layoutOverride: explicitLayout && explicitLayout !== 'auto' ? explicitLayout : undefined,
        defaultTheme,
        defaultLayout,
      });
      fs.writeFileSync(outputHtml, res.html, 'utf8');
      resolvedRenderLayout = res.meta.layout || layoutArg;
      compileSummary = {
        shell: res.shell,
        theme: res.shell,
        variant: res.variant,
        accentHue: res.accentHue,
        requestedTheme: res.requestedTheme,
        reason: res.reason,
        layout: res.meta.layout,
        title: res.meta.title,
        ownership: res.ownership,
        warnings: res.warnings || [],
        posterWarnings: res.posterWarnings || [],
        blockCount: res.blockCount,
        compileMs: res.elapsedMs,
        htmlBytes: res.htmlBytes,
      };
      for (const term of res.meta.mustCover || []) {
        if (term && !mustCover.includes(term)) mustCover.push(term);
      }
    }
  } catch (err) {
    return {
      isError: true,
      output: JSON.stringify({
        ...formatValidationFailure(err),
        compiler_validated: compilerValidated,
        image_path: posterOut,
        poster_png: posterOut,
        html_path: outputHtml,
        image_returned: false,
      }, null, 2),
    };
  }

  const pyArgs = [
    '-B',
    BUNDLED_RENDER_SCRIPT,
    outputHtml,
    '--layout',
    resolvedRenderLayout,
    '--poster-out',
    posterOut,
  ];
  if (posterOnly) pyArgs.push('--poster-only');
  if (requireScreenshots) pyArgs.push('--require-screenshots');
  if (mustCover.length > 0) pyArgs.push('--must-cover', mustCover.join(','));

  try {
    const { stdout } = await execFileAsync(FIXED_PYTHON_BIN, pyArgs, {
      shell: false,
      timeout: RENDER_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      signal: context?.signal,
    });
    const receipt = JSON.parse(stdout);
    const mergedWarnings = compileSummary
      ? mergeCompilerWarnings(receipt.warnings, compileSummary.warnings)
      : receipt.warnings;
    const mergedPosterWarnings = compileSummary
      ? mergeCompilerWarnings(receipt.poster_gate?.posterWarnings, compileSummary.posterWarnings)
      : receipt.poster_gate?.posterWarnings;
    const merged = {
      ...receipt,
      ...(mergedWarnings !== undefined ? { warnings: mergedWarnings } : {}),
      ...(receipt.poster_gate && mergedPosterWarnings !== undefined
        ? { poster_gate: { ...receipt.poster_gate, posterWarnings: mergedPosterWarnings } }
        : {}),
      ...(compileSummary ? { compile: compileSummary } : {}),
    };
    return buildRenderToolResult(merged, posterOut, outputHtml, {
      returnImage,
      context,
      isError: receipt.ok !== true,
      compilerValidated,
    });
  } catch (err) {
    const stdout = err?.stdout ? String(err.stdout).trim() : '';
    if (stdout.startsWith('{')) {
      try {
        const parsed = JSON.parse(stdout);
        const mergedWarnings = compileSummary
          ? mergeCompilerWarnings(parsed.warnings, compileSummary.warnings)
          : parsed.warnings;
        const merged = {
          ...parsed,
          ...(mergedWarnings !== undefined ? { warnings: mergedWarnings } : {}),
          ...(compileSummary ? { compile: compileSummary } : {}),
        };
        return buildRenderToolResult(merged, posterOut, outputHtml, {
          returnImage,
          context,
          isError: true,
          compilerValidated,
        });
      } catch {}
    }
    return {
      isError: true,
      output: JSON.stringify({
        ok: false,
        compiler_validated: compilerValidated,
        image_path: posterOut,
        poster_png: posterOut,
        html_path: outputHtml,
        image_returned: false,
        error: err instanceof Error ? err.message : String(err),
        stderr: err?.stderr ? String(err.stderr).slice(0, 1200) : '',
      }, null, 2),
    };
  }
}

export function register(api) {
  const handlers = {
    brief_catalog: runBriefCatalog,
    brief_compile: runBriefCompile,
    brief_render: runBriefRender,
  };
  for (const def of TOOL_DEFINITIONS) {
    const fn = handlers[def.name];
    if (!fn) throw new Error(`Missing handler for declared tool ${def.name}`);
    api.registerTool(def, fn);
  }
}

/**
 * Sandboxed Studio panel RPC handler (`kiki.panel.v1` `plugin.call`).
 * Strictly pure in-memory compilation & catalog lookup — NEVER reads/writes filesystem or spawns commands!
 */
export async function handlePanelRequest(action, args = {}, context = {}) {
  context?.signal?.throwIfAborted?.();

  if (action === 'presets') {
    return {
      ok: true,
      defaultTheme: readSetting(context, 'defaultTheme', 'auto'),
      defaultLayout: readSetting(context, 'defaultLayout', 'auto'),
      themes: SHELL_CATALOG,
      routingPolicy: AUTO_ROUTING_POLICY,
      aliases: LEGACY_ALIAS_MAP,
      presets: STUDIO_PRESETS,
      components: COMPONENT_CATALOG,
      componentCount: COMPONENT_CATALOG.length,
      familyCount: COMPONENT_FAMILY_COUNT,
    };
  }

  if (action === 'catalog') {
    return { ok: true, ...queryCatalog(args || {}) };
  }

  if (action === 'compile') {
    const source = typeof args?.source === 'string' ? args.source : '';
    if (source.length > 262_144) {
      return { ok: false, error: 'BriefMark source exceeds 256 KiB panel budget' };
    }
    try {
      const themeOverride = normalizeOptionalString(args?.theme);
      const variantOverride = normalizeOptionalString(args?.variant);
      const accentHueOverride = normalizeOptionalHue(args?.accentHue);
      const layoutOverride = normalizeOptionalString(args?.layout);
      const defaultTheme = readSetting(context, 'defaultTheme', 'auto');
      const defaultLayout = readSetting(context, 'defaultLayout', 'auto');

      const baseOpts = {
        assetsDir: ASSETS_DIR,
        allowLocalImages: false,
        themeOverride,
        variantOverride,
        accentHueOverride,
        layoutOverride: layoutOverride && layoutOverride !== 'auto' ? layoutOverride : undefined,
        defaultTheme,
        defaultLayout,
      };
      // Static preview: no scripts and zero dead interactive buttons inside the sandboxed iframe
      const preview = compileBriefMark(source, {
        ...baseOpts,
        outputMode: 'poster',
        includeInteractiveScript: false,
      });
      // Explicit interactive offline HTML export (distinct from static sandbox preview)
      const needsInteractiveExport = Boolean(
        preview.hasDeepDive ||
        preview.blockCounts.terminal ||
        preview.blockCounts.annotated ||
        preview.blockCounts.shots
      );
      const exported = needsInteractiveExport
        ? compileBriefMark(source, {
            ...baseOpts,
            outputMode: 'html',
            includeInteractiveScript: true,
          })
        : preview;
      return {
        ok: true,
        html: preview.html,
        exportHtml: exported.html,
        hasInteractiveExport: needsInteractiveExport,
        htmlBytes: preview.htmlBytes,
        exportHtmlBytes: exported.htmlBytes,
        elapsedMs: preview.elapsedMs,
        shell: preview.shell,
        variant: preview.variant,
        accentHue: preview.accentHue,
        requestedTheme: preview.requestedTheme,
        reason: preview.reason,
        layout: preview.meta.layout,
        ownership: preview.ownership,
        warnings: preview.warnings || [],
        posterWarnings: preview.posterWarnings || [],
        meta: preview.meta,
        blockCount: preview.blockCount,
        blockCounts: preview.blockCounts,
      };
    } catch (err) {
      return formatValidationFailure(err);
    }
  }

  throw new Error(`Unsupported panel action: ${String(action)}`);
}
