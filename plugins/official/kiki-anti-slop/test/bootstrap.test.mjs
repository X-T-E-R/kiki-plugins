import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { initProject, listStacks, migrateProject } from '../skills/anti-slop-bootstrap/scripts/bootstrap.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const BOOTSTRAP_CLI = path.resolve(TEST_DIR, '..', 'skills', 'anti-slop-bootstrap', 'scripts', 'bootstrap.mjs');

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function runCmd(cmd, args, cwd, opts = {}) {
  const isWinBatch = process.platform === 'win32' && (cmd === 'pnpm' || cmd === 'npm');
  const spawnCmd = isWinBatch ? 'cmd.exe' : cmd;
  const spawnArgs = isWinBatch ? ['/d', '/s', '/c', cmd, ...args] : args;
  const res = spawnSync(spawnCmd, spawnArgs, {
    cwd,
    encoding: 'utf8',
    timeout: opts.timeout ?? 180_000,
    env: { ...process.env, ...opts.env },
  });
  return res;
}

test('bootstrap CLI lists all 4 stacks and refuses to overwrite without --force', () => {
  const stacks = listStacks().map((s) => s.id);
  assert.deepEqual(stacks, ['ts-node', 'ts-react', 'python', 'rust']);

  const cliList = runCmd(process.execPath, [BOOTSTRAP_CLI, 'list'], TEST_DIR);
  assert.equal(cliList.status, 0);
  assert.match(cliList.stdout, /ts-node/);
  assert.match(cliList.stdout, /ts-react/);
  assert.match(cliList.stdout, /python/);
  assert.match(cliList.stdout, /rust/);

  const dir = makeTempDir('kiki-anti-slop-overwrite-');
  try {
    initProject({ stack: 'ts-node', dir, name: 'demo-svc' });
    assert.ok(existsSync(path.join(dir, 'AGENTS.md')));
    assert.ok(existsSync(path.join(dir, '.gitignore')));
    assert.throws(() => initProject({ stack: 'ts-node', dir, name: 'demo-svc' }), /Refusing to overwrite/);
    const forced = initProject({ stack: 'ts-node', dir, name: 'demo-svc', force: true });
    assert.ok(forced.written.includes('package.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate diff ratchet ignores legacy debt and blocks newly introduced slop in a real git repo', () => {
  const dir = makeTempDir('kiki-anti-slop-migrate-');
  try {
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    mkdirSync(path.join(dir, 'test'), { recursive: true });

    // Seed a legacy repo with pre-existing debt on main
    const legacyLines = [
      'export const legacyCast = ("x" as unknown as number);',
      ...Array.from({ length: 1005 }, (_, i) => `export const row_${i} = ${i};`),
    ];
    writeFileSync(path.join(dir, 'src', 'monolith.ts'), legacyLines.join('\n') + '\n', 'utf8');
    writeFileSync(path.join(dir, 'test', 'legacy.test.ts'), 'export const ok = true;\n', 'utf8');

    assert.equal(runCmd('git', ['init', '-b', 'main'], dir).status, 0);
    assert.equal(runCmd('git', ['config', 'user.email', 'test@example.test'], dir).status, 0);
    assert.equal(runCmd('git', ['config', 'user.name', 'Test User'], dir).status, 0);
    assert.equal(runCmd('git', ['add', '.'], dir).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'chore: legacy baseline'], dir).status, 0);

    // Install ratchet + guardrails starter
    const migrated = migrateProject({ dir, withGuardrails: true });
    assert.ok(migrated.written.includes('scripts/check-diff-slop.mjs'));
    assert.ok(migrated.written.includes('.kiki/guardrails.json'));

    // Clean baseline with legacy debt untouched -> exits 0
    const cleanRun = runCmd(process.execPath, ['scripts/check-diff-slop.mjs', '--base', 'main'], dir);
    assert.equal(cleanRun.status, 0, `Expected clean ratchet run, got stderr:\n${cleanRun.stderr}`);

    // Now add all 5 kinds of new slop on a feature branch
    assert.equal(runCmd('git', ['checkout', '-b', 'feat/slop'], dir).status, 0);
    const extraLines = Array.from({ length: 45 }, (_, i) => `export const extra_${i} = ${i};`).join('\n');
    writeFileSync(
      path.join(dir, 'src', 'monolith.ts'),
      readFileSync(path.join(dir, 'src', 'monolith.ts'), 'utf8') + extraLines + '\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'src', 'new-feature.ts'),
      [
        'export function badCast(x: string): number { return x as unknown as number; }',
        '// oxlint-disable-next-line no-console',
        'export function leak(user: { secret: string; name: string }) {',
        '  const { secret, ...rest } = user;',
        '  return rest;',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'test', 'legacy.test.ts'),
      "import { vi } from 'vitest';\nvi.mock('../src/monolith');\nexport const ok = true;\n",
      'utf8',
    );

    const redRun = runCmd(process.execPath, ['scripts/check-diff-slop.mjs', '--base', 'main', '--json'], dir);
    assert.equal(redRun.status, 1, 'Expected ratchet to fail on newly introduced slop');
    const report = JSON.parse(redRun.stdout);
    const rulesHit = new Set(report.violations.map((v) => v.rule));
    assert.ok(rulesHit.has('diff/no-double-type-assertion'));
    assert.ok(rulesHit.has('diff/no-unjustified-suppression'));
    assert.ok(rulesHit.has('diff/no-relative-module-mock'));
    assert.ok(rulesHit.has('diff/no-denylist-object-spread'));
    assert.ok(rulesHit.has('diff/no-monolith-growth'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const RUN_EXTERNAL_E2E = process.env.KIKI_ANTI_SLOP_E2E === '1';
const EXTERNAL_E2E_OPT = RUN_EXTERNAL_E2E
  ? {}
  : { skip: 'Set KIKI_ANTI_SLOP_E2E=1 to run network/external-toolchain scaffold E2E' };

test('initProject scaffolds all 4 stacks offline with valid JSON, rendered placeholders, and vendored anti_slop', () => {
  for (const stack of ['ts-node', 'ts-react', 'python', 'rust']) {
    const dir = makeTempDir(`kiki-anti-slop-offline-${stack}-`);
    try {
      const res = initProject({ stack, dir, name: `demo-${stack}` });
      assert.ok(res.written.length > 0, `${stack} should write scaffold files`);
      assert.ok(existsSync(path.join(dir, 'AGENTS.md')), `${stack} should render AGENTS.md`);
      assert.ok(existsSync(path.join(dir, '.gitignore')), `${stack} should render .gitignore`);
      if (stack === 'ts-node' || stack === 'ts-react') {
        const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
        assert.equal(pkg.name, `demo-${stack}`);
        JSON.parse(readFileSync(path.join(dir, 'tsconfig.json'), 'utf8'));
        JSON.parse(readFileSync(path.join(dir, 'knip.json'), 'utf8'));
      } else if (stack === 'python') {
        const pyproject = readFileSync(path.join(dir, 'pyproject.toml'), 'utf8');
        assert.match(pyproject, /demo-python/);
        assert.ok(existsSync(path.join(dir, 'src', 'demo_python', '__init__.py')));
        assert.ok(existsSync(path.join(dir, 'tools', 'anti_slop', 'LICENSE')));
      } else if (stack === 'rust') {
        const cargo = readFileSync(path.join(dir, 'Cargo.toml'), 'utf8');
        assert.match(cargo, /name\s*=\s*"demo_rust"/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('ts-node template real Windows e2e: starter passes typecheck + lint + knip + test', EXTERNAL_E2E_OPT, () => {
  const dir = makeTempDir('kiki-anti-slop-verify-node-');
  try {
    initProject({ stack: 'ts-node', dir, name: 'verify-node-svc' });

    const install = runCmd('pnpm', ['install'], dir, { timeout: 180_000 });
    assert.equal(install.status, 0, `pnpm install failed:\n${install.stdout}\n${install.stderr}`);

    const check = runCmd('pnpm', ['run', 'check'], dir);
    assert.equal(
      check.status,
      0,
      `Starter ts-node check failed:\nSTDOUT:\n${check.stdout}\nSTDERR:\n${check.stderr}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ts-react template real Windows e2e: starter green -> deliberate slop red (double cast + pseudo useEffect + orphan component) -> fixed green', EXTERNAL_E2E_OPT, () => {
  const dir = makeTempDir('kiki-anti-slop-verify-react-');
  try {
    initProject({ stack: 'ts-react', dir, name: 'verify-react-app' });

    const install = runCmd('pnpm', ['install'], dir, { timeout: 180_000 });
    assert.equal(install.status, 0, `pnpm install failed:\n${install.stdout}\n${install.stderr}`);

    // 1. Starter passes full check (typecheck + lint + knip --production + test)
    const greenStart = runCmd('pnpm', ['run', 'check'], dir);
    assert.equal(
      greenStart.status,
      0,
      `Starter ts-react check failed:\nSTDOUT:\n${greenStart.stdout}\nSTDERR:\n${greenStart.stderr}`,
    );

    // 2. Deliberately inject: (a) double cast, (b) pseudo useEffect derived state, (c) test-only unmounted orphan component
    writeFileSync(
      path.join(dir, 'src', 'OrphanWidget.tsx'),
      [
        "import { useEffect, useState, type JSX } from 'react';",
        '',
        'export function castEscape(raw: string): number {',
        '  return raw as unknown as number;',
        '}',
        '',
        'export function OrphanWidget({ first, last }: { first: string; last: string }): JSX.Element {',
        "  const [full, setFull] = useState('');",
        '  useEffect(() => {',
        '    setFull(`${first} ${last}`);',
        '  }, [first, last]);',
        '  return <section>{full}</section>;',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'test', 'OrphanWidget.test.tsx'),
      [
        "import { match } from 'node:assert/strict';",
        "import { test } from 'node:test';",
        "import { renderToStaticMarkup } from 'react-dom/server';",
        '',
        "import { OrphanWidget } from '../src/OrphanWidget.tsx';",
        '',
        "void test('renders orphan widget', () => {",
        '  match(renderToStaticMarkup(<OrphanWidget first="A" last="B" />), /section/);',
        '});',
      ].join('\n') + '\n',
      'utf8',
    );

    const redLint = runCmd('pnpm', ['run', 'lint'], dir);
    assert.notEqual(redLint.status, 0, 'oxlint must fail on double cast + pseudo useEffect');
    const lintCombined = `${redLint.stdout}\n${redLint.stderr}`;
    assert.match(lintCombined, /quality\(no-chained-type-assertions\)/);
    assert.match(lintCombined, /react-you-might-not-need-an-effect\(no-derived-state\)/);

    const redKnip = runCmd('pnpm', ['run', 'knip'], dir);
    assert.notEqual(redKnip.status, 0, 'knip --production must catch unmounted test-only OrphanWidget.tsx');
    const knipCombined = `${redKnip.stdout}\n${redKnip.stderr}`;
    assert.match(knipCombined, /OrphanWidget\.tsx/);

    // 3. Fix all 3 issues (remove cast, compute derived state in render, wire OrphanWidget into src/App.tsx) -> full check green!
    writeFileSync(
      path.join(dir, 'src', 'OrphanWidget.tsx'),
      [
        "import type { JSX } from 'react';",
        '',
        'export function OrphanWidget({ first, last }: { first: string; last: string }): JSX.Element {',
        '  const full = `${first} ${last}`.trim();',
        '  return <section>{full}</section>;',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'src', 'App.tsx'),
      [
        "import type { JSX } from 'react';",
        '',
        "import { OrphanWidget } from './OrphanWidget.tsx';",
        '',
        'export interface AppProps {',
        '  readonly firstName: string;',
        '  readonly lastName: string;',
        '}',
        '',
        'export function App({ firstName, lastName }: AppProps): JSX.Element {',
        '  const fullName = `${firstName} ${lastName}`.trim();',
        '  return (',
        '    <main>',
        '      <h1>{fullName}</h1>',
        '      <OrphanWidget first={firstName} last={lastName} />',
        '    </main>',
        '  );',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'test', 'App.test.tsx'),
      [
        "import { equal } from 'node:assert/strict';",
        "import { test } from 'node:test';",
        "import { renderToStaticMarkup } from 'react-dom/server';",
        '',
        "import { App } from '../src/App.tsx';",
        '',
        "void test('App renders derived full name and wired widget', () => {",
        '  const html = renderToStaticMarkup(<App firstName="Ada" lastName="Lovelace" />);',
        '  equal(html, \'<main><h1>Ada Lovelace</h1><section>Ada Lovelace</section></main>\');',
        '});',
      ].join('\n') + '\n',
      'utf8',
    );

    const greenAfterFix = runCmd('pnpm', ['run', 'check'], dir);
    assert.equal(
      greenAfterFix.status,
      0,
      `Fixed ts-react check failed:\nSTDOUT:\n${greenAfterFix.stdout}\nSTDERR:\n${greenAfterFix.stderr}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('python template real Windows e2e: starter green -> bare except: pass + Any/cast red -> fixed green', EXTERNAL_E2E_OPT, () => {
  const dir = makeTempDir('kiki-anti-slop-verify-py-');
  try {
    initProject({ stack: 'python', dir, name: 'verify-py-app' });

    // 1. Starter passes ruff, vendored anti-slop-py, and unittest
    const ruffClean = runCmd('ruff', ['check', '.'], dir);
    assert.equal(ruffClean.status, 0, `ruff failed on starter:\n${ruffClean.stdout}\n${ruffClean.stderr}`);

    const antiSlopClean = runCmd('uv', ['run', '--no-project', '--python', '3.12', 'python', 'tools/anti_slop', 'src/', 'tests/'], dir);
    assert.equal(
      antiSlopClean.status,
      0,
      `anti-slop-py failed on starter:\n${antiSlopClean.stdout}\n${antiSlopClean.stderr}`,
    );

    const unittestClean = runCmd(
      'uv',
      ['run', '--no-project', '--python', '3.12', 'python', '-m', 'unittest', 'discover', '-s', 'tests'],
      dir,
      { env: { PYTHONPATH: path.join(dir, 'src') } },
    );
    assert.equal(
      unittestClean.status,
      0,
      `unittest failed on starter:\n${unittestClean.stdout}\n${unittestClean.stderr}`,
    );

    // 2. Deliberately inject bare `except: pass` + `Any` parameter + chained `cast`
    const badMod = path.join(dir, 'src', 'verify_py_app', 'sloppy.py');
    writeFileSync(
      badMod,
      [
        'from typing import Any, cast',
        '',
        'def swallow_and_cast(payload: Any) -> int:',
        '    try:',
        '        return cast(int, cast(object, payload))',
        '    except:',
        '        pass',
        '    return 0',
      ].join('\n') + '\n',
      'utf8',
    );

    const ruffRed = runCmd('ruff', ['check', '.'], dir);
    assert.notEqual(ruffRed.status, 0, 'ruff must fail on bare except: pass');
    assert.match(`${ruffRed.stdout}\n${ruffRed.stderr}`, /E722/);

    const antiSlopRed = runCmd('uv', ['run', '--no-project', '--python', '3.12', 'python', 'tools/anti_slop', 'src/', 'tests/'], dir);
    assert.notEqual(antiSlopRed.status, 0, 'vendored anti-slop-py must fail on Any + chained cast');
    const asOutput = `${antiSlopRed.stdout}\n${antiSlopRed.stderr}`;
    assert.match(asOutput, /no-any-parameters/);
    assert.match(asOutput, /no-chained-casts/);

    // 3. Fix sloppy module -> ruff + anti-slop-py both green
    writeFileSync(
      badMod,
      [
        'def parse_positive_int(raw: str) -> int:',
        '    value = int(raw)',
        '    if value < 0:',
        '        raise ValueError("value must be non-negative")',
        '    return value',
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(runCmd('ruff', ['check', '.'], dir).status, 0);
    assert.equal(
      runCmd('uv', ['run', '--no-project', '--python', '3.12', 'python', 'tools/anti_slop', 'src/', 'tests/'], dir).status,
      0,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rust template real Windows e2e: starter passes cargo clippy -D warnings & cargo test, todo!() fails clippy', EXTERNAL_E2E_OPT, () => {
  const dir = makeTempDir('kiki-anti-slop-verify-rs-');
  try {
    initProject({ stack: 'rust', dir, name: 'verify_rs_crate' });

    const clippyClean = runCmd('cargo', ['clippy', '--all-targets', '--', '-D', 'warnings'], dir);
    assert.equal(
      clippyClean.status,
      0,
      `cargo clippy failed on starter:\n${clippyClean.stdout}\n${clippyClean.stderr}`,
    );
    const cargoTest = runCmd('cargo', ['test'], dir);
    assert.equal(cargoTest.status, 0, `cargo test failed:\n${cargoTest.stdout}\n${cargoTest.stderr}`);

    // Inject todo!() -> clippy -D warnings must reject it
    const libRs = path.join(dir, 'src', 'lib.rs');
    const original = readFileSync(libRs, 'utf8');
    writeFileSync(libRs, original + '\npub fn unimplemented_branch() { todo!(); }\n', 'utf8');
    const clippyRed = runCmd('cargo', ['clippy', '--all-targets', '--', '-D', 'warnings'], dir);
    assert.notEqual(clippyRed.status, 0, 'cargo clippy -D warnings must reject todo!()');
    assert.match(`${clippyRed.stdout}\n${clippyRed.stderr}`, /clippy::todo/);

    // Restore -> green
    writeFileSync(libRs, original, 'utf8');
    assert.equal(runCmd('cargo', ['clippy', '--all-targets', '--', '-D', 'warnings'], dir).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
