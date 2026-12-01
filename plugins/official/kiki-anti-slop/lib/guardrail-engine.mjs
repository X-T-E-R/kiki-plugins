import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isRemoteExecution } from './hook-io.mjs';

export const VALID_MODES = new Set(['project_and_warn', 'project_only', 'strict', 'off']);
export const DEFAULT_MODE = 'project_and_warn';
export const VALID_REVIEW_HARNESS_MODES = new Set(['off', 'warn', 'enforce']);
export const DEFAULT_REVIEW_HARNESS = 'off';
export const DEFAULT_MAX_WARNINGS = 12;

const MAX_EXISTING_FILE_BYTES = 512 * 1024;
const MAX_GUARDRAILS_BYTES = 256 * 1024;
const MAX_ANCESTOR_HOPS = 16;
const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.rs',
]);
const SKIPPED_PATH_SEGMENTS = new Set([
  'node_modules', '.git', '.kiki', 'dist', 'build', 'target', '__pycache__', '.venv', 'venv',
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'yield', 'await', 'typeof', 'void', 'delete',
  'case', 'in', 'of', 'instanceof', 'else', 'do',
]);

/**
 * Strip string/template/regex literals and comments from JS/TS source while keeping line structure 1:1.
 * Used so executable-code rules never false-positive on docs, templates, or error messages.
 */
export function stripJsCodeLines(text) {
  const out = [];
  let line = '';
  let state = 'code'; // 'code' | 'single' | 'double' | 'template' | 'block' | 'line' | 'regex'
  let regexCharClass = false;
  let lastNonSpace = '';
  let lastWord = '';

  const canStartRegex = (prev, word) =>
    prev === '' || '([{:;,=!?&|+-*~%^<>'.includes(prev) || REGEX_PRECEDING_KEYWORDS.has(word);

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] ?? '';

    if (ch === '\r') continue;
    if (ch === '\n') {
      out.push(line);
      line = '';
      if (state === 'line' || state === 'single' || state === 'double' || state === 'regex') {
        state = 'code';
        regexCharClass = false;
      }
      continue;
    }

    if (state === 'line') {
      line += ' ';
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') {
        line += '  ';
        i++;
        state = 'code';
      } else {
        line += ' ';
      }
      continue;
    }
    if (state === 'single' || state === 'double') {
      const quote = state === 'single' ? "'" : '"';
      if (ch === '\\' && next !== '\n' && next !== '') {
        line += '  ';
        i++;
      } else if (ch === quote) {
        line += ' ';
        state = 'code';
      } else {
        line += ' ';
      }
      continue;
    }
    if (state === 'template') {
      if (ch === '\\' && next !== '\n' && next !== '') {
        line += '  ';
        i++;
      } else if (ch === '`') {
        line += ' ';
        state = 'code';
      } else {
        line += ' ';
      }
      continue;
    }
    if (state === 'regex') {
      if (ch === '\\' && next !== '\n' && next !== '') {
        line += '  ';
        i++;
      } else if (ch === '[') {
        regexCharClass = true;
        line += ' ';
      } else if (ch === ']') {
        regexCharClass = false;
        line += ' ';
      } else if (ch === '/' && !regexCharClass) {
        line += ' ';
        state = 'code';
      } else {
        line += ' ';
      }
      continue;
    }

    // state === 'code'
    if (ch === '/' && next === '/') {
      line += '  ';
      i++;
      state = 'line';
      continue;
    }
    if (ch === '/' && next === '*') {
      line += '  ';
      i++;
      state = 'block';
      continue;
    }
    if (ch === "'") {
      line += ' ';
      state = 'single';
      lastNonSpace = "'";
      lastWord = '';
      continue;
    }
    if (ch === '"') {
      line += ' ';
      state = 'double';
      lastNonSpace = '"';
      lastWord = '';
      continue;
    }
    if (ch === '`') {
      line += ' ';
      state = 'template';
      lastNonSpace = '`';
      lastWord = '';
      continue;
    }
    if (ch === '/' && canStartRegex(lastNonSpace, lastWord)) {
      line += ' ';
      state = 'regex';
      regexCharClass = false;
      lastNonSpace = '/';
      lastWord = '';
      continue;
    }

    line += ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      lastWord = /[A-Za-z0-9_$]/.test(text[i - 1] ?? '') ? lastWord + ch : ch;
      lastNonSpace = ch;
    } else if (ch !== ' ' && ch !== '\t') {
      lastWord = '';
      lastNonSpace = ch;
    }
  }
  out.push(line);
  return out;
}

/**
 * Strip Rust string literals (normal and raw `r#"..."#`) and comments while preserving line indices 1:1.
 */
export function stripRustCodeLines(text) {
  const out = [];
  let line = '';
  let state = 'code'; // 'code' | 'string' | 'raw' | 'line' | 'block'
  let rawHashes = 0;
  let blockDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] ?? '';

    if (ch === '\r') continue;
    if (ch === '\n') {
      out.push(line);
      line = '';
      if (state === 'line') state = 'code';
      continue;
    }

    if (state === 'line') {
      line += ' ';
      continue;
    }
    if (state === 'block') {
      if (ch === '/' && next === '*') {
        blockDepth++;
        line += '  ';
        i++;
      } else if (ch === '*' && next === '/') {
        blockDepth--;
        line += '  ';
        i++;
        if (blockDepth <= 0) state = 'code';
      } else {
        line += ' ';
      }
      continue;
    }
    if (state === 'string') {
      if (ch === '\\' && next !== '\n' && next !== '') {
        line += '  ';
        i++;
      } else if (ch === '"') {
        line += ' ';
        state = 'code';
      } else {
        line += ' ';
      }
      continue;
    }
    if (state === 'raw') {
      if (ch === '"') {
        let hashes = 0;
        while (hashes < rawHashes && text[i + 1 + hashes] === '#') hashes++;
        if (hashes === rawHashes) {
          line += ' '.repeat(1 + hashes);
          i += hashes;
          state = 'code';
          continue;
        }
      }
      line += ' ';
      continue;
    }

    if (ch === '/' && next === '/') {
      line += '  ';
      i++;
      state = 'line';
      continue;
    }
    if (ch === '/' && next === '*') {
      line += '  ';
      i++;
      state = 'block';
      blockDepth = 1;
      continue;
    }
    // Raw string `r"..."`, `r#"..."#`, `br#"..."#`
    if (ch === 'r' || (ch === 'b' && next === 'r')) {
      const startOffset = ch === 'b' ? i + 2 : i + 1;
      let hashes = 0;
      while (text[startOffset + hashes] === '#') hashes++;
      if (text[startOffset + hashes] === '"') {
        const consumed = (startOffset - i) + hashes;
        line += ' '.repeat(consumed + 1);
        i += consumed;
        rawHashes = hashes;
        state = 'raw';
        continue;
      }
    }
    if (ch === '"') {
      line += ' ';
      state = 'string';
      continue;
    }
    line += ch;
  }
  out.push(line);
  return out;
}

/**
 * Strip Python triple-quoted strings, normal strings, and `#` comments while preserving line indices 1:1.
 */
export function stripPythonCodeLines(text) {
  const out = [];
  let line = '';
  let state = 'code'; // 'code' | 'single' | 'double' | 'triple_single' | 'triple_double' | 'comment'

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] ?? '';
    const next2 = text[i + 2] ?? '';

    if (ch === '\r') continue;
    if (ch === '\n') {
      out.push(line);
      line = '';
      if (state === 'comment' || state === 'single' || state === 'double') {
        state = 'code';
      }
      continue;
    }

    if (state === 'comment') {
      line += ' ';
      continue;
    }
    if (state === 'triple_single' || state === 'triple_double') {
      const q = state === 'triple_single' ? "'" : '"';
      if (ch === '\\' && next !== '\n' && next !== '') {
        line += '  ';
        i++;
      } else if (ch === q && next === q && next2 === q) {
        line += '   ';
        i += 2;
        state = 'code';
      } else {
        line += ' ';
      }
      continue;
    }
    if (state === 'single' || state === 'double') {
      const q = state === 'single' ? "'" : '"';
      if (ch === '\\' && next !== '\n' && next !== '') {
        line += '  ';
        i++;
      } else if (ch === q) {
        line += ' ';
        state = 'code';
      } else {
        line += ' ';
      }
      continue;
    }

    if (ch === '#') {
      line += ' ';
      state = 'comment';
      continue;
    }
    if (ch === "'" && next === "'" && next2 === "'") {
      line += '   ';
      i += 2;
      state = 'triple_single';
      continue;
    }
    if (ch === '"' && next === '"' && next2 === '"') {
      line += '   ';
      i += 2;
      state = 'triple_double';
      continue;
    }
    if (ch === "'") {
      line += ' ';
      state = 'single';
      continue;
    }
    if (ch === '"') {
      line += ' ';
      state = 'double';
      continue;
    }
    line += ch;
  }
  out.push(line);
  return out;
}

function findJsCommentStart(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (quote !== null) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && (next === '/' || next === '*')) {
      return i;
    }
  }
  return -1;
}

/**
 * Built-in high-confidence escape-hatch rules.
 * Evaluated ONLY against newly added lines in source files, using literal/comment-stripped code views
 * so string constants, template docs, regex literals, and docstrings never cause false blocks.
 */
const BUILTIN_RULES = [
  {
    id: 'builtin/no-double-type-assertion',
    extensions: new Set(['.ts', '.tsx', '.mts', '.cts']),
    skipTests: false,
    check(addedEntries) {
      for (const entry of addedEntries) {
        if (/\bas\s+(?:unknown|any)\s+as\b/.test(entry.code)) {
          return {
            snippet: entry.raw.trim().slice(0, 120),
            message: 'Newly added double type assertion (`as unknown as` / `as any as`) bypasses TypeScript verification.',
            fix: 'Narrow with a type guard or parse untrusted data at the boundary instead of chaining assertions.',
          };
        }
      }
      return null;
    },
  },
  {
    id: 'builtin/no-unjustified-lint-disable',
    extensions: new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']),
    skipTests: false,
    check(addedEntries) {
      for (const entry of addedEntries) {
        const line = entry.raw;
        const trimmed = line.trim();
        const commentIdx = findJsCommentStart(line);
        if (commentIdx < 0) continue;
        const comment = line.slice(commentIdx);
        if (/\b(?:oxlint|eslint)-disable(?:-next-line|-line)?\b/.test(comment)) {
          const hasJustification = /--\s*\S+|\b(?:SAFETY|reason)\s*:\s*\S+/i.test(comment);
          if (!hasJustification) {
            return {
              snippet: trimmed.slice(0, 120),
              message: 'Newly added lint suppression lacks an explicit reason.',
              fix: 'Fix the underlying violation, or append `-- <concrete reason>` naming the exact rule being suppressed.',
            };
          }
        }
        if (/@ts-ignore\b|@ts-nocheck\b/.test(comment)) {
          const hasJustification = /--\s*\S+|\b(?:SAFETY|reason)\s*:\s*\S+/i.test(comment);
          if (!hasJustification) {
            return {
              snippet: trimmed.slice(0, 120),
              message: 'Newly added `@ts-ignore` / `@ts-nocheck` silences the TypeScript compiler without justification.',
              fix: 'Fix the type contract directly, or use `@ts-expect-error -- <reason>` only for an intentional negative type test.',
            };
          }
        }
      }
      return null;
    },
  },
  {
    id: 'builtin/no-python-bare-except-pass',
    extensions: new Set(['.py']),
    skipTests: false,
    check(addedEntries) {
      for (let i = 0; i < addedEntries.length; i++) {
        const code = (addedEntries[i]?.code ?? '').trim();
        if (!code) continue;
        if (/^except(?:\s+Exception(?:\s+as\s+\w+)?)?\s*:\s*pass\b/.test(code)) {
          return {
            snippet: (addedEntries[i]?.raw ?? '').trim().slice(0, 120),
            message: 'Newly added silent exception swallow (`except: pass` / `except Exception: pass`) hides real failures.',
            fix: 'Catch the specific expected exception type and either handle/recover explicitly or log/re-raise with context.',
          };
        }
        if (/^except(?:\s+Exception(?:\s+as\s+\w+)?)?\s*:$/.test(code)) {
          const nextCode = (addedEntries[i + 1]?.code ?? '').trim();
          if (/^pass\b/.test(nextCode)) {
            return {
              snippet: `${(addedEntries[i]?.raw ?? '').trim()} ${(addedEntries[i + 1]?.raw ?? '').trim()}`.slice(0, 120),
              message: 'Newly added silent exception swallow (`except: pass` / `except Exception: pass`) hides real failures.',
              fix: 'Catch the specific expected exception type and either handle/recover explicitly or log/re-raise with context.',
            };
          }
        }
      }
      return null;
    },
  },
  {
    id: 'builtin/no-rust-todo-macro',
    extensions: new Set(['.rs']),
    skipTests: true,
    check(addedEntries) {
      for (const entry of addedEntries) {
        if (/\b(?:todo|unimplemented)!\s*\(/.test(entry.code)) {
          return {
            snippet: entry.raw.trim().slice(0, 120),
            message: 'Newly added `todo!()` / `unimplemented!()` macro will panic at runtime in production code.',
            fix: 'Implement the branch or return a typed `Result::Err(...)` instead of panicking.',
          };
        }
      }
      return null;
    },
  },
];

function toPosixPath(filePath) {
  return filePath.replaceAll('\\', '/');
}

function normalizePathForCompare(filePath) {
  const posix = toPosixPath(path.resolve(filePath));
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function isTestPath(posixRelPath) {
  const lower = posixRelPath.toLowerCase();
  return (
    /(?:^|\/)(?:tests?|__tests__|fixtures)\//.test(lower) ||
    /\.(?:test|spec|integration|e2e)\.[a-z0-9]+$/.test(lower) ||
    /_test\.rs$/.test(lower) ||
    /(?:^|\/)test_[^/]+\.py$/.test(lower)
  );
}

function isSkippedSourcePath(posixPath) {
  const segments = posixPath.split('/');
  for (const segment of segments) {
    if (SKIPPED_PATH_SEGMENTS.has(segment)) return true;
  }
  if (posixPath.includes('/tools/anti_slop/') || posixPath.startsWith('tools/anti_slop/')) {
    return true;
  }
  return false;
}

/**
 * Parse `[plugin_settings.kiki-anti-slop]` from Kiki's `config.toml` without external TOML dependencies.
 * Fails open to defaults on any read or parse issue.
 */
export function resolvePluginSettings(env = process.env) {
  let mode = DEFAULT_MODE;
  let reviewHarness = DEFAULT_REVIEW_HARNESS;
  let maxWarningsPerSession = DEFAULT_MAX_WARNINGS;

  const kikiHome = env.KIKI_HOME?.trim();
  if (kikiHome) {
    const configPath = path.join(kikiHome, 'config.toml');
    try {
      if (existsSync(configPath)) {
        const raw = readFileSync(configPath, 'utf8');
        const section = readTomlPluginSettingsSection(raw, 'kiki-anti-slop');
        if (typeof section.mode === 'string' && VALID_MODES.has(section.mode)) {
          mode = section.mode;
        }
        if (typeof section.reviewHarness === 'string' && VALID_REVIEW_HARNESS_MODES.has(section.reviewHarness)) {
          reviewHarness = section.reviewHarness;
        }
        if (typeof section.maxWarningsPerSession === 'number' && Number.isInteger(section.maxWarningsPerSession)) {
          maxWarningsPerSession = Math.min(50, Math.max(1, section.maxWarningsPerSession));
        }
      }
    } catch {
      // Fail-open to defaults.
    }
  }

  const envMode = env.KIKI_ANTI_SLOP_MODE?.trim();
  if (envMode && VALID_MODES.has(envMode)) {
    mode = envMode;
  }
  const envReviewHarness = env.KIKI_ANTI_SLOP_REVIEW_HARNESS?.trim();
  if (envReviewHarness && VALID_REVIEW_HARNESS_MODES.has(envReviewHarness)) {
    reviewHarness = envReviewHarness;
  }
  const envMax = env.KIKI_ANTI_SLOP_MAX_WARNINGS?.trim();
  if (envMax) {
    const parsed = Number.parseInt(envMax, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 50) {
      maxWarningsPerSession = parsed;
    }
  }

  return { mode, reviewHarness, maxWarningsPerSession };
}

export function readTomlPluginSettingsSection(tomlText, pluginId) {
  const result = {};
  const lines = tomlText.split(/\r?\n/);
  const targetHeaders = new Set([
    `[plugin_settings.${pluginId}]`,
    `[plugin_settings."${pluginId}"]`,
    `[plugin_settings.'${pluginId}']`,
  ]);
  let inTarget = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      const header = trimmed.replace(/\s+#.*$/, '').trim();
      inTarget = targetHeaders.has(header);
      continue;
    }
    if (!inTarget) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim().replace(/^["']|["']$/g, '');
    let value = trimmed.slice(eqIndex + 1).trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      const endIdx = value.indexOf(quote, 1);
      if (endIdx > 0) {
        result[key] = value.slice(1, endIdx);
      }
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
      if (/^-?\d+$/.test(value)) {
        result[key] = Number.parseInt(value, 10);
      } else if (value === 'true') {
        result[key] = true;
      } else if (value === 'false') {
        result[key] = false;
      }
    }
  }
  return result;
}

/**
 * Compute newly added lines by multiset subtraction of trimmed lines (`newLines - oldLines`).
 * Deliberate approximation: prioritizes zero false positives on untouched/re-indented legacy lines.
 * Returns `{ raw, code }` pairs where `code` has literals/comments stripped across the full chunk.
 */
export function computeAddedEntries(oldText, newText, ext) {
  if (typeof newText !== 'string' || newText.length === 0) return [];
  const newLines = newText.split(/\r?\n/);
  const strippedLines = stripLinesForExt(newText, ext);

  if (typeof oldText !== 'string' || oldText.length === 0) {
    return newLines.map((raw, idx) => ({ raw, code: strippedLines[idx] ?? raw }));
  }

  const oldCounts = new Map();
  for (const line of oldText.split(/\r?\n/)) {
    const key = line.trim();
    oldCounts.set(key, (oldCounts.get(key) ?? 0) + 1);
  }

  const added = [];
  for (let i = 0; i < newLines.length; i++) {
    const raw = newLines[i] ?? '';
    const key = raw.trim();
    const remaining = oldCounts.get(key) ?? 0;
    if (remaining > 0) {
      oldCounts.set(key, remaining - 1);
    } else {
      added.push({ raw, code: strippedLines[i] ?? raw });
    }
  }
  return added;
}

function stripLinesForExt(text, ext) {
  if (ext === '.py') return stripPythonCodeLines(text);
  if (ext === '.rs') return stripRustCodeLines(text);
  if (new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']).has(ext)) {
    return stripJsCodeLines(text);
  }
  return text.split(/\r?\n/);
}

/**
 * Extract target path, added line entries (`{ raw, code }`), and full candidate text.
 */
export function extractEditDelta(payload) {
  const toolName = typeof payload?.tool_name === 'string' ? payload.tool_name : '';
  const toolInput = payload?.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : null;
  if (!toolInput) return null;

  const rawPath = toolInput.path ?? toolInput.file_path ?? toolInput.filePath;
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return null;

  const cwd = typeof payload?.cwd === 'string' && payload.cwd.trim().length > 0 ? payload.cwd : process.cwd();
  const targetPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
  const ext = path.extname(targetPath).toLowerCase();

  if (toolName === 'Write') {
    const content = typeof toolInput.content === 'string' ? toolInput.content : '';
    if (toolInput.mode === 'append') {
      return {
        toolName,
        cwd,
        targetPath,
        addedEntries: computeAddedEntries('', content, ext),
        fullText: content,
      };
    }
    let existing = '';
    try {
      if (existsSync(targetPath)) {
        const st = statSync(targetPath);
        if (st.isFile() && st.size <= MAX_EXISTING_FILE_BYTES) {
          existing = readFileSync(targetPath, 'utf8');
        }
      }
    } catch {
      existing = '';
    }
    return {
      toolName,
      cwd,
      targetPath,
      addedEntries: computeAddedEntries(existing, content, ext),
      fullText: content,
    };
  }

  if (toolName === 'Edit' || toolName === 'MultiEdit') {
    if (Array.isArray(toolInput.edits) && toolInput.edits.length > 0) {
      const addedEntries = [];
      const fullChunks = [];
      for (const hunk of toolInput.edits) {
        if (!hunk || typeof hunk !== 'object') continue;
        const oldStr = typeof hunk.old_string === 'string' ? hunk.old_string : '';
        const newStr = typeof hunk.new_string === 'string' ? hunk.new_string : '';
        addedEntries.push(...computeAddedEntries(oldStr, newStr, ext));
        if (newStr) fullChunks.push(newStr);
      }
      return { toolName, cwd, targetPath, addedEntries, fullText: fullChunks.join('\n') };
    }
    const oldStr = typeof toolInput.old_string === 'string' ? toolInput.old_string : '';
    const newStr = typeof toolInput.new_string === 'string' ? toolInput.new_string : '';
    return {
      toolName,
      cwd,
      targetPath,
      addedEntries: computeAddedEntries(oldStr, newStr, ext),
      fullText: newStr,
    };
  }

  return null;
}

/**
 * Walk upward from targetPath to locate `.kiki/guardrails.json`, returning its workspace root and parsed config.
 */
export function loadWorkspaceGuardrails(targetPath, cwd) {
  const candidates = [];
  let dir = path.dirname(path.resolve(targetPath));
  for (let i = 0; i < MAX_ANCESTOR_HOPS; i++) {
    candidates.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (cwd) {
    const resolvedCwd = path.resolve(cwd);
    if (!candidates.includes(resolvedCwd)) {
      candidates.push(resolvedCwd);
    }
  }

  for (const root of candidates) {
    const file = path.join(root, '.kiki', 'guardrails.json');
    try {
      if (!existsSync(file)) continue;
      const st = statSync(file);
      if (!st.isFile() || st.size > MAX_GUARDRAILS_BYTES) continue;
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return null;
      return { root, file, config: parsed };
    } catch {
      return null;
    }
  }
  return null;
}

function matchesGlobList(relPosixPath, globs) {
  if (!Array.isArray(globs) || globs.length === 0) return false;
  for (const pattern of globs) {
    if (typeof pattern !== 'string' || pattern.length === 0) continue;
    try {
      if (path.posix.matchesGlob(relPosixPath, pattern)) return true;
    } catch {
      // Invalid glob -> ignore safely.
    }
  }
  return false;
}

/**
 * Evaluate declarative rule match object.
 * Explicitly separates regex, anyOfLiterals, allOfLiterals, and notContainsLiterals
 * so pipe-separated strings can never suffer from hookify's literal-substring bug.
 */
export function evaluateMatchSpec(match, text) {
  if (!match || typeof match !== 'object' || typeof text !== 'string') return false;

  let hasPredicate = false;

  if (match.regex !== undefined) {
    hasPredicate = true;
    let pattern;
    let flags = '';
    if (typeof match.regex === 'string') {
      pattern = match.regex;
    } else if (match.regex && typeof match.regex === 'object' && typeof match.regex.pattern === 'string') {
      pattern = match.regex.pattern;
      if (typeof match.regex.flags === 'string') {
        flags = match.regex.flags.replace(/[gy]/g, '');
      }
    } else {
      return false;
    }
    try {
      const re = new RegExp(pattern, flags);
      if (!re.test(text)) return false;
    } catch {
      return false;
    }
  }

  if (Array.isArray(match.anyOfLiterals) && match.anyOfLiterals.length > 0) {
    hasPredicate = true;
    const valid = match.anyOfLiterals.filter((lit) => typeof lit === 'string' && lit.length > 0);
    if (valid.length === 0 || !valid.some((lit) => text.includes(lit))) return false;
  }

  if (Array.isArray(match.allOfLiterals) && match.allOfLiterals.length > 0) {
    hasPredicate = true;
    const valid = match.allOfLiterals.filter((lit) => typeof lit === 'string' && lit.length > 0);
    if (valid.length === 0 || !valid.every((lit) => text.includes(lit))) return false;
  }

  if (Array.isArray(match.notContainsLiterals) && match.notContainsLiterals.length > 0) {
    hasPredicate = true;
    const valid = match.notContainsLiterals.filter((lit) => typeof lit === 'string' && lit.length > 0);
    if (valid.some((lit) => text.includes(lit))) return false;
  }

  return hasPredicate;
}

function evaluateProjectRules(guardrails, delta) {
  const { root, config } = guardrails;
  if (config.enabled === false) return { blocks: [], warns: [] };
  if (!Array.isArray(config.rules)) return { blocks: [], warns: [] };

  const relPosix = toPosixPath(path.relative(root, delta.targetPath));
  if (relPosix.startsWith('..')) return { blocks: [], warns: [] };

  const addedText = delta.addedEntries.map((e) => e.raw).join('\n');
  const blocks = [];
  const warns = [];

  for (const rule of config.rules) {
    if (!rule || typeof rule !== 'object' || rule.enabled === false) continue;
    const id = typeof rule.id === 'string' && rule.id.trim().length > 0 ? rule.id.trim() : 'project/unnamed';
    const action = rule.action === 'block' ? 'block' : 'warn';

    if (Array.isArray(rule.include) && rule.include.length > 0 && !matchesGlobList(relPosix, rule.include)) {
      continue;
    }
    if (Array.isArray(rule.exclude) && rule.exclude.length > 0 && matchesGlobList(relPosix, rule.exclude)) {
      continue;
    }

    const scope = rule.scope === 'full' ? 'full' : 'added';
    const targetText = scope === 'full' ? delta.fullText : addedText;
    if (targetText.length === 0) continue;

    if (!evaluateMatchSpec(rule.match, targetText)) continue;

    const finding = {
      id,
      action,
      source: 'project',
      message: typeof rule.message === 'string' && rule.message.trim().length > 0
        ? rule.message.trim()
        : `Matched workspace guardrail rule "${id}".`,
      fix: typeof rule.fix === 'string' && rule.fix.trim().length > 0 ? rule.fix.trim() : undefined,
      file: relPosix,
    };
    if (action === 'block') blocks.push(finding);
    else warns.push(finding);
  }

  return { blocks, warns };
}

function evaluateBuiltinRules(delta, mode) {
  if (delta.addedEntries.length === 0) return { blocks: [], warns: [] };
  const ext = path.extname(delta.targetPath).toLowerCase();
  if (!SOURCE_EXTENSIONS.has(ext)) return { blocks: [], warns: [] };

  const relPosix = toPosixPath(path.relative(delta.cwd, delta.targetPath));
  const normalizedPosix = toPosixPath(delta.targetPath);
  if (isSkippedSourcePath(normalizedPosix)) return { blocks: [], warns: [] };

  const isTest = isTestPath(relPosix.startsWith('..') ? normalizedPosix : relPosix);
  const action = mode === 'strict' ? 'block' : 'warn';
  const blocks = [];
  const warns = [];

  for (const rule of BUILTIN_RULES) {
    if (!rule.extensions.has(ext)) continue;
    if (rule.skipTests && isTest) continue;
    const hit = rule.check(delta.addedEntries);
    if (!hit) continue;
    const finding = {
      id: rule.id,
      action,
      source: 'builtin',
      message: hit.message,
      fix: hit.fix,
      snippet: hit.snippet,
      file: relPosix.startsWith('..') ? path.basename(delta.targetPath) : relPosix,
    };
    if (action === 'block') blocks.push(finding);
    else warns.push(finding);
  }

  return { blocks, warns };
}

function resolveStateDir(env = process.env) {
  if (env.KIKI_ANTI_SLOP_STATE_DIR?.trim()) {
    return env.KIKI_ANTI_SLOP_STATE_DIR.trim();
  }
  if (env.KIKI_HOME?.trim()) {
    return path.join(env.KIKI_HOME.trim(), 'cache', 'kiki-anti-slop', 'sessions');
  }
  return path.join(tmpdir(), 'kiki-anti-slop-sessions');
}

function sessionStatePath(stateDir, sessionId) {
  const safe = createHash('sha256').update(String(sessionId || 'default')).digest('hex').slice(0, 24);
  return path.join(stateDir, `${safe}.json`);
}

function pruneStaleSessionStates(stateDir) {
  try {
    const entries = readdirSync(stateDir);
    if (entries.length < 40) return;
    const cutoff = Date.now() - STATE_TTL_MS;
    let removed = 0;
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const full = path.join(stateDir, entry);
      try {
        if (statSync(full).mtimeMs < cutoff) {
          unlinkSync(full);
          removed++;
          if (removed >= 20) break;
        }
      } catch {
        // Ignore individual file errors.
      }
    }
  } catch {
    // Ignore cleanup errors.
  }
}

/**
 * Filter warnings against per-session deduplication (`(session, file, rule)`) and session budget.
 */
export function filterAndRecordSessionWarnings(sessionId, targetPath, warnings, maxWarningsPerSession, env = process.env) {
  if (warnings.length === 0) return [];
  const stateDir = resolveStateDir(env);
  const filePath = sessionStatePath(stateDir, sessionId);
  const fileKey = normalizePathForCompare(targetPath);

  let state = { shownWarnings: [], warningCount: 0 };
  try {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        state = {
          shownWarnings: Array.isArray(parsed.shownWarnings)
            ? parsed.shownWarnings.filter((item) => typeof item === 'string')
            : [],
          warningCount: typeof parsed.warningCount === 'number' && Number.isFinite(parsed.warningCount)
            ? parsed.warningCount
            : 0,
        };
      }
    }
  } catch {
    state = { shownWarnings: [], warningCount: 0 };
  }

  const shownSet = new Set(state.shownWarnings);
  const fresh = [];
  for (const warning of warnings) {
    if (state.warningCount >= maxWarningsPerSession) break;
    const key = `${fileKey}::${warning.id}`;
    if (shownSet.has(key)) continue;
    shownSet.add(key);
    state.shownWarnings.push(key);
    state.warningCount += 1;
    fresh.push(warning);
  }

  if (fresh.length > 0) {
    try {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(filePath, JSON.stringify(state), 'utf8');
      pruneStaleSessionStates(stateDir);
    } catch {
      // Fail-open if state cannot be persisted.
    }
  }

  return fresh;
}

function formatFindings(findings, heading) {
  const lines = [heading];
  for (const item of findings) {
    lines.push(`- [${item.id}] (${item.file}): ${item.message}`);
    if (item.snippet) {
      lines.push(`  Line: ${item.snippet}`);
    }
    if (item.fix) {
      lines.push(`  Fix: ${item.fix}`);
    }
  }
  return lines.join('\n');
}

/**
 * Evaluate a Kiki PreToolUse payload and return the exact Kiki HookJsonOutput object or null to allow silently.
 */
export function evaluatePreToolUse(payload, env = process.env) {
  if (isRemoteExecution(payload)) return null;
  const settings = resolvePluginSettings(env);
  if (settings.mode === 'off') return null;

  const delta = extractEditDelta(payload);
  if (!delta) return null;

  const guardrails = loadWorkspaceGuardrails(delta.targetPath, delta.cwd);
  const blocks = [];
  const warns = [];

  if (guardrails) {
    const projectRes = evaluateProjectRules(guardrails, delta);
    blocks.push(...projectRes.blocks);
    warns.push(...projectRes.warns);
  }

  if (settings.mode === 'project_and_warn' || settings.mode === 'strict') {
    const builtinRes = evaluateBuiltinRules(delta, settings.mode);
    blocks.push(...builtinRes.blocks);
    warns.push(...builtinRes.warns);
  }

  if (blocks.length > 0) {
    const reason = formatFindings(blocks, '[kiki-anti-slop] Blocked by guardrail rule:');
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    };
  }

  if (warns.length > 0) {
    const sessionId = typeof payload?.session_id === 'string' ? payload.session_id : 'default';
    const fresh = filterAndRecordSessionWarnings(
      sessionId,
      delta.targetPath,
      warns,
      settings.maxWarningsPerSession,
      env,
    );
    if (fresh.length === 0) return null;
    const message = formatFindings(
      fresh,
      '[kiki-anti-slop] Non-blocking reminder (shown once per file/rule in this session):',
    );
    return { message };
  }

  return null;
}
