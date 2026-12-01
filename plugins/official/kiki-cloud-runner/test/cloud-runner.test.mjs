import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile as nodeExecFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateRegistration } from '../../../../scripts/validate-registration.mjs';
import { register } from '../entry.mjs';
import { toolDefinitions } from '../lib/tool-definitions.mjs';
import { createCloudRunnerService } from '../lib/service.mjs';
import { defaultExecFile, resolveExecutable } from '../lib/git-bus.mjs';

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
const TMP_BASE = path.resolve(PLUGIN_ROOT, '../../../..', '.tmp');

async function makeTempDir(prefix) {
  await mkdir(TMP_BASE, { recursive: true });
  return mkdtemp(path.join(TMP_BASE, prefix));
}

function runGit(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = nodeExecFile(
      'git',
      args,
      { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
    child.stdin?.end();
  });
}

async function initBareAndWorkRepo(baseDir) {
  const bareDir = path.join(baseDir, 'remote.git');
  const workDir = path.join(baseDir, 'work');
  const cloudCloneDir = path.join(baseDir, 'cloud-clone');
  await mkdir(bareDir, { recursive: true });
  await mkdir(workDir, { recursive: true });

  await runGit(bareDir, ['init', '--bare', '-b', 'main']);
  await runGit(workDir, ['init', '-b', 'main']);
  await runGit(workDir, ['config', 'user.email', 'tester@example.test']);
  await runGit(workDir, ['config', 'user.name', 'Test User']);
  await writeFile(path.join(workDir, 'app.js'), 'export const version = 1;\n', 'utf8');
  await runGit(workDir, ['add', 'app.js']);
  await runGit(workDir, ['commit', '-m', 'initial commit']);
  await runGit(workDir, ['remote', 'add', 'origin', bareDir]);
  await runGit(workDir, ['push', '-u', 'origin', 'main']);

  return { bareDir, workDir, cloudCloneDir };
}

async function startStrictMockServer(routes) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let jsonBody = null;
    if (rawBody) {
      try {
        jsonBody = JSON.parse(rawBody);
      } catch {
        jsonBody = rawBody;
      }
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const record = {
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      headers: req.headers,
      body: jsonBody,
    };
    requests.push(record);

    const handler = routes.find((r) => r.method === req.method && (
      typeof r.path === 'string' ? r.path === url.pathname : r.path.test(url.pathname)
    ));
    if (!handler) {
      res.writeHead(599, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Unexpected mock request: ${req.method} ${url.pathname}` }));
      return;
    }

    try {
      await handler.handle(record, res, url);
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function offlineFetch(url) {
  throw new Error(`Unexpected live network request in offline test: ${url}`);
}

test('manifest registration, strict 4-tool contract, negative kill-list, and kikiHome guard', async () => {
  const manifest = JSON.parse(await readFile(path.join(PLUGIN_ROOT, 'kimi.plugin.json'), 'utf8'));
  await validateRegistration(manifest, register);

  assert.equal(manifest['x-kiki'].activation, undefined, 'Must not declare activation=app');
  assert.equal(toolDefinitions.length, 4);
  assert.deepEqual(toolDefinitions.map((t) => t.name), [
    'cloud_runners',
    'cloud_dispatch',
    'cloud_task',
    'cloud_collect',
  ]);

  const byName = Object.fromEntries(toolDefinitions.map((t) => [t.name, t]));
  assert.equal(byName.cloud_runners.concurrencySafe, true);
  assert.equal(byName.cloud_dispatch.concurrencySafe, false);
  assert.equal(byName.cloud_task.concurrencySafe, false);
  assert.equal(byName.cloud_collect.concurrencySafe, true);

  assert.deepEqual(byName.cloud_task.parameters.properties.action.enum, ['attach', 'follow_up', 'stop']);
  assert.equal(byName.cloud_collect.parameters.properties.verify_cmd, undefined);
  assert.equal(byName.cloud_collect.parameters.properties.export_patch_path, undefined);

  const registeredTools = new Map();
  register({
    registerTool(def, fn) {
      registeredTools.set(def.name, fn);
    },
  });

  // Missing context.kikiHome must fail explicitly and never fall back to dataDir
  const noHomeRes = await registeredTools.get('cloud_runners')({}, { dataDir: '/tmp/should-not-use' });
  assert.equal(noHomeRes.isError, true);
  assert.equal(JSON.parse(noHomeRes.output).error.code, 'kiki_home_missing');
});

test('read-only site-profiles.json discovery, webSeatOverrides, cooldown projection, and secret hygiene', async () => {
  const dir = await makeTempDir('kcr-seats-');
  try {
    const kikiHome = path.join(dir, 'kiki-home');
    await mkdir(kikiHome, { recursive: true });
    const service = createCloudRunnerService({
      fetchImpl: offlineFetch,
      execFileImpl: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
    });

    // When site-profiles.json does not exist, silently skip and never create it
    const emptyRes = await service.cloudRunners({ view: 'runners', runner: 'devin_web' }, { kikiHome, settings: {} });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.runners[0].configured, false);
    assert.deepEqual(emptyRes.runners[0].seats, []);
    await assert.rejects(stat(path.join(kikiHome, 'ego-profiles', 'site-profiles.json')), { code: 'ENOENT' });

    // Create site-profiles.json with sensitive fields that must never leak
    const egoDir = path.join(kikiHome, 'ego-profiles');
    await mkdir(egoDir, { recursive: true });
    const siteProfilesPath = path.join(egoDir, 'site-profiles.json');
    const siteProfilesContent = JSON.stringify({
      schema_version: '1.0',
      sites: {
        'app.devin.ai': {
          profile_id: 'Profile 6',
          account: 'private-user@example.test',
          login_method: 'secret-cookie-should-never-appear',
          ai_autonomous: true,
        },
        'claude.ai': {
          profile_id: 'Profile 10',
          account: 'claude-user@example.test',
          ai_autonomous: true,
        },
      },
    }, null, 2);
    await writeFile(siteProfilesPath, siteProfilesContent, 'utf8');

    const res = await service.cloudRunners(
      { view: 'runners' },
      {
        kikiHome,
        settings: {
          devinApiKey: 'cog_super_secret_token_value_123456',
          devinOrgId: 'org-alpha',
          githubToken: 'ghp_super_secret_github_token_123456',
          webSeatOverrides: 'app.devin.ai=Profile 8',
        },
      },
    );
    assert.equal(res.ok, true);

    const serialized = JSON.stringify(res);
    assert.ok(!serialized.includes('cog_super_secret'), 'Must never leak devinApiKey');
    assert.ok(!serialized.includes('ghp_super_secret'), 'Must never leak githubToken');
    assert.ok(!serialized.includes('secret-cookie-should-never-appear'), 'Must never leak login_method');
    assert.ok(!serialized.includes('private-user@example.test'), 'Must never leak raw account email');

    const devinWeb = res.runners.find((r) => r.id === 'devin_web');
    assert.equal(devinWeb.configured, true);
    assert.deepEqual(devinWeb.seats.map((s) => s.ego_profile), ['Profile 8', 'Profile 6']);

    const claudeWeb = res.runners.find((r) => r.id === 'claude_web');
    assert.equal(claudeWeb.configured, true);
    assert.equal(claudeWeb.seats[0].ego_profile, 'Profile 10');

    // Verify site-profiles.json was untouched (strictly read-only)
    assert.equal(await readFile(siteProfilesPath, 'utf8'), siteProfilesContent);

    // Verify SQLite schema has zero meta_json column and resides under plugin-data/kiki-cloud-runner
    const dbPath = path.join(kikiHome, 'plugin-data', 'kiki-cloud-runner', 'ledger.sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const cols = db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name);
      assert.ok(!cols.includes('meta_json'), 'meta_json column is forbidden');
      assert.ok(cols.includes('payload_hash'));
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('SQLite full-lifecycle (runner, work_key) idempotency, conflict detection, outcome_unknown, and restart safety', async () => {
  const dir = await makeTempDir('kcr-idem-');
  let createCalls = 0;
  let shouldTimeout = false;

  const mock = await startStrictMockServer([
    {
      method: 'POST',
      path: '/v3/organizations/org-test/sessions',
      async handle(req, res) {
        createCalls += 1;
        if (shouldTimeout) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'upstream gateway timeout' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          session_id: `devin-sess-${createCalls}`,
          url: `https://app.devin.ai/sessions/devin-sess-${createCalls}`,
          status: 'running',
        }));
      },
    },
    {
      method: 'DELETE',
      path: '/v3/organizations/org-test/sessions/devin-sess-1',
      async handle(_req, res) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ archived: true }));
      },
    },
  ]);

  try {
    const kikiHome = path.join(dir, 'kiki-home');
    const context = {
      kikiHome,
      settings: { devinApiKey: 'cog_mock_key_1234567890', devinOrgId: 'org-test', defaultMaxAcu: 12 },
    };
    const serviceA = createCloudRunnerService({ devinApiBaseUrl: `${mock.baseUrl}/v3` });

    const first = await serviceA.cloudDispatch({
      runner: 'devin_api',
      mode: 'audit',
      work_key: 'audit-auth-module',
      repo: 'acme/app',
      prompt: 'Audit auth token refresh paths for race conditions.',
    }, context);
    assert.equal(first.ok, true);
    assert.equal(first.idempotent_replay, false);
    assert.equal(createCalls, 1);
    assert.equal(mock.requests[0].body.max_acu_limit, 12);

    // Same key + same payload replays without second billable API call
    const replay1 = await serviceA.cloudDispatch({
      runner: 'devin_api',
      mode: 'audit',
      work_key: 'audit-auth-module',
      repo: 'acme/app',
      prompt: 'Audit auth token refresh paths for race conditions.',
    }, context);
    assert.equal(replay1.ok, true);
    assert.equal(replay1.idempotent_replay, true);
    assert.equal(replay1.run.run_id, first.run.run_id);
    assert.equal(createCalls, 1);

    // Move run to terminal 'stopped' status — full-lifecycle idempotency must STILL hold!
    const stopped = await serviceA.cloudTask({ action: 'stop', run_id: first.run.run_id }, context);
    assert.equal(stopped.ok, true);
    assert.equal(stopped.remote_terminated, true);
    assert.equal(stopped.run.status, 'stopped');

    // Simulate process restart with a brand new service instance
    const serviceB = createCloudRunnerService({ devinApiBaseUrl: `${mock.baseUrl}/v3` });
    const replayAfterTerminal = await serviceB.cloudDispatch({
      runner: 'devin_api',
      mode: 'audit',
      work_key: 'audit-auth-module',
      repo: 'acme/app',
      prompt: 'Audit auth token refresh paths for race conditions.',
    }, context);
    assert.equal(replayAfterTerminal.ok, true);
    assert.equal(replayAfterTerminal.idempotent_replay, true);
    assert.equal(replayAfterTerminal.run.status, 'stopped');
    assert.equal(createCalls, 1);

    // Same key + DIFFERENT payload must fail with work_key_conflict even on terminal run
    const conflict = await serviceB.cloudDispatch({
      runner: 'devin_api',
      mode: 'audit',
      work_key: 'audit-auth-module',
      repo: 'acme/app',
      prompt: 'Different prompt reusing the same work_key!',
    }, context);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error.code, 'work_key_conflict');
    assert.equal(conflict.error.existing_run_id, first.run.run_id);
    assert.equal(createCalls, 1);

    // Irreversible submission timeout -> outcome_unknown persisted, never auto-retried on restart
    shouldTimeout = true;
    const unknown = await serviceB.cloudDispatch({
      runner: 'devin_api',
      mode: 'audit',
      work_key: 'audit-timeout-case',
      repo: 'acme/app',
      prompt: 'Audit billing ledger.',
    }, context);
    assert.equal(unknown.ok, false);
    assert.equal(unknown.outcome_unknown, true);
    assert.equal(unknown.run.status, 'outcome_unknown');
    assert.equal(createCalls, 2);

    // Restart and repeat same work_key -> returns outcome_unknown row without firing a 3rd POST!
    shouldTimeout = false;
    const serviceC = createCloudRunnerService({ devinApiBaseUrl: `${mock.baseUrl}/v3` });
    const afterRestart = await serviceC.cloudDispatch({
      runner: 'devin_api',
      mode: 'audit',
      work_key: 'audit-timeout-case',
      repo: 'acme/app',
      prompt: 'Audit billing ledger.',
    }, context);
    assert.equal(afterRestart.ok, true);
    assert.equal(afterRestart.idempotent_replay, true);
    assert.equal(afterRestart.run.status, 'outcome_unknown');
    assert.equal(createCalls, 2);
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Web-only operator handoff: submit/collect <=8 fields, quota_exhausted auto-rotation, session_url guard, prototype secret scan', async () => {
  const dir = await makeTempDir('kcr-web-');
  try {
    const kikiHome = path.join(dir, 'kiki-home');
    const nowMs = Date.parse('2026-12-01T10:00:00.000Z');
    const context = {
      kikiHome,
      settings: {
        webSeatOverrides: 'app.devin.ai=Profile 6,app.devin.ai=Profile 8,v0.dev=Profile 10',
      },
    };
    const service = createCloudRunnerService({
      fetchImpl: offlineFetch,
      execFileImpl: async () => { throw Object.assign(new Error('unused'), { code: 'ENOENT' }); },
      now: () => nowMs,
    });

    // 1. Dispatch devin_web audit -> skips git writes, returns submit handoff <= 8 fields
    const dispatched = await service.cloudDispatch({
      runner: 'devin_web',
      mode: 'audit',
      repo: 'acme/private-audit',
      base_ref: 'main',
      prompt: 'Review authentication middleware for bypasses.',
    }, context);
    assert.equal(dispatched.ok, true);
    assert.equal(dispatched.status, 'needs_operator_handoff');
    assert.equal(dispatched.handoff.action, 'submit');
    assert.equal(dispatched.handoff.ego_profile, 'Profile 6');
    assert.ok(Object.keys(dispatched.handoff).length <= 8, `Handoff must be <=8 fields, got ${Object.keys(dispatched.handoff).length}`);
    const briefContent = await readFile(dispatched.handoff.brief_file, 'utf8');
    assert.match(briefContent, /READ-ONLY/);

    // 2. Operator hits quota_exhausted on Profile 6 -> records hold + auto-rotates to Profile 8
    const rotated = await service.cloudTask({
      action: 'attach',
      run_id: dispatched.run.run_id,
      outcome: 'quota_exhausted',
      reset_at: '2026-12-01T14:00:00.000Z',
    }, context);
    assert.equal(rotated.ok, true);
    assert.equal(rotated.status, 'needs_operator_handoff');
    assert.equal(rotated.rotated_from, 'web:app.devin.ai:profile-6');
    assert.equal(rotated.rotated_to, 'web:app.devin.ai:profile-8');
    assert.equal(rotated.handoff.action, 'submit');
    assert.equal(rotated.handoff.ego_profile, 'Profile 8');
    assert.ok(Object.keys(rotated.handoff).length <= 8);

    // 3. Operator submits on Profile 8 -> attaches session_url
    const attached1 = await service.cloudTask({
      action: 'attach',
      run_id: dispatched.run.run_id,
      outcome: 'submitted',
      session_url: 'https://app.devin.ai/sessions/devin-web-999',
    }, context);
    assert.equal(attached1.ok, true);
    assert.equal(attached1.idempotent_replay, false);
    assert.equal(attached1.run.status, 'running');

    // Duplicate identical session_url is idempotent
    const attachedReplay = await service.cloudTask({
      action: 'attach',
      run_id: dispatched.run.run_id,
      outcome: 'submitted',
      session_url: 'https://app.devin.ai/sessions/devin-web-999',
    }, context);
    assert.equal(attachedReplay.ok, true);
    assert.equal(attachedReplay.idempotent_replay, true);

    // Different session_url is rejected (no silent overwrite)
    const overwriteAttempt = await service.cloudTask({
      action: 'attach',
      run_id: dispatched.run.run_id,
      outcome: 'submitted',
      session_url: 'https://app.devin.ai/sessions/different-session',
    }, context);
    assert.equal(overwriteAttempt.ok, false);
    assert.equal(overwriteAttempt.error.code, 'session_url_conflict');

    // 4. cloud_runners(view="runs", refresh=true) on non-GitHub/audit web run returns collect handoff <=8 fields
    const refreshed = await service.cloudRunners({
      view: 'runs',
      run_ids: [dispatched.run.run_id],
      refresh: true,
    }, context);
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.runs[0].needs_operator_handoff, true);
    assert.equal(refreshed.runs[0].handoff.action, 'collect');
    assert.equal(refreshed.runs[0].handoff.session_url, 'https://app.devin.ai/sessions/devin-web-999');
    assert.ok(Object.keys(refreshed.runs[0].handoff).length <= 8);

    // 5. Prototype mode (v0 without repo -> auto-infers prototype) + collect before/after completion + secret scan
    const proto = await service.cloudDispatch({
      runner: 'v0',
      prompt: 'Build a clean billing invoice preview page.',
    }, context);
    assert.equal(proto.ok, true);
    assert.equal(proto.run.mode, 'prototype');
    assert.equal(proto.handoff.ego_profile, 'Profile 10');

    await service.cloudTask({
      action: 'attach',
      run_id: proto.run.run_id,
      outcome: 'submitted',
      session_url: 'https://v0.dev/chat/abc123',
    }, context);

    // Collect before completion returns needs_operator_handoff collect handoff
    const pendingCollect = await service.cloudCollect({ run_id: proto.run.run_id }, context);
    assert.equal(pendingCollect.ok, true);
    assert.equal(pendingCollect.status, 'needs_operator_handoff');
    assert.equal(pendingCollect.handoff.action, 'collect');

    // Write exported artifact containing an accidental AWS key to verify secret scanner
    const exportFile = path.join(dir, 'v0-export.txt');
    await writeFile(exportFile, 'Generated preview notes. Leak test: AKIA1234567890ABCDEF\n', 'utf8');

    const completed = await service.cloudTask({
      action: 'attach',
      run_id: proto.run.run_id,
      outcome: 'completed',
      summary: 'Invoice prototype exported.',
      preview_url: 'https://v0-preview.example.test/invoice',
      artifact_paths: [exportFile],
    }, context);
    assert.equal(completed.ok, true);
    assert.equal(completed.run.status, 'completed');

    // Unconfigured web runner without seat discovery or explicit account_id fails cleanly (never emits null ego_profile handoff)
    const unconfiguredWeb = await service.cloudDispatch({
      runner: 'bolt',
      prompt: 'Build a landing page',
    }, context);
    assert.equal(unconfiguredWeb.ok, false);
    assert.equal(unconfiguredWeb.error.code, 'runner_unconfigured');

    // Duplicate identical completed attach is idempotent; conflicting overwrite is rejected
    const completedReplay = await service.cloudTask({
      action: 'attach',
      run_id: proto.run.run_id,
      outcome: 'completed',
      summary: 'Invoice prototype exported.',
      preview_url: 'https://v0-preview.example.test/invoice',
      artifact_paths: [exportFile],
    }, context);
    assert.equal(completedReplay.ok, true);
    assert.equal(completedReplay.idempotent_replay, true);

    const terminalOverwrite = await service.cloudTask({
      action: 'attach',
      run_id: proto.run.run_id,
      outcome: 'completed',
      summary: 'Different overwritten summary',
    }, context);
    assert.equal(terminalOverwrite.ok, false);
    assert.equal(terminalOverwrite.error.code, 'run_already_terminal');

    const collected = await service.cloudCollect({ run_id: proto.run.run_id }, context);
    assert.equal(collected.ok, true);
    assert.equal(collected.mode, 'prototype');
    assert.equal(collected.preview_url, 'https://v0-preview.example.test/invoice');
    assert.equal(collected.secret_scan.clean, false);
    assert.equal(collected.secret_scan.findings[0].kind, 'aws_access_key');
    assert.ok(!JSON.stringify(collected).includes('AKIA1234567890ABCDEF'), 'Scanner must report kind/count without echoing raw secret');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Devin API v3 status_detail mapping (finished, waiting_for_user, waiting_for_approval, out_of_quota) and follow_up/stop', async () => {
  const dir = await makeTempDir('kcr-devin-');
  const sessionStates = [
    { status: 'running', status_detail: 'working' },
    { status: 'running', status_detail: 'waiting_for_user' },
    { status: 'running', status_detail: 'waiting_for_approval' },
    {
      status: 'running',
      status_detail: 'finished',
      pull_requests: [{ pr_state: 'open', pr_url: 'https://github.com/acme/app/pull/42' }],
      structured_output: { summary: 'Fixed race condition' },
    },
  ];
  let getIdx = 0;

  const mock = await startStrictMockServer([
    {
      method: 'POST',
      path: '/v3/organizations/org-1/sessions',
      async handle(req, res) {
        const id = req.body.title.includes('quota') ? 'devin-q' : 'devin-1';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ session_id: id, url: `https://app.devin.ai/sessions/${id}`, status: 'new' }));
      },
    },
    {
      method: 'GET',
      path: '/v3/organizations/org-1/sessions/devin-1',
      async handle(_req, res) {
        const state = sessionStates[Math.min(getIdx, sessionStates.length - 1)];
        getIdx += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ session_id: 'devin-1', url: 'https://app.devin.ai/sessions/devin-1', ...state }));
      },
    },
    {
      method: 'GET',
      path: '/v3/organizations/org-1/sessions/devin-q',
      async handle(_req, res) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ session_id: 'devin-q', status: 'error', status_detail: 'out_of_quota' }));
      },
    },
    {
      method: 'POST',
      path: '/v3/organizations/org-1/sessions/devin-1/messages',
      async handle(_req, res) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      },
    },
  ]);

  try {
    const kikiHome = path.join(dir, 'kiki-home');
    const context = { kikiHome, settings: { devinApiKey: 'cog_test_token_123456', devinOrgId: 'org-1' } };
    const service = createCloudRunnerService({ devinApiBaseUrl: `${mock.baseUrl}/v3` });

    const created = await service.cloudDispatch({
      runner: 'devin_api',
      mode: 'audit',
      work_key: 'wk-devin-detail',
      repo: 'acme/app',
      prompt: 'Audit caches',
    }, context);
    assert.equal(created.ok, true);

    // 1. working -> running
    let r = await service.cloudRunners({ view: 'runs', run_ids: [created.run.run_id], refresh: true }, context);
    assert.equal(r.runs[0].status, 'running');

    // 2. waiting_for_user -> waiting_input
    r = await service.cloudRunners({ view: 'runs', run_ids: [created.run.run_id], refresh: true }, context);
    assert.equal(r.runs[0].status, 'waiting_input');

    // Send follow_up via POST .../messages
    const fu = await service.cloudTask({ action: 'follow_up', run_id: created.run.run_id, message: 'Proceed with Redis check.' }, context);
    assert.equal(fu.ok, true);
    assert.equal(fu.delivered, true);

    // 3. waiting_for_approval -> waiting_input
    r = await service.cloudRunners({ view: 'runs', run_ids: [created.run.run_id], refresh: true }, context);
    assert.equal(r.runs[0].status, 'waiting_input');

    // 4. status="running" + status_detail="finished" -> completed with pr_url + summary
    r = await service.cloudRunners({ view: 'runs', run_ids: [created.run.run_id], refresh: true }, context);
    assert.equal(r.runs[0].status, 'completed');
    assert.equal(r.runs[0].pr_url, 'https://github.com/acme/app/pull/42');
    assert.match(r.runs[0].summary, /Fixed race condition/);

    // 5. out_of_quota -> failed + cooldown hold recorded
    const qRun = await service.cloudDispatch({
      runner: 'devin_api',
      mode: 'audit',
      work_key: 'wk-quota-test',
      repo: 'acme/app',
      prompt: 'Audit quota',
    }, context);
    const qRefreshed = await service.cloudRunners({ view: 'runs', run_ids: [qRun.run.run_id], refresh: true }, context);
    assert.equal(qRefreshed.runs[0].status, 'failed');

    const runnersView = await service.cloudRunners({ view: 'runners', runner: 'devin_api' }, context);
    assert.equal(runnersView.runners[0].seats[0].status, 'cooldown');

    // Regression F2: active cooldown MUST block subsequent distinct dispatches BEFORE any billable POST!
    const postCountBeforeCooldown = mock.requests.filter((r) => r.method === 'POST' && r.pathname.endsWith('/sessions')).length;
    const blockedByCooldown = await service.cloudDispatch({
      runner: 'devin_api',
      mode: 'audit',
      work_key: 'wk-after-quota-exhausted',
      repo: 'acme/app',
      prompt: 'Should be blocked by active cooldown hold',
    }, context);
    assert.equal(blockedByCooldown.ok, false);
    assert.equal(blockedByCooldown.error.code, 'account_on_cooldown');
    assert.ok(blockedByCooldown.error.limited_until);
    const postCountAfterCooldown = mock.requests.filter((r) => r.method === 'POST' && r.pathname.endsWith('/sessions')).length;
    assert.equal(postCountAfterCooldown, postCountBeforeCooldown, 'Cooldown must prevent billable API POST');
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('GitHub Copilot Cloud REST adapter: gh auth fallback, issue assign, linked PR reconcile, @copilot follow_up, and stop', async () => {
  const dir = await makeTempDir('kcr-copilot-');
  let prDraft = true;
  let unassigned = false;
  let prClosed = false;

  const mock = await startStrictMockServer([
    {
      method: 'POST',
      path: '/repos/acme/web/issues',
      async handle(req, res) {
        assert.deepEqual(req.body.assignees, ['copilot-swe-agent[bot]']);
        assert.equal(req.body.agent_assignment.target_repo, 'acme/web');
        assert.equal(req.headers.authorization, 'Bearer gho_from_gh_cli_123456');
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ number: 77, html_url: 'https://github.com/acme/web/issues/77', state: 'open' }));
      },
    },
    {
      method: 'GET',
      path: '/repos/acme/web/issues/77',
      async handle(_req, res) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ number: 77, state: 'open' }));
      },
    },
    {
      method: 'GET',
      path: '/repos/acme/web/issues/77/timeline',
      async handle(_req, res) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([
          { event: 'cross-referenced', source: { issue: { number: 88, pull_request: { url: 'https://api.github.com/repos/acme/web/pulls/88' } } } },
        ]));
      },
    },
    {
      method: 'GET',
      path: '/repos/acme/web/pulls/88',
      async handle(_req, res) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          number: 88,
          html_url: 'https://github.com/acme/web/pull/88',
          state: prClosed ? 'closed' : 'open',
          draft: prDraft,
          head: { ref: 'copilot/fix-77' },
          base: { ref: 'main' },
        }));
      },
    },
    {
      method: 'POST',
      path: '/repos/acme/web/issues/88/comments',
      async handle(req, res) {
        assert.equal(req.body.body, '@copilot Add unit test for retry backoff');
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ html_url: 'https://github.com/acme/web/pull/88#issuecomment-1' }));
      },
    },
    {
      method: 'DELETE',
      path: '/repos/acme/web/issues/77/assignees',
      async handle(req, res) {
        assert.deepEqual(req.body.assignees, ['copilot-swe-agent[bot]']);
        unassigned = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ number: 77 }));
      },
    },
    {
      method: 'PATCH',
      path: '/repos/acme/web/pulls/88',
      async handle(req, res) {
        assert.equal(req.body.state, 'closed');
        prClosed = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ number: 88, state: 'closed' }));
      },
    },
  ]);

  try {
    const kikiHome = path.join(dir, 'kiki-home');
    const service = createCloudRunnerService({
      githubApiBaseUrl: mock.baseUrl,
      execFileImpl: async (file, args) => {
        if (file === 'gh' && args[0] === 'auth' && args[1] === 'token') {
          return { stdout: 'gho_from_gh_cli_123456\n', stderr: '' };
        }
        throw new Error(`Unexpected command: ${file} ${args.join(' ')}`);
      },
    });

    const context = { kikiHome, settings: {} };
    const created = await service.cloudDispatch({
      runner: 'copilot_cloud',
      mode: 'audit',
      work_key: 'copilot-audit-1',
      repo: 'acme/web',
      base_ref: 'main',
      prompt: 'Audit retry backoff logic',
    }, context);
    assert.equal(created.ok, true);
    assert.equal(created.run.external_id, '77');

    // Draft PR -> still running, discovers pr_url
    const check1 = await service.cloudRunners({ view: 'runs', run_ids: [created.run.run_id], refresh: true }, context);
    assert.equal(check1.runs[0].status, 'running');
    assert.equal(check1.runs[0].pr_url, 'https://github.com/acme/web/pull/88');

    // Follow-up posts @copilot comment on PR #88
    const fu = await service.cloudTask({ action: 'follow_up', run_id: created.run.run_id, message: 'Add unit test for retry backoff' }, context);
    assert.equal(fu.ok, true);
    assert.equal(fu.target_number, 88);

    // Ready PR -> completed
    prDraft = false;
    const check2 = await service.cloudRunners({ view: 'runs', run_ids: [created.run.run_id], refresh: true }, context);
    assert.equal(check2.runs[0].status, 'completed');
    assert.equal(check2.runs[0].output_kind, 'pr');

    // Stop unassigns Copilot + closes PR
    const stopped = await service.cloudTask({ action: 'stop', run_id: created.run.run_id }, context);
    assert.equal(stopped.ok, true);
    assert.equal(stopped.local_wait_stopped, true);
    assert.equal(stopped.remote_terminated, true);
    assert.equal(unassigned, true);
    assert.equal(prClosed, true);
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('OpenAI Codex Cloud CLI adapter: exec via stdin, list --json + status text fallback, multi-attempt diff, truthful stop', async () => {
  const dir = await makeTempDir('kcr-codex-');
  try {
    const { workDir } = await initBareAndWorkRepo(dir);
    const kikiHome = path.join(dir, 'kiki-home');
    let listReturnsTask = true;
    const seenExecs = [];

    const stubExec = async (file, args, options = {}) => {
      if (file === 'git') return defaultExecFile(file, args, options);
      if (file !== 'codex') throw new Error(`Unexpected binary: ${file}`);
      seenExecs.push({ args, input: options.input });

      if (args[0] === '--version') return { stdout: 'codex 0.99.0\n', stderr: '' };
      if (args[0] === 'cloud' && args[1] === 'exec') {
        assert.ok(args.includes('--attempts') && args[args.indexOf('--attempts') + 1] === '2');
        assert.equal(args.at(-1), '-');
        assert.match(options.input, /Implement cache helper/);
        return { stdout: 'https://chatgpt.com/codex/tasks/task_codex_42\n', stderr: '' };
      }
      if (args[0] === 'cloud' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            tasks: listReturnsTask
              ? [{ id: 'task_codex_42', url: 'https://chatgpt.com/codex/tasks/task_codex_42', status: 'PENDING', attempt_total: 2 }]
              : [],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'cloud' && args[1] === 'status') {
        return { stdout: '[READY] Implement cache helper\nDetails line\n', stderr: '' };
      }
      if (args[0] === 'cloud' && args[1] === 'diff') {
        const attemptIdx = args.includes('--attempt') ? args[args.indexOf('--attempt') + 1] : '1';
        if (attemptIdx === '1') {
          return {
            stdout: 'diff --git a/.env.local b/.env.local\n--- a/.env.local\n+++ b/.env.local\n@@ -0,0 +1 @@\n+SECRET=1\n',
            stderr: '',
          };
        }
        return {
          stdout: 'diff --git a/src/cache.js b/src/cache.js\n--- a/src/cache.js\n+++ b/src/cache.js\n@@ -0,0 +1 @@\n+export const cache = new Map();\n',
          stderr: '',
        };
      }
      throw new Error(`Unexpected codex args: ${args.join(' ')}`);
    };

    const service = createCloudRunnerService({ fetchImpl: offlineFetch, execFileImpl: stubExec });
    const context = { kikiHome, workspaceRoot: workDir, settings: {} };

    const dispatched = await service.cloudDispatch({
      runner: 'codex_cloud',
      mode: 'code',
      repo: 'acme/app',
      attempts: 2,
      work_key: 'codex-cache-helper',
      prompt: 'Implement cache helper',
    }, context);
    assert.equal(dispatched.ok, true);
    assert.equal(dispatched.run.external_id, 'task_codex_42');
    assert.equal(dispatched.run.attempts, 2);

    // Reconcile via primary `list --json`
    const check1 = await service.cloudRunners({ view: 'runs', run_ids: [dispatched.run.run_id], refresh: true }, context);
    assert.equal(check1.runs[0].status, 'running');

    // Reconcile fallback via `status` text `[READY]` when task is absent from list page
    listReturnsTask = false;
    const check2 = await service.cloudRunners({ view: 'runs', run_ids: [dispatched.run.run_id], refresh: true }, context);
    assert.equal(check2.runs[0].status, 'completed');
    assert.equal(check2.runs[0].output_kind, 'diff');

    // Collect multi-attempt diffs: attempt 1 touches .env.local (hard-blocked), attempt 2 is clean -> selects attempt 2!
    const collected = await service.cloudCollect({ run_id: dispatched.run.run_id }, context);
    assert.equal(collected.ok, true);
    assert.equal(collected.channel, 'codex_diff');
    assert.equal(collected.attempts.length, 2);
    assert.equal(collected.attempts[0].gate.status, 'blocked_hard_protected');
    assert.equal(collected.attempts[1].gate.status, 'pass');
    assert.equal(collected.attempt_selected, 2);
    assert.equal(collected.gate.status, 'pass');
    const savedPatch2 = await readFile(collected.attempts[1].patch_file, 'utf8');
    assert.match(savedPatch2, /export const cache/);

    // Truthful stop: remote_terminated must be false for codex_cloud
    const stopped = await service.cloudTask({ action: 'stop', run_id: dispatched.run.run_id }, context);
    assert.equal(stopped.ok, true);
    assert.equal(stopped.local_wait_stopped, true);
    assert.equal(stopped.remote_terminated, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('no_push_remote fails fast in code mode while audit mode succeeds without git writes', async () => {
  const dir = await makeTempDir('kcr-noremote-');
  try {
    const kikiHome = path.join(dir, 'kiki-home');
    const service = createCloudRunnerService({ fetchImpl: offlineFetch });

    const noRemoteRepo = path.join(dir, 'no-remote');
    await mkdir(noRemoteRepo, { recursive: true });
    await runGit(noRemoteRepo, ['init', '-b', 'main']);
    await writeFile(path.join(noRemoteRepo, 'README.md'), 'hello\n', 'utf8');
    await runGit(noRemoteRepo, ['add', 'README.md']);
    await runGit(noRemoteRepo, ['-c', 'user.email=tester@example.test', '-c', 'user.name=Test User', 'commit', '-m', 'init']);

    const noRemoteFail = await service.cloudDispatch({
      runner: 'devin_web',
      mode: 'code',
      repo: 'acme/no-remote',
      prompt: 'Edit README',
    }, { kikiHome, workspaceRoot: noRemoteRepo, settings: { webSeatOverrides: 'app.devin.ai=Profile 6' } });
    assert.equal(noRemoteFail.ok, false);
    assert.equal(noRemoteFail.error.code, 'no_push_remote');

    const auditOk = await service.cloudDispatch({
      runner: 'devin_web',
      mode: 'audit',
      repo: 'acme/no-remote',
      prompt: 'Audit README',
    }, { kikiHome, workspaceRoot: noRemoteRepo, settings: { webSeatOverrides: 'app.devin.ai=Profile 6' } });
    assert.equal(auditOk.ok, true);
    assert.equal(auditOk.run.mode, 'audit');
    assert.equal(auditOk.run.target_branch, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('GitHub-as-Bus E2E: non-invasive branch/fetch, two-tier protected paths, and git merge-tree conflict detection', async () => {
  const dir = await makeTempDir('kcr-gitbus-');
  try {
    const kikiHome = path.join(dir, 'kiki-home');
    const service = createCloudRunnerService({ fetchImpl: offlineFetch });

    // Full code-mode E2E with real bare origin + dirty working tree untouched + protected paths + merge-tree conflicts
    const { bareDir, workDir, cloudCloneDir } = await initBareAndWorkRepo(dir);
    await writeFile(path.join(workDir, 'untracked-local.txt'), 'keep me untouched\n', 'utf8');

    const context = {
      kikiHome,
      workspaceRoot: workDir,
      settings: {
        webSeatOverrides: 'app.devin.ai=Profile 6',
        protectedPathsExtra: 'infra/*.tfvars',
      },
    };

    const codeRun = await service.cloudDispatch({
      runner: 'devin_web',
      mode: 'code',
      work_key: 'feat/add-metrics',
      repo: 'acme/app',
      base_ref: 'main',
      prompt: 'Update version and add workflow',
    }, context);
    assert.equal(codeRun.ok, true);
    assert.match(codeRun.run.target_branch, /^kiki\/cloud\/devin_web\/feat-add-metrics-[0-9a-f]{16}$/);

    // Verify local working tree & HEAD were never mutated by dispatch
    assert.equal((await runGit(workDir, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim(), 'main');
    assert.equal(await readFile(path.join(workDir, 'untracked-local.txt'), 'utf8'), 'keep me untouched\n');

    // Simulate remote cloud agent cloning the bare repo and pushing changes onto the isolated branch
    await runGit(dir, ['clone', bareDir, cloudCloneDir]);
    await runGit(cloudCloneDir, ['config', 'user.email', 'cloud@example.test']);
    await runGit(cloudCloneDir, ['config', 'user.name', 'Cloud Agent']);
    await runGit(cloudCloneDir, ['checkout', codeRun.run.target_branch]);

    // Step A: Cloud touches soft-protected `.github/workflows/ci.yml` + normal `app.js`
    await mkdir(path.join(cloudCloneDir, '.github', 'workflows'), { recursive: true });
    await writeFile(path.join(cloudCloneDir, '.github', 'workflows', 'ci.yml'), 'name: CI\n', 'utf8');
    await writeFile(path.join(cloudCloneDir, 'app.js'), 'export const version = 2;\n', 'utf8');
    await runGit(cloudCloneDir, ['add', '.']);
    await runGit(cloudCloneDir, ['commit', '-m', 'cloud: update version and ci']);
    await runGit(cloudCloneDir, ['push', 'origin', codeRun.run.target_branch]);

    // Soft-protected blocked by default
    const softBlocked = await service.cloudCollect({ run_id: codeRun.run.run_id }, context);
    assert.equal(softBlocked.ok, true);
    assert.equal(softBlocked.local_ref, `refs/kiki-cloud/${codeRun.run.run_id}`);
    assert.equal(softBlocked.gate.status, 'blocked_soft_protected');
    assert.equal(softBlocked.gate.protected.soft_flagged[0].path, '.github/workflows/ci.yml');

    // Explicitly allowing soft-protected passes with warnings
    const softAllowed = await service.cloudCollect({ run_id: codeRun.run.run_id, allow_protected: true }, context);
    assert.equal(softAllowed.ok, true);
    assert.equal(softAllowed.gate.status, 'pass_with_warnings');
    assert.equal(softAllowed.gate.protected.soft_allowed, true);

    // Step B: Cloud also touches hard-protected custom glob (`infra/prod.tfvars`) -> NEVER bypassable even with allow_protected=true!
    await mkdir(path.join(cloudCloneDir, 'infra'), { recursive: true });
    await writeFile(path.join(cloudCloneDir, 'infra', 'prod.tfvars'), 'region = "us-east-1"\n', 'utf8');
    await runGit(cloudCloneDir, ['add', 'infra/prod.tfvars']);
    await runGit(cloudCloneDir, ['commit', '-m', 'cloud: touch extra hard protected']);
    await runGit(cloudCloneDir, ['push', 'origin', codeRun.run.target_branch]);

    const hardBlocked = await service.cloudCollect({ run_id: codeRun.run.run_id, allow_protected: true }, context);
    assert.equal(hardBlocked.ok, true);
    assert.equal(hardBlocked.gate.status, 'blocked_hard_protected');
    assert.equal(hardBlocked.gate.protected.hard_blocked[0].path, 'infra/prod.tfvars');

    // Step C: Clean commit on a second run + conflicting commit on local main -> git merge-tree detects conflict non-invasively!
    const conflictRun = await service.cloudDispatch({
      runner: 'devin_web',
      mode: 'code',
      work_key: 'conflict-check',
      repo: 'acme/app',
      base_ref: 'main',
      prompt: 'Bump version to 99',
    }, context);
    assert.equal(conflictRun.ok, true);

    await runGit(cloudCloneDir, ['fetch', 'origin']);
    await runGit(cloudCloneDir, ['checkout', '-B', conflictRun.run.target_branch, `origin/${conflictRun.run.target_branch}`]);
    await writeFile(path.join(cloudCloneDir, 'app.js'), 'export const version = 99;\n', 'utf8');
    await runGit(cloudCloneDir, ['add', 'app.js']);
    await runGit(cloudCloneDir, ['commit', '-m', 'cloud: bump to 99']);
    await runGit(cloudCloneDir, ['push', 'origin', conflictRun.run.target_branch]);

    // Advance local main with a conflicting edit to app.js
    await writeFile(path.join(workDir, 'app.js'), 'export const version = 42;\n', 'utf8');
    await runGit(workDir, ['add', 'app.js']);
    await runGit(workDir, ['commit', '-m', 'main: bump to 42']);

    const conflictCollect = await service.cloudCollect({ run_id: conflictRun.run.run_id }, context);
    assert.equal(conflictCollect.ok, true);
    assert.equal(conflictCollect.gate.status, 'conflict_detected');
    assert.deepEqual(conflictCollect.gate.conflicts, ['app.js']);

    // Local working tree and branch remain 100% intact after all collects
    assert.equal((await runGit(workDir, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim(), 'main');
    assert.equal(await readFile(path.join(workDir, 'app.js'), 'utf8'), 'export const version = 42;\n');
    assert.equal(await readFile(path.join(workDir, 'untracked-local.txt'), 'utf8'), 'keep me untouched\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Regression F1: copilot_cloud code mode anchors agent_assignment.base_branch to base_ref rather than the scratch branch', async () => {
  const dir = await makeTempDir('kcr-copilot-code-');
  let capturedPayload = null;
  const mock = await startStrictMockServer([
    {
      method: 'POST',
      path: '/repos/acme/app/issues',
      async handle(req, res) {
        capturedPayload = req.body;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ number: 91, html_url: 'https://github.com/acme/app/issues/91', state: 'open' }));
      },
    },
  ]);

  try {
    const { workDir } = await initBareAndWorkRepo(dir);
    const kikiHome = path.join(dir, 'kiki-home');
    const service = createCloudRunnerService({ githubApiBaseUrl: mock.baseUrl });

    const created = await service.cloudDispatch({
      runner: 'copilot_cloud',
      mode: 'code',
      work_key: 'copilot-code-base-check',
      repo: 'acme/app',
      base_ref: 'main',
      prompt: 'Fix version export',
    }, { kikiHome, workspaceRoot: workDir, settings: { githubToken: 'ghp_test_token_1234567890' } });

    assert.equal(created.ok, true);
    assert.match(created.run.target_branch, /^kiki\/cloud\/copilot_cloud\/copilot-code-base-check-[0-9a-f]{16}$/);
    assert.equal(capturedPayload.agent_assignment.base_branch, 'main', 'Copilot assignment base_branch must be original base_ref (main), not scratch branch');
    assert.match(capturedPayload.body, new RegExp(created.run.target_branch));
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Windows .cmd Node CLI shim resolves directly to process.execPath without shell', async () => {
  const dir = await makeTempDir('kcr-shim-');
  try {
    const binDir = path.join(dir, 'bin');
    const pkgDir = path.join(binDir, 'node_modules', 'fake-codex');
    await mkdir(pkgDir, { recursive: true });
    const entryJs = path.join(pkgDir, 'cli.mjs');
    await writeFile(entryJs, 'console.log("ok");\n', 'utf8');
    await writeFile(
      path.join(binDir, 'fake-codex.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\fake-codex\\cli.mjs" %*\r\n',
      'utf8',
    );

    const resolved = await resolveExecutable('fake-codex', { PATH: binDir }, 'win32');
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.prefix, [entryJs]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
