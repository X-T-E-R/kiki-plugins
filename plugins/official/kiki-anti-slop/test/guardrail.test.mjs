import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.resolve(TEST_DIR, '..', 'lib', 'guardrail-hook.mjs');

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function runHook(stdinText, extraEnv = {}) {
  const start = performance.now();
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: stdinText,
    encoding: 'utf8',
    env: {
      ...process.env,
      KIKI_HOME: '',
      KIKI_ANTI_SLOP_MODE: '',
      KIKI_ANTI_SLOP_REVIEW_HARNESS: '',
      ...extraEnv,
    },
  });
  const elapsedMs = performance.now() - start;
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    elapsedMs,
  };
}

test('project .kiki/guardrails.json blocks matching edits and fixes hookify pipe-literal trap', () => {
  const dir = makeTempDir('kiki-anti-slop-proj-');
  const stateDir = path.join(dir, '.state');
  try {
    mkdirSync(path.join(dir, '.kiki'), { recursive: true });
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(
      path.join(dir, '.kiki', 'guardrails.json'),
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'project/no-raw-sql',
            action: 'block',
            include: ['src/**/*.ts'],
            exclude: ['**/*.test.ts'],
            match: {
              regex: '\\bquery\\s*\\(\\s*`[^`]*\\$\\{',
              notContainsLiterals: ['SQL_SAFE', 'PREPARED_OK'],
            },
            message: 'No interpolated SQL templates.',
            fix: 'Use parameterized query bindings.',
          },
          {
            id: 'project/warn-console',
            action: 'warn',
            include: ['src/**/*.ts'],
            match: {
              anyOfLiterals: ['console.log(', 'console.debug('],
            },
            message: 'Use structured logger instead of console.',
            fix: 'Import logger from src/logger.ts.',
          },
        ],
      }),
      'utf8',
    );

    // 1. Violating block rule -> Kiki PreToolUse permissionDecision: "deny"
    const blockPayload = {
      hook_event_name: 'PreToolUse',
      session_id: 'sess-block-1',
      cwd: dir,
      tool_name: 'Write',
      tool_input: {
        path: path.join(dir, 'src', 'repo.ts'),
        content: 'export function run(id: string) { return db.query(`SELECT * FROM users WHERE id = ${id}`); }\n',
      },
    };
    const res1 = runHook(JSON.stringify(blockPayload), { KIKI_ANTI_SLOP_STATE_DIR: stateDir });
    assert.equal(res1.status, 0);
    const parsed1 = JSON.parse(res1.stdout);
    assert.equal(parsed1.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.equal(parsed1.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(parsed1.hookSpecificOutput?.permissionDecisionReason ?? '', /project\/no-raw-sql/);
    assert.match(parsed1.hookSpecificOutput?.permissionDecisionReason ?? '', /parameterized query bindings/);

    // 2. Exemption via ANY literal in notContainsLiterals array (unlike hookify's literal `a|b` bug)
    const exemptPayload = {
      ...blockPayload,
      tool_input: {
        path: path.join(dir, 'src', 'repo.ts'),
        content: '/* PREPARED_OK */ export function run(id: string) { return db.query(`SELECT ${id}`); }\n',
      },
    };
    const resExempt = runHook(JSON.stringify(exemptPayload), { KIKI_ANTI_SLOP_STATE_DIR: stateDir });
    assert.equal(resExempt.status, 0);
    assert.equal(resExempt.stdout, '');

    // 3. Project warn rule emits Kiki `{ message }` (strict schema compliant, non-blocking)
    const warnPayload = {
      hook_event_name: 'PreToolUse',
      session_id: 'sess-warn-1',
      cwd: dir,
      tool_name: 'Write',
      tool_input: {
        path: path.join(dir, 'src', 'app.ts'),
        content: 'export function ping() { console.log("ok"); }\n',
      },
    };
    const resWarn = runHook(JSON.stringify(warnPayload), { KIKI_ANTI_SLOP_STATE_DIR: stateDir });
    assert.equal(resWarn.status, 0);
    const parsedWarn = JSON.parse(resWarn.stdout);
    assert.equal(parsedWarn.hookSpecificOutput, undefined);
    assert.equal(Object.hasOwn(parsedWarn, 'systemMessage'), false);
    assert.match(parsedWarn.message ?? '', /project\/warn-console/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Edit on legacy file with pre-existing double cast triggers zero false positives when editing another line', () => {
  const dir = makeTempDir('kiki-anti-slop-legacy-');
  const stateDir = path.join(dir, '.state');
  try {
    const file = path.join(dir, 'legacy.ts');
    const payload = {
      hook_event_name: 'PreToolUse',
      session_id: 'sess-legacy-1',
      cwd: dir,
      tool_name: 'Edit',
      tool_input: {
        path: file,
        old_string: 'const legacy = raw as unknown as LegacyType;\nconst count = 1;\n',
        new_string: 'const legacy = raw as unknown as LegacyType;\nconst count = 2;\n',
      },
    };
    const res = runHook(JSON.stringify(payload), {
      KIKI_ANTI_SLOP_STATE_DIR: stateDir,
      KIKI_ANTI_SLOP_MODE: 'project_and_warn',
    });
    assert.equal(res.status, 0);
    assert.equal(res.stdout, '', 'Pre-existing `as unknown as` in untouched context line must not trigger');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Newly added double cast emits gentle once-per-session warning and deduplicates on 2nd edit', () => {
  const dir = makeTempDir('kiki-anti-slop-dedup-');
  const stateDir = path.join(dir, '.state');
  try {
    const file = path.join(dir, 'feature.ts');
    const payload = {
      hook_event_name: 'PreToolUse',
      session_id: 'sess-dedup-1',
      cwd: dir,
      tool_name: 'Edit',
      tool_input: {
        path: file,
        old_string: 'export function parse(v: string) {\n  return v;\n}\n',
        new_string: 'export function parse(v: string) {\n  return v as unknown as number;\n}\n',
      },
    };

    const first = runHook(JSON.stringify(payload), {
      KIKI_ANTI_SLOP_STATE_DIR: stateDir,
      KIKI_ANTI_SLOP_MODE: 'project_and_warn',
    });
    assert.equal(first.status, 0);
    const parsed = JSON.parse(first.stdout);
    assert.equal(parsed.hookSpecificOutput, undefined, 'Default mode must warn without blocking');
    assert.match(parsed.message ?? '', /builtin\/no-double-type-assertion/);

    // Second identical trigger for same (session, file, rule) -> silent deduplication
    const second = runHook(JSON.stringify(payload), {
      KIKI_ANTI_SLOP_STATE_DIR: stateDir,
      KIKI_ANTI_SLOP_MODE: 'project_and_warn',
    });
    assert.equal(second.status, 0);
    assert.equal(second.stdout, '', 'Duplicate warning in same session/file/rule must be suppressed');

    // In strict mode, built-in rules block consistently (not suppressed by shownWarnings)
    const strict = runHook(JSON.stringify(payload), {
      KIKI_ANTI_SLOP_STATE_DIR: stateDir,
      KIKI_ANTI_SLOP_MODE: 'strict',
    });
    assert.equal(strict.status, 0);
    const strictParsed = JSON.parse(strict.stdout);
    assert.equal(strictParsed.hookSpecificOutput?.permissionDecision, 'deny');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Built-in rules catch unjustified lint disable, Python bare except: pass, and Rust todo!() while respecting justifications and test files', () => {
  const dir = makeTempDir('kiki-anti-slop-builtins-');
  const stateDir = path.join(dir, '.state');
  try {
    const env = { KIKI_ANTI_SLOP_STATE_DIR: stateDir, KIKI_ANTI_SLOP_MODE: 'project_and_warn' };

    // Unjustified oxlint-disable -> warns
    const bareDisable = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-b1',
        cwd: dir,
        tool_name: 'Write',
        tool_input: {
          path: path.join(dir, 'a.ts'),
          content: '// oxlint-disable-next-line no-console\nconsole.log(1);\n',
        },
      }),
      env,
    );
    assert.equal(bareDisable.status, 0);
    assert.match(JSON.parse(bareDisable.stdout).message, /builtin\/no-unjustified-lint-disable/);

    // Justified oxlint-disable with `-- reason` -> clean
    const justifiedDisable = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-b2',
        cwd: dir,
        tool_name: 'Write',
        tool_input: {
          path: path.join(dir, 'b.ts'),
          content: '// oxlint-disable-next-line no-console -- CLI startup banner\nconsole.log(1);\n',
        },
      }),
      env,
    );
    assert.equal(justifiedDisable.status, 0);
    assert.equal(justifiedDisable.stdout, '');

    // String literal mentioning @ts-ignore (not in a comment) -> clean
    const stringMention = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-b2b',
        cwd: dir,
        tool_name: 'Write',
        tool_input: {
          path: path.join(dir, 'c.ts'),
          content: "export const help = 'Never use @ts-ignore or oxlint-disable without reason';\n",
        },
      }),
      env,
    );
    assert.equal(stringMention.status, 0);
    assert.equal(stringMention.stdout, '');

    // Python two-line bare except: pass -> warns
    const pyBare = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-b3',
        cwd: dir,
        tool_name: 'Write',
        tool_input: {
          path: path.join(dir, 'worker.py'),
          content: 'def run():\n    try:\n        do_work()\n    except:\n        pass\n',
        },
      }),
      env,
    );
    assert.equal(pyBare.status, 0);
    assert.match(JSON.parse(pyBare.stdout).message, /builtin\/no-python-bare-except-pass/);

    // Rust todo!() in src/ -> warns, in tests/ -> skipped
    const rsSrc = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-b4',
        cwd: dir,
        tool_name: 'Write',
        tool_input: {
          path: path.join(dir, 'src', 'lib.rs'),
          content: 'pub fn handle() { todo!(); }\n',
        },
      }),
      env,
    );
    assert.equal(rsSrc.status, 0);
    assert.match(JSON.parse(rsSrc.stdout).message, /builtin\/no-rust-todo-macro/);

    const rsTest = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-b5',
        cwd: dir,
        tool_name: 'Write',
        tool_input: {
          path: path.join(dir, 'tests', 'integration.rs'),
          content: 'fn helper() { todo!(); }\n',
        },
      }),
      env,
    );
    assert.equal(rsTest.status, 0);
    assert.equal(rsTest.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Reads [plugin_settings.kiki-anti-slop] from KIKI_HOME/config.toml and respects mode=off & project_only', () => {
  const dir = makeTempDir('kiki-anti-slop-cfg-');
  const kikiHome = path.join(dir, 'kiki-home');
  const stateDir = path.join(dir, '.state');
  try {
    mkdirSync(kikiHome, { recursive: true });
    writeFileSync(
      path.join(kikiHome, 'config.toml'),
      '[plugin_settings.kiki-anti-slop]\nmode = "project_only"\nmaxWarningsPerSession = 2\n',
      'utf8',
    );
    const payload = JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-cfg-1',
      cwd: dir,
      tool_name: 'Write',
      tool_input: {
        path: path.join(dir, 'x.ts'),
        content: 'export const x = (1 as unknown as string);\n',
      },
    });
    const env = {
      KIKI_HOME: kikiHome,
      KIKI_ANTI_SLOP_STATE_DIR: stateDir,
      KIKI_ANTI_SLOP_MODE: '',
    };
    const res = runHook(payload, env);
    assert.equal(res.status, 0);
    assert.equal(res.stdout, '', 'project_only must not emit built-in warnings when workspace has no guardrails.json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Fail-Open safety: malformed JSON, empty stdin, invalid regex, and corrupt guardrails.json always exit 0 silently', () => {
  const dir = makeTempDir('kiki-anti-slop-failopen-');
  const stateDir = path.join(dir, '.state');
  try {
    // 1. Malformed JSON stdin
    const badJson = runHook('{not valid json!!!', { KIKI_ANTI_SLOP_STATE_DIR: stateDir });
    assert.equal(badJson.status, 0);
    assert.equal(badJson.stdout, '');

    // 2. Empty stdin
    const empty = runHook('', { KIKI_ANTI_SLOP_STATE_DIR: stateDir });
    assert.equal(empty.status, 0);
    assert.equal(empty.stdout, '');

    // 3. Invalid regex inside .kiki/guardrails.json
    mkdirSync(path.join(dir, '.kiki'), { recursive: true });
    writeFileSync(
      path.join(dir, '.kiki', 'guardrails.json'),
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'broken-regex',
            action: 'block',
            match: { regex: '[unclosed(' },
            message: 'Should never crash',
          },
        ],
      }),
      'utf8',
    );
    const badRegex = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-fo-1',
        cwd: dir,
        tool_name: 'Write',
        tool_input: { path: path.join(dir, 'clean.ts'), content: 'export const ok = 1;\n' },
      }),
      { KIKI_ANTI_SLOP_STATE_DIR: stateDir },
    );
    assert.equal(badRegex.status, 0);
    assert.equal(badRegex.stdout, '');

    // 4. Corrupt JSON inside .kiki/guardrails.json
    writeFileSync(path.join(dir, '.kiki', 'guardrails.json'), '{broken', 'utf8');
    const corruptCfg = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-fo-2',
        cwd: dir,
        tool_name: 'Write',
        tool_input: { path: path.join(dir, 'clean.ts'), content: 'export const ok = 1;\n' },
      }),
      { KIKI_ANTI_SLOP_STATE_DIR: stateDir },
    );
    assert.equal(corruptCfg.status, 0);
    assert.equal(corruptCfg.stdout, '');

    // 5. Oversized >2 MiB payload short-circuits Fail-Open immediately without stalling
    const bigPayload = JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-fo-big',
      cwd: dir,
      tool_name: 'Write',
      tool_input: {
        path: path.join(dir, 'huge.ts'),
        content: 'export const x = (1 as unknown as string);\n' + 'a'.repeat(3 * 1024 * 1024),
      },
    });
    const bigRes = runHook(bigPayload, {
      KIKI_ANTI_SLOP_STATE_DIR: stateDir,
      KIKI_ANTI_SLOP_MODE: 'strict',
    });
    assert.equal(bigRes.status, 0);
    assert.equal(bigRes.stdout, '');
    assert.ok(bigRes.elapsedMs < 2000, `Expected fast early-exit on >2 MiB payload, got ${bigRes.elapsedMs}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Strict mode never false-blocks string, template, regex, raw-string, or docstring literals', () => {
  const dir = makeTempDir('kiki-anti-slop-literals-');
  const stateDir = path.join(dir, '.state');
  try {
    const strictEnv = { KIKI_ANTI_SLOP_STATE_DIR: stateDir, KIKI_ANTI_SLOP_MODE: 'strict' };

    // 1. TS multi-line template literal, quoted string, regex literal, and block comment mentioning `as unknown as`
    const tsLiterals = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-lit-ts',
        cwd: dir,
        tool_name: 'Write',
        tool_input: {
          path: path.join(dir, 'src', 'docs.ts'),
          content: [
            'export const GUIDE = `',
            'never write value as unknown as T here',
            '`;',
            'export const INLINE = "avoid x as any as Foo";',
            'export const RE = /as\\s+unknown\\s+as/;',
            'export function isDoubleCast(s: string) { return /as unknown as/.test(s); }',
            '/* do not write y as unknown as Bar */',
          ].join('\n') + '\n',
        },
      }),
      strictEnv,
    );
    assert.equal(tsLiterals.status, 0);
    assert.equal(tsLiterals.stdout, '', 'String/template/regex/comment literals must never trigger strict deny');

    // 2. Rust normal string, raw string r#"..."#, and block comment mentioning todo!()
    const rsLiterals = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-lit-rs',
        cwd: dir,
        tool_name: 'Write',
        tool_input: {
          path: path.join(dir, 'src', 'help.rs'),
          content: [
            'pub const MSG: &str = "do not use todo!() in prod";',
            'pub const RAW: &str = r#"never leave unimplemented!() around"#;',
            '/* nested /* comment with todo!() */ still comment */',
          ].join('\n') + '\n',
        },
      }),
      strictEnv,
    );
    assert.equal(rsLiterals.status, 0);
    assert.equal(rsLiterals.stdout, '', 'Rust string/raw-string/comment literals must never trigger strict deny');

    // 3. Python triple-quoted docstring mentioning `except: pass`
    const pyLiterals = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-lit-py',
        cwd: dir,
        tool_name: 'Write',
        tool_input: {
          path: path.join(dir, 'src', 'guide.py'),
          content: [
            '"""Avoid writing:',
            'except:',
            '    pass',
            '"""',
            'VALUE = 1',
          ].join('\n') + '\n',
        },
      }),
      strictEnv,
    );
    assert.equal(pyLiterals.status, 0);
    assert.equal(pyLiterals.stdout, '', 'Python docstrings must never trigger strict deny');

    // 4. Real executable code after a clean literal still gets caught in strict mode
    const realHit = runHook(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-lit-real',
        cwd: dir,
        tool_name: 'Write',
        tool_input: {
          path: path.join(dir, 'src', 'real.ts'),
          content: 'const label = "ok";\nexport const bad = (label as unknown as number);\n',
        },
      }),
      strictEnv,
    );
    assert.equal(realHit.status, 0);
    assert.equal(JSON.parse(realHit.stdout).hookSpecificOutput?.permissionDecision, 'deny');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
