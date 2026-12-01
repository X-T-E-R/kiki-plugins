#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_ROOT = path.resolve(SCRIPT_DIR, '..', 'templates');

export const STACKS = {
  'ts-node': 'Strict Node 24 TypeScript (Cloudflare oxlint + quality/* + landmines testing + strict tsconfig + knip --production)',
  'ts-react': 'Strict React 19 TypeScript (ts-node + react-you-might-not-need-an-effect 9 rules + React entry! knip graph)',
  python: 'Strict Python 3.12+ (Ruff BLE/TRY/B/UP/SIM/RUF/ASYNC + Pyright strict + vendored MIT anti-slop-py)',
  rust: 'Strict Rust Edition 2024 (Oxc + Biome Cargo [lints.rust] & [lints.clippy] baseline)',
};

const TEXT_EXTENSIONS = new Set([
  '.json', '.ts', '.tsx', '.mts', '.js', '.mjs', '.md', '.toml', '.py', '.rs', '.txt', '.gitignore', '.tmpl',
]);

function normalizePackageName(rawName, fallbackDir) {
  const base = (rawName && rawName.trim().length > 0 ? rawName.trim() : path.basename(path.resolve(fallbackDir)))
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base.length > 0 ? base : 'app';
}

function toPythonPackageName(pkgName) {
  const cleaned = pkgName.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) return 'app_pkg';
  return /^[0-9]/.test(cleaned) ? `pkg_${cleaned}` : cleaned;
}

function toRustCrateName(pkgName) {
  const cleaned = pkgName.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) return 'app_crate';
  return /^[0-9]/.test(cleaned) ? `crate_${cleaned}` : cleaned;
}

function collectFiles(rootDir, baseDir = rootDir) {
  const out = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, baseDir));
    } else if (entry.isFile()) {
      out.push({
        source: full,
        rel: path.relative(baseDir, full),
      });
    }
  }
  return out;
}

function applyPlaceholders(text, tokens) {
  let out = text;
  for (const [key, value] of Object.entries(tokens)) {
    out = out.replaceAll(key, value);
  }
  return out;
}

function resolveDestRel(rel, tokens) {
  let out = rel;
  for (const [key, value] of Object.entries(tokens)) {
    out = out.replaceAll(key, value);
  }
  if (out.endsWith('.tmpl')) {
    out = out.slice(0, -'.tmpl'.length);
  }
  if (path.basename(out) === '_gitignore') {
    out = path.join(path.dirname(out), '.gitignore');
  }
  return out;
}

function isTextFile(filePath) {
  const base = path.basename(filePath);
  if (base === 'LICENSE' || base === '_gitignore') return true;
  return TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/**
 * Scaffold one strict 0->1 template into targetDir.
 */
export function initProject({ stack, dir, name, force = false }) {
  if (!Object.hasOwn(STACKS, stack)) {
    throw new Error(`Unknown stack "${stack}". Valid stacks: ${Object.keys(STACKS).join(', ')}`);
  }
  const targetDir = path.resolve(dir);
  const templateDir = path.join(TEMPLATES_ROOT, stack);
  if (!existsSync(templateDir) || !statSync(templateDir).isDirectory()) {
    throw new Error(`Template directory missing for stack "${stack}": ${templateDir}`);
  }

  const pkgName = normalizePackageName(name, targetDir);
  const tokens = {
    '{{PACKAGE_NAME}}': pkgName,
    '{{PYTHON_PACKAGE}}': toPythonPackageName(pkgName),
    '{{RUST_CRATE}}': toRustCrateName(pkgName),
  };

  const entries = collectFiles(templateDir);
  const conflicts = [];
  const planned = entries.map((entry) => {
    const destRel = resolveDestRel(entry.rel, tokens);
    const dest = path.join(targetDir, destRel);
    if (existsSync(dest)) conflicts.push(destRel);
    return { ...entry, destRel, dest };
  });

  if (conflicts.length > 0 && !force) {
    throw new Error(
      `Refusing to overwrite ${conflicts.length} existing file(s) without --force:\n  ${conflicts.slice(0, 10).join('\n  ')}`,
    );
  }

  mkdirSync(targetDir, { recursive: true });
  const written = [];
  for (const item of planned) {
    mkdirSync(path.dirname(item.dest), { recursive: true });
    const shouldRender = isTextFile(item.source) && !item.rel.replaceAll('\\', '/').startsWith('tools/anti_slop/');
    if (shouldRender) {
      const content = applyPlaceholders(readFileSync(item.source, 'utf8'), tokens);
      writeFileSync(item.dest, content, 'utf8');
    } else {
      copyFileSync(item.source, item.dest);
    }
    written.push(item.destRel.replaceAll('\\', '/'));
  }

  return { stack, targetDir, packageName: pkgName, written };
}

/**
 * Install the zero-noise merge-base diff ratchet (and optional .kiki/guardrails.json) into an existing repo.
 */
export function migrateProject({ dir, withGuardrails = false, force = false }) {
  const targetDir = path.resolve(dir);
  const ratchetDir = path.join(TEMPLATES_ROOT, 'ratchet');
  const copies = [
    {
      source: path.join(ratchetDir, 'check-diff-slop.mjs'),
      destRel: path.join('scripts', 'check-diff-slop.mjs'),
    },
  ];
  if (withGuardrails) {
    copies.push({
      source: path.join(ratchetDir, 'guardrails.example.json'),
      destRel: path.join('.kiki', 'guardrails.json'),
    });
  }

  const conflicts = copies.filter((item) => existsSync(path.join(targetDir, item.destRel)));
  if (conflicts.length > 0 && !force) {
    throw new Error(
      `Refusing to overwrite existing file(s) without --force:\n  ${conflicts.map((c) => c.destRel).join('\n  ')}`,
    );
  }

  mkdirSync(targetDir, { recursive: true });
  const written = [];
  for (const item of copies) {
    const dest = path.join(targetDir, item.destRel);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(item.source, dest);
    written.push(item.destRel.replaceAll('\\', '/'));
  }

  return { targetDir, written };
}

export function listStacks() {
  return Object.entries(STACKS).map(([id, description]) => ({ id, description }));
}

function printUsage() {
  process.stdout.write(
    [
      'Usage:',
      '  bootstrap.mjs list',
      '  bootstrap.mjs init --stack <ts-node|ts-react|python|rust> --dir <target> [--name <pkg>] [--force]',
      '  bootstrap.mjs migrate --dir <target> [--with-guardrails] [--force]',
      '',
    ].join('\n'),
  );
}

function runCli(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    printUsage();
    return 0;
  }

  if (command === 'list') {
    for (const item of listStacks()) {
      process.stdout.write(`${item.id.padEnd(10)} ${item.description}\n`);
    }
    return 0;
  }

  if (command === 'init') {
    const { values } = parseArgs({
      args: rest,
      options: {
        stack: { type: 'string', short: 's' },
        dir: { type: 'string', short: 'd' },
        name: { type: 'string', short: 'n' },
        force: { type: 'boolean', short: 'f', default: false },
      },
      strict: true,
    });
    if (!values.stack || !values.dir) {
      throw new Error('init requires --stack <ts-node|ts-react|python|rust> and --dir <target>');
    }
    const result = initProject({
      stack: values.stack,
      dir: values.dir,
      name: values.name,
      force: Boolean(values.force),
    });
    process.stdout.write(
      `Scaffolded "${result.stack}" project "${result.packageName}" in ${result.targetDir} (${result.written.length} files).\n`,
    );
    return 0;
  }

  if (command === 'migrate') {
    const { values } = parseArgs({
      args: rest,
      options: {
        dir: { type: 'string', short: 'd' },
        'with-guardrails': { type: 'boolean', default: false },
        force: { type: 'boolean', short: 'f', default: false },
      },
      strict: true,
    });
    if (!values.dir) {
      throw new Error('migrate requires --dir <target>');
    }
    const result = migrateProject({
      dir: values.dir,
      withGuardrails: Boolean(values['with-guardrails']),
      force: Boolean(values.force),
    });
    process.stdout.write(
      `Installed diff ratchet into ${result.targetDir}:\n${result.written.map((f) => `  - ${f}`).join('\n')}\n`,
    );
    return 0;
  }

  throw new Error(`Unknown command "${command}"`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(runCli(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
