import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { handlePanelRequest, register } from '../entry.mjs';
import { createSubtextClient, SubtextHttpError } from '../lib/client.mjs';
import { TOOL_DEFINITIONS } from '../lib/definitions.mjs';
import {
  maskKey,
  publicConnectionInfo,
  readLocalGates,
  redactSecrets,
  resolveConnection,
} from '../lib/config.mjs';
import {
  bootstrapPanel,
  buildSubtextLaunch,
  executeDecision,
  fetchInbox,
  formatErrorResult,
  makeInputError,
  queueDecision,
  runGate,
} from '../lib/tools.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..', '..');
const TMP_BASE = path.join(REPO_ROOT, '.tmp');

function makeTempDir(prefix) {
  mkdirSync(TMP_BASE, { recursive: true });
  return mkdtempSync(path.join(TMP_BASE, prefix));
}

function createRegisteredTools() {
  const tools = new Map();
  register({
    registerTool(def, fn) {
      tools.set(def.name, { def, fn });
    },
  });
  return tools;
}

/**
 * Fail-closed local HTTP fixture server: rejects any unregistered method+pathname.
 */
async function startMockSubtextServer(routes) {
  const requests = [];
  const unexpected = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let jsonBody = null;
    if (rawBody) {
      try { jsonBody = JSON.parse(rawBody); } catch { jsonBody = rawBody; }
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const key = `${req.method} ${url.pathname}`;
    const record = {
      method: req.method,
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams.entries()),
      headers: { ...req.headers },
      body: jsonBody,
    };
    requests.push(record);

    const handler = routes[key];
    if (!handler) {
      unexpected.push(key);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'unexpected_request', message: `Unexpected ${key}` } }));
      return;
    }

    try {
      const reply = await handler(record);
      const status = reply?.status ?? 200;
      res.writeHead(status, { 'content-type': 'application/json', ...(reply?.headers || {}) });
      res.end(JSON.stringify(reply?.body ?? {}));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'fixture_error', message: String(err) } }));
    }
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    requests,
    unexpected,
    async close() {
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

test('manifest registration matches TOOL_DEFINITIONS, declares guiSlots/settings, and panel.html obeys CSP & syntax', () => {
  const manifest = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, 'kimi.plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'kiki-subtext');
  assert.deepEqual(manifest['x-kiki'].tools, TOOL_DEFINITIONS);
  assert.equal(manifest['x-kiki'].panels.length, 1);
  assert.equal(manifest['x-kiki'].panels[0].id, 'inbox');
  assert.equal(manifest['x-kiki'].panels[0].slot, 'workspace');
  assert.ok(manifest.systemPrompt.includes('subtext_queue_decision'));

  const slotTypes = manifest['x-kiki'].guiSlots.map((s) => s.slot);
  assert.deepEqual(slotTypes, ['composer-toolbar', 'slash-command', 'tool-card-renderer']);
  assert.equal(manifest['x-kiki'].guiSlots[1].command, 'subtext');

  const tools = createRegisteredTools();
  assert.deepEqual(
    [...tools.keys()],
    ['subtext_queue_decision', 'subtext_inbox', 'subtext_decide', 'subtext_gate'],
  );
  for (const def of TOOL_DEFINITIONS) {
    assert.deepEqual(tools.get(def.name).def, def);
    assert.equal(typeof tools.get(def.name).fn, 'function');
  }

  const panelHtml = readFileSync(path.join(PLUGIN_ROOT, 'panel.html'), 'utf8');
  assert.match(panelHtml, /@kiki-panel-kit:theme:start/);
  assert.match(panelHtml, /@kiki-panel-kit:runtime:start/);
  assert.equal(/\p{Extended_Pictographic}/u.test(panelHtml), false, 'panel.html must contain zero Emoji');
  const scriptMatch = panelHtml.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, 'panel.html must have an inline script');
  assert.equal(/\bnew\s+(?:Worker|WebSocket)\s*\(|\bfetch\s*\(/.test(scriptMatch[1]), false, 'panel.html must obey PANEL_CSP');
  new vm.Script(scriptMatch[1], { filename: 'kiki-subtext/panel.html' });
});

test('credential resolution enforces strict precedence order and never leaks raw API keys', () => {
  const dir = makeTempDir('subtext-creds-');
  try {
    const credsFile = path.join(dir, 'credentials.json');
    const repoAlpha = path.join(dir, 'repos', 'alpha');
    const repoAlphaNested = path.join(repoAlpha, 'packages', 'core');

    const secretDefault = 'nbk_default_secret_9988776655';
    const secretWork = 'nbk_work_secret_4433221100';
    const secretEnv = 'nbk_env_secret_1122334455';

    writeFileSync(credsFile, JSON.stringify({
      default: 'default',
      profiles: {
        default: { url: 'https://default.example.com', key: secretDefault },
        work: { url: 'https://work.example.com', key: secretWork },
      },
      routes: {
        paths: {
          [repoAlpha]: 'work',
        },
      },
    }), 'utf8');

    // 1. Explicit profile arg beats everything
    const c1 = resolveConnection({
      profile: 'work',
      settings: { defaultProfile: 'default', baseUrl: 'https://override.example.com' },
      cwd: dir,
      configPath: credsFile,
      env: { NB_HUB_URL: 'https://env.example.com', NB_HUB_KEY: secretEnv },
    });
    assert.equal(c1.profileName, 'work');
    assert.equal(c1.url, 'https://work.example.com');
    assert.equal(c1.key, secretWork);
    assert.equal(c1.source, 'profile:work');

    // 2. Plugin setting defaultProfile beats baseUrl & env
    const c2 = resolveConnection({
      settings: { defaultProfile: 'work', baseUrl: 'https://override.example.com' },
      configPath: credsFile,
      env: { NB_HUB_URL: 'https://env.example.com', NB_HUB_KEY: secretEnv },
    });
    assert.equal(c2.profileName, 'work');
    assert.equal(c2.url, 'https://work.example.com');

    // 3. Plugin setting baseUrl pairs with matching profile key and beats env
    const c3 = resolveConnection({
      settings: { baseUrl: 'https://work.example.com/' },
      configPath: credsFile,
      env: { NB_HUB_URL: 'https://env.example.com', NB_HUB_KEY: secretEnv },
    });
    assert.equal(c3.url, 'https://work.example.com');
    assert.equal(c3.key, secretWork);
    assert.equal(c3.source, 'setting:baseUrl');

    // 4. NB_HUB_URL + NB_HUB_KEY beats path route & default profile
    const c4 = resolveConnection({
      cwd: repoAlphaNested,
      configPath: credsFile,
      env: { NB_HUB_URL: 'https://env.example.com', NB_HUB_KEY: secretEnv },
    });
    assert.equal(c4.url, 'https://env.example.com');
    assert.equal(c4.key, secretEnv);
    assert.equal(c4.source, 'env:NB_HUB_URL');

    // 5. routes.paths longest prefix beats default profile
    const c5 = resolveConnection({
      cwd: repoAlphaNested,
      configPath: credsFile,
      env: {},
    });
    assert.equal(c5.profileName, 'work');
    assert.equal(c5.url, 'https://work.example.com');
    assert.equal(c5.source, 'path:work');

    // 6. Fallback to default profile
    const c6 = resolveConnection({
      cwd: path.join(dir, 'unrelated'),
      configPath: credsFile,
      env: {},
    });
    assert.equal(c6.profileName, 'default');
    assert.equal(c6.url, 'https://default.example.com');
    assert.equal(c6.source, 'config:default');

    // 7. Unmatched settings.baseUrl MUST fail closed (never reuse another server's saved profile key or mismatched NB_HUB_KEY)
    const c7 = resolveConnection({
      settings: { baseUrl: 'https://untrusted.example.com' },
      configPath: credsFile,
      env: {},
    });
    assert.equal(c7.url, 'https://untrusted.example.com');
    assert.equal(c7.key, '');
    assert.equal(c7.configured, false);

    const c8 = resolveConnection({
      settings: { baseUrl: 'https://untrusted.example.com' },
      configPath: credsFile,
      env: { NB_HUB_URL: 'https://env.example.com', NB_HUB_KEY: secretEnv },
    });
    assert.equal(c8.key, '');
    assert.equal(c8.configured, false);

    // Zero raw key leakage in public projections & redaction
    const serializedProfiles = JSON.stringify({ info: publicConnectionInfo(c1), profiles: c1.profiles });
    assert.equal(serializedProfiles.includes(secretDefault), false);
    assert.equal(serializedProfiles.includes(secretWork), false);
    assert.equal(serializedProfiles.includes(secretEnv), false);
    assert.match(maskKey(secretWork), /^nbk_work…1100$/);
    const scrubbed = redactSecrets(`Bearer ${secretWork} leaked ${secretDefault}`, [secretWork]);
    assert.equal(scrubbed.includes(secretWork), false);
    assert.equal(scrubbed.includes(secretDefault), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('client scrubs nbk_* keys from successful payloads, error codes, and error detail property keys', async () => {
  const dir = makeTempDir('subtext-redact-');
  const apiKey = 'nbk_redact_target_1234567890';
  const server = await startMockSubtextServer({
    'GET /v1/decision-inbox': () => ({
      status: 200,
      body: {
        scope: 'mine',
        counts: { total: 1, plan_approval: 1, pr_review: 0, ab_choice: 0, alert: 0, item_due: 0, triage_queue: 0 },
        entries: [
          {
            type: 'plan_approval',
            id: 'pln_sec',
            item_id: 'T-77',
            urgency: 1,
            at: '2026-12-01T12:00:00.000Z',
            plan: { plan_id: 'pln_sec', version: 1, problem_summary: `Echoed ${apiKey} and Bearer secret_tok_999` },
            item: { item_id: 'T-77', title: 'Redaction check', priority: 2 },
          },
        ],
        truncated: false,
      },
    }),
    'POST /v1/plans/pln_err/decide': () => ({
      status: 403,
      body: {
        error: {
          code: `err_${apiKey}`,
          message: `Denied for ${apiKey}`,
          details: { [apiKey]: `Bearer ${apiKey}` },
        },
      },
    }),
  });

  try {
    const credsFile = path.join(dir, 'credentials.json');
    writeFileSync(credsFile, JSON.stringify({
      default: 'default',
      profiles: { default: { url: server.baseUrl, key: apiKey } },
    }), 'utf8');

    const boot = await bootstrapPanel({ scope: 'mine' }, {}, { configPath: credsFile, subtextHome: path.join(dir, 'empty-st'), env: {} });
    const bootJson = JSON.stringify(boot);
    assert.equal(bootJson.includes(apiKey), false, 'Successful response payload must never retain raw nbk_* keys');
    assert.equal(bootJson.includes('secret_tok_999'), false, 'Successful response payload must scrub Bearer tokens');

    await assert.rejects(
      () => executeDecision({ action: 'plan_approve', plan_id: 'pln_err' }, {}, { configPath: credsFile, env: {} }),
      (err) => {
        const serialized = JSON.stringify(err.toJSON());
        assert.equal(serialized.includes(apiKey), false, 'Error code, message, and detail keys must scrub raw API keys');
        return true;
      },
    );
    assert.deepEqual(server.unexpected, []);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queueDecision preserves created_item_id on plan failure and rejects malformed plan responses missing plan_id', async () => {
  const dir = makeTempDir('subtext-partial-');
  const apiKey = 'nbk_partial_secret_112233';
  let seq = 0;
  const server = await startMockSubtextServer({
    'POST /v1/items': (req) => ({
      status: 200,
      body: { item: { item_id: `T-${200 + (++seq)}`, title: req.body.title } },
    }),
    'POST /v1/items/T-201/plans': () => ({
      status: 500,
      body: { error: { code: 'plan_write_failed', message: 'Transient DB lock' } },
    }),
    'POST /v1/items/T-202/plans': () => ({
      status: 200,
      body: { plan: { version: 1, status: 'awaiting_approval' } },
    }),
  });

  try {
    const credsFile = path.join(dir, 'credentials.json');
    writeFileSync(credsFile, JSON.stringify({
      default: 'default',
      profiles: { default: { url: server.baseUrl, key: apiKey } },
    }), 'utf8');

    await assert.rejects(
      () => queueDecision({ title: 'Partial failure item', problem_summary: 'Context' }, {}, { configPath: credsFile, env: {} }),
      (err) => {
        assert.equal(err.status, 500);
        assert.equal(err.details?.created_item_id, 'T-201');
        assert.equal(err.details?.retry_with_item_id, 'T-201');
        return true;
      },
    );

    await assert.rejects(
      () => queueDecision({ title: 'Missing plan id item', problem_summary: 'Context' }, {}, { configPath: credsFile, env: {} }),
      (err) => {
        assert.equal(err.status, 502);
        assert.equal(err.code, 'invalid_plan_response');
        assert.equal(err.details?.created_item_id, 'T-202');
        return true;
      },
    );
    assert.deepEqual(server.unexpected, []);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('subtext_queue_decision creates item + versioned plan, and attaches v2 to existing item_id without duplicating item', async () => {
  const dir = makeTempDir('subtext-queue-');
  const apiKey = 'nbk_test_queue_secret_776655';
  const server = await startMockSubtextServer({
    'POST /v1/items': (req) => ({
      status: 200,
      body: {
        item: {
          item_id: 'T-108',
          title: req.body.title,
          kind: req.body.kind,
          priority: req.body.priority,
        },
      },
    }),
    'POST /v1/items/T-108/plans': (req) => ({
      status: 200,
      body: {
        plan: {
          plan_id: 'pln_108_v1',
          item_id: 'T-108',
          version: 1,
          status: 'awaiting_approval',
          problem_summary: req.body.problem_summary,
        },
      },
    }),
    'POST /v1/items/T-42/plans': () => ({
      status: 200,
      body: {
        plan: {
          plan_id: 'pln_42_v2',
          item_id: 'T-42',
          version: 2,
          status: 'awaiting_approval',
        },
      },
    }),
  });

  try {
    const credsFile = path.join(dir, 'credentials.json');
    writeFileSync(credsFile, JSON.stringify({
      default: 'default',
      profiles: { default: { url: server.baseUrl, key: apiKey } },
    }), 'utf8');

    const res1 = await queueDecision(
      {
        title: 'Choose default storage backend for audit logs',
        problem_summary: 'Need durable append-only storage with fast range scans.',
        options: [
          { label: 'Option A: SQLite WAL', summary: 'Built-in node:sqlite, indexed queries, zero extra infra.', recommended: true },
          { label: 'Option B: Daily JSONL', summary: 'Human-readable files, slower filtering.' },
        ],
        recommendation: 'Option A gives indexed reads and atomic writes out of the box.',
        priority: 1,
        proposed_files: ['src/audit/store.mjs', 'test/audit.test.mjs'],
        target_repo: 'owner/repo',
        project: 'core',
      },
      { sessionId: 'sess_abc', workspaceId: 'ws_main' },
      { configPath: credsFile, env: { NB_HUB_WAKE_ID: 'wk_900' } },
    );

    assert.equal(res1.ok, true);
    assert.equal(res1.item_id, 'T-108');
    assert.equal(res1.plan_id, 'pln_108_v1');
    assert.equal(res1.version, 1);
    assert.equal(res1.status, 'awaiting_approval');
    assert.equal(res1.created_new_item, true);
    assert.equal(res1.console_url, `${server.baseUrl}/console/items?item=T-108`);
    assert.equal(JSON.stringify(res1).includes(apiKey), false);

    // Inspect exact wire requests
    assert.equal(server.requests.length, 2);
    const [itemReq, planReq] = server.requests;
    assert.equal(itemReq.headers.authorization, `Bearer ${apiKey}`);
    assert.equal(itemReq.headers['x-wake-id'], 'wk_900');
    assert.match(itemReq.headers['idempotency-key'], /^kiki_subtext_/);
    assert.equal(itemReq.body.kind, 'todo');
    assert.equal(itemReq.body.priority, 1);
    assert.equal(itemReq.body.project_id, 'core');
    assert.equal(itemReq.body.target_repo, 'owner/repo');
    assert.ok(Date.parse(itemReq.body.next_check_at) > Date.now());
    assert.equal(itemReq.body.meta.source, 'kiki-subtext');
    assert.equal(itemReq.body.meta.kiki_session_id, 'sess_abc');
    assert.equal(itemReq.body.meta.kiki_workspace_id, 'ws_main');

    assert.equal(planReq.body.notify_im, false);
    assert.match(planReq.body.problem_summary, /\[Recommended\] Option A: SQLite WAL/);
    assert.match(planReq.body.problem_summary, /Recommendation: Option A gives indexed reads/);
    assert.deepEqual(planReq.body.proposed_files, ['src/audit/store.mjs', 'test/audit.test.mjs']);

    // Attach v2 plan to existing item T-42 without calling POST /v1/items
    const res2 = await queueDecision(
      {
        item_id: 'T-42',
        title: 'Attach revised rollout plan',
        problem_summary: 'Split rollout into canary + GA.',
        notify_im: true,
      },
      {},
      { configPath: credsFile, env: {} },
    );
    assert.equal(res2.ok, true);
    assert.equal(res2.item_id, 'T-42');
    assert.equal(res2.plan_id, 'pln_42_v2');
    assert.equal(res2.version, 2);
    assert.equal(res2.created_new_item, false);
    assert.equal(server.requests.length, 3);
    assert.equal(server.requests[2].pathname, '/v1/items/T-42/plans');
    assert.equal(server.requests[2].body.notify_im, true);
    assert.deepEqual(server.unexpected, []);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('subtext_inbox merges remote /v1/decision-inbox with local branches.json and supports type filtering', async () => {
  const dir = makeTempDir('subtext-inbox-');
  const apiKey = 'nbk_test_inbox_secret_334455';
  const subtextHome = path.join(dir, 'subtext');
  mkdirSync(path.join(subtextHome, 'state'), { recursive: true });
  writeFileSync(path.join(subtextHome, 'state', 'branches.json'), JSON.stringify({
    'c:/repos/alpha::feat/auth': {
      repo_root: 'C:/repos/alpha',
      branch: 'feat/auth',
      round: 2,
      gatekeeper_lane: 'code',
      last_verdict: 'HELD_FOR_LEAD',
      last_head_sha: 'a1b2c3d4e5f600001111',
      open_findings: [{ id: 'F-1', file: 'src/auth.ts', line: 42, message: 'Missing nonce check' }],
      closed: false,
      updated_at: '2026-12-01T10:00:00.000Z',
    },
    'c:/repos/alpha::fix/merged': {
      repo_root: 'C:/repos/alpha',
      branch: 'fix/merged',
      round: 1,
      last_verdict: 'APPROVED',
      last_head_sha: '9999888877776666',
      approved_head_sha: '9999888877776666',
      closed: true,
      updated_at: '2026-11-30T08:00:00.000Z',
    },
  }), 'utf8');

  const server = await startMockSubtextServer({
    'GET /v1/decision-inbox': (req) => ({
      status: 200,
      body: {
        scope: req.searchParams.scope || 'mine',
        counts: {
          total: 3,
          plan_approval: 1,
          pr_review: 1,
          ab_choice: 1,
          alert: 1,
          item_due: 0,
          triage_queue: 2,
        },
        entries: [
          {
            type: 'plan_approval',
            id: 'pln_1',
            item_id: 'T-10',
            urgency: 0,
            at: '2026-12-01T11:00:00.000Z',
            plan: { plan_id: 'pln_1', version: 1, problem_summary: 'Switch cache driver' },
            item: { item_id: 'T-10', title: 'Cache driver migration', priority: 1 },
          },
          {
            type: 'pr_review',
            id: 'pr_1',
            item_id: 'T-11',
            urgency: 1,
            at: '2026-12-01T10:30:00.000Z',
            has_ab_choice: true,
            checks_summary: { passed: 2, failed: 0, pending: 0 },
            pull_request: {
              pr_id: 'pr_1',
              repo: 'owner/repo',
              head_branch: 'feat/ui-ab',
              head_sha: 'deadbeef1234',
              status: 'ready',
              title: 'Redesign inbox header',
              ab_variants: [
                { key: 'A', label: 'Compact', summary: 'Single toolbar row' },
                { key: 'B', label: 'Split', summary: 'Two-tier bar' },
              ],
            },
          },
          {
            type: 'alert',
            id: 'alt_1',
            item_id: 'F-9',
            urgency: 0,
            at: '2026-12-01T09:00:00.000Z',
            alert: { alert_id: 'alt_1', urgency: 'urgent', reason: 'handoff', summary: 'Customer waiting on billing confirmation' },
          },
        ],
        truncated: false,
      },
    }),
  });

  try {
    const credsFile = path.join(dir, 'credentials.json');
    writeFileSync(credsFile, JSON.stringify({
      default: 'default',
      profiles: { default: { url: server.baseUrl, key: apiKey } },
    }), 'utf8');

    const full = await fetchInbox(
      { scope: 'mine', type: 'all', include_local_gates: true },
      {},
      { configPath: credsFile, subtextHome, env: {} },
    );
    assert.equal(full.ok, true);
    assert.equal(full.configured, true);
    assert.equal(full.counts.total, 4);
    assert.equal(full.counts.local_gates, 1);
    assert.equal(full.entries.length, 4);
    assert.equal(full.entries[3].type, 'local_gate');
    assert.equal(full.entries[3].gate.branch, 'feat/auth');
    assert.equal(JSON.stringify(full).includes(apiKey), false);

    // Filter ab_choice only
    const abOnly = await fetchInbox(
      { type: 'ab_choice' },
      {},
      { configPath: credsFile, subtextHome, env: {} },
    );
    assert.equal(abOnly.entries.length, 1);
    assert.equal(abOnly.entries[0].id, 'pr_1');

    // Filter local_gates only does NOT even hit remote HTTP
    const preCount = server.requests.length;
    const localOnly = await fetchInbox(
      { type: 'local_gates' },
      {},
      { configPath: path.join(dir, 'missing-creds.json'), subtextHome, env: {} },
    );
    assert.equal(server.requests.length, preCount);
    assert.equal(localOnly.entries.length, 1);
    assert.equal(localOnly.entries[0].gate.last_verdict, 'HELD_FOR_LEAD');

    // F7: entries.length strictly respects limit (even when include_local_gates is true),
    // while dedicated local_gates field preserves full local branch gate list.
    const fullPage = await fetchInbox(
      { scope: 'mine', type: 'all', limit: 2, include_local_gates: true },
      {},
      { configPath: credsFile, subtextHome, env: {} },
    );
    assert.equal(fullPage.truncated, true);
    assert.equal(fullPage.entries.length, 2);
    assert.equal(fullPage.local_gates.length, 1);
    assert.equal(fullPage.local_gates[0].branch, 'feat/auth');

    // Missing branches.json degrades cleanly to empty array
    const emptyGates = readLocalGates({ subtextHome: path.join(dir, 'nonexistent-subtext') });
    assert.equal(emptyGates.exists, false);
    assert.deepEqual(emptyGates.branches, []);
    assert.deepEqual(server.unexpected, []);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('subtext_decide covers plan/PR/item/alert actions and passes 403 person_decides & 409 conflicts verbatim without leaking keys', async () => {
  const dir = makeTempDir('subtext-decide-');
  const apiKey = 'nbk_test_decide_secret_556677';
  const server = await startMockSubtextServer({
    'POST /v1/plans/pln_ok/decide': (req) => ({
      status: 200,
      body: { plan: { plan_id: 'pln_ok', status: req.body.decision, item_id: 'T-5' }, item: { item_id: 'T-5' } },
    }),
    'POST /v1/plans/pln_ai_denied/decide': () => ({
      status: 403,
      body: {
        error: {
          code: 'person_decides',
          message: `Only a person may approve a plan (token ${apiKey} rejected).`,
        },
      },
    }),
    'POST /v1/pull-requests/pr_7/approve': (req) => ({
      status: 200,
      body: { pull_request: { pr_id: 'pr_7', item_id: 'T-7', approved_head_sha: req.body.head_sha } },
    }),
    'POST /v1/pull-requests/pr_7/select-variant': (req) => ({
      status: 200,
      body: { pull_request: { pr_id: 'pr_7', selected_variant: req.body.variant } },
    }),
    'POST /v1/pull-requests/pr_7/merge': (req) => ({
      status: 409,
      body: { error: { code: 'head_sha_mismatch', message: `Expected ${req.body.expected_head_sha}, head moved.` } },
    }),
    'POST /v1/notes': (req) => ({
      status: 200,
      body: { note: { note_id: 'nt_1', subject_id: req.body.subject_id, body: req.body.body } },
    }),
    'POST /v1/items/T-9/close': (req) => ({
      status: 200,
      body: { item: { item_id: 'T-9', state: req.body.state, resolution: req.body.resolution } },
    }),
    'POST /v1/alerts/alt_2/handle': () => ({
      status: 200,
      body: { alert: { alert_id: 'alt_2', handled_at: '2026-12-01T12:00:00.000Z' } },
    }),
  });

  try {
    const credsFile = path.join(dir, 'credentials.json');
    writeFileSync(credsFile, JSON.stringify({
      default: 'default',
      profiles: { default: { url: server.baseUrl, key: apiKey } },
    }), 'utf8');
    const deps = { configPath: credsFile, env: {} };

    const rApprove = await executeDecision({ action: 'plan_approve', plan_id: 'pln_ok', note: 'Ship it', queue_run: false }, {}, deps);
    assert.equal(rApprove.ok, true);
    assert.equal(rApprove.result.plan.status, 'approved');

    const rRevise = await executeDecision({ action: 'plan_revise', plan_id: 'pln_ok', note: 'Add rollback test' }, {}, deps);
    assert.equal(rRevise.result.plan.status, 'revised');

    const rReject = await executeDecision({ action: 'plan_reject', plan_id: 'pln_ok', note: 'Not now', cancel_item: true }, {}, deps);
    assert.equal(rReject.result.plan.status, 'rejected');

    const rPrApprove = await executeDecision({ action: 'pr_approve', pr_id: 'pr_7', head_sha: 'abc12345' }, {}, deps);
    assert.equal(rPrApprove.result.pull_request.approved_head_sha, 'abc12345');

    const rVariant = await executeDecision({ action: 'pr_select_variant', pr_id: 'pr_7', variant: 'B' }, {}, deps);
    assert.equal(rVariant.result.pull_request.selected_variant, 'B');

    const rNote = await executeDecision({ action: 'item_note', item_id: 'T-9', note: 'Checked with ops' }, {}, deps);
    assert.equal(rNote.result.note.subject_id, 'T-9');

    const rClose = await executeDecision({ action: 'item_close', item_id: 'T-9', state: 'done', resolution: 'fixed' }, {}, deps);
    assert.equal(rClose.result.item.state, 'done');

    const rAlert = await executeDecision({ action: 'alert_handle', alert_id: 'alt_2' }, {}, deps);
    assert.equal(rAlert.result.alert.alert_id, 'alt_2');

    // 403 person_decides surfaces cleanly and scrubs raw key
    await assert.rejects(
      () => executeDecision({ action: 'plan_approve', plan_id: 'pln_ai_denied' }, {}, deps),
      (err) => {
        assert.equal(err.status, 403);
        assert.equal(err.code, 'person_decides');
        assert.equal(err.message.includes(apiKey), false, 'Error message must scrub raw API keys');
        return true;
      },
    );

    // 409 conflict on pr_merge surfaces cleanly
    await assert.rejects(
      () => executeDecision({ action: 'pr_merge', pr_id: 'pr_7', head_sha: 'oldsha12' }, {}, deps),
      (err) => err.status === 409 && err.code === 'head_sha_mismatch',
    );

    assert.deepEqual(server.unexpected, []);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('subtext_gate reads local state, guards flag injection, and runs subtext approve with shell:false', async () => {
  const dir = makeTempDir('subtext-gate-');
  try {
    const subtextHome = path.join(dir, 'subtext');
    mkdirSync(path.join(subtextHome, 'state'), { recursive: true });
    writeFileSync(path.join(subtextHome, 'state', 'branches.json'), JSON.stringify({
      'c:/repos/demo::feat/gate': {
        repo_root: 'C:/repos/demo',
        branch: 'feat/gate',
        round: 2,
        last_verdict: 'HELD_FOR_LEAD',
        last_head_sha: '11223344aabb',
        open_findings: [],
        closed: false,
        updated_at: '2026-12-01T12:00:00.000Z',
      },
    }), 'utf8');

    const status = await runGate({ action: 'status' }, {}, { subtextHome, env: {} });
    assert.equal(status.ok, true);
    assert.equal(status.count, 1);
    assert.equal(status.held_count, 1);
    assert.equal(status.branches[0].branch, 'feat/gate');

    // Reject branch starting with '-'
    await assert.rejects(
      () => runGate({ action: 'approve', branch: '--evil' }, {}, { subtextHome, env: {} }),
      (err) => err.code === 'invalid_branch',
    );

    // Reject non-hex head_sha
    await assert.rejects(
      () => runGate({ action: 'approve', branch: 'feat/gate', head_sha: 'not-a-sha!' }, {}, { subtextHome, env: {} }),
      (err) => err.code === 'invalid_head_sha',
    );

    const calls = [];
    const approved = await runGate(
      {
        action: 'approve',
        branch: 'feat/gate',
        repo: 'C:/repos/demo',
        head_sha: '11223344aabb',
        reason: 'Verified locally',
      },
      {},
      {
        subtextHome,
        env: {},
        execFileImpl: async (bin, args, opts) => {
          calls.push({ bin, args, opts });
          return { stdout: JSON.stringify({ branch: 'feat/gate', approved_head_sha: '11223344aabb', last_verdict: 'APPROVED' }) };
        },
      },
    );
    assert.equal(approved.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, 'subtext');
    assert.equal(calls[0].opts.shell, false);
    assert.deepEqual(calls[0].args, [
      'approve', 'feat/gate', '--repo', 'C:/repos/demo', '--sha', '11223344aabb', '--reason', 'Verified locally', '--json',
    ]);
    assert.equal(approved.entry.last_verdict, 'APPROVED');

    // Real subprocess proof: when <subtextHome>/bin/subtext.mjs exists, runGate invokes Node directly with shell:false
    mkdirSync(path.join(subtextHome, 'bin'), { recursive: true });
    writeFileSync(
      path.join(subtextHome, 'bin', 'subtext.mjs'),
      `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), subtext_home: process.env.SUBTEXT_HOME, last_verdict: 'APPROVED' }));\n`,
      'utf8',
    );
    const realApproved = await runGate(
      { action: 'approve', branch: 'feat/gate', head_sha: '11223344aabb', reason: 'Real node launch' },
      {},
      { subtextHome, env: {} },
    );
    assert.equal(realApproved.ok, true);
    assert.equal(realApproved.entry.last_verdict, 'APPROVED');
    assert.equal(realApproved.entry.subtext_home, subtextHome);
    assert.deepEqual(realApproved.entry.argv, ['approve', 'feat/gate', '--sha', '11223344aabb', '--reason', 'Real node launch', '--json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handlePanelRequest routes bootstrap, inbox, queue, decide, gate, and rejects unknown actions', async () => {
  const dir = makeTempDir('subtext-panel-');
  const apiKey = 'nbk_test_panel_secret_990011';
  const subtextHome = path.join(dir, 'subtext');
  mkdirSync(path.join(subtextHome, 'state'), { recursive: true });
  writeFileSync(path.join(subtextHome, 'state', 'branches.json'), JSON.stringify({}), 'utf8');

  const server = await startMockSubtextServer({
    'GET /v1/decision-inbox': () => ({
      status: 200,
      body: {
        scope: 'mine',
        counts: { total: 1, plan_approval: 1, pr_review: 0, ab_choice: 0, alert: 0, item_due: 0, triage_queue: 0 },
        entries: [
          {
            type: 'plan_approval',
            id: 'pln_p1',
            item_id: 'T-1',
            urgency: 1,
            at: '2026-12-01T12:00:00.000Z',
            plan: { plan_id: 'pln_p1', version: 1, problem_summary: 'Approve migration' },
            item: { item_id: 'T-1', title: 'Panel test plan', priority: 2 },
          },
        ],
        truncated: false,
      },
    }),
    'POST /v1/items': (req) => ({
      status: 200,
      body: { item: { item_id: 'T-2', title: req.body.title } },
    }),
    'POST /v1/items/T-2/plans': () => ({
      status: 200,
      body: { plan: { plan_id: 'pln_p2', item_id: 'T-2', version: 1, status: 'awaiting_approval' } },
    }),
    'POST /v1/notes': (req) => ({
      status: 200,
      body: { note: { note_id: 'nt_p1', subject_id: req.body.subject_id, body: req.body.body } },
    }),
  });

  try {
    const credsFile = path.join(dir, 'credentials.json');
    writeFileSync(credsFile, JSON.stringify({
      default: 'default',
      profiles: { default: { url: server.baseUrl, key: apiKey } },
    }), 'utf8');
    const deps = { configPath: credsFile, subtextHome, env: {} };

    const boot = await handlePanelRequest('bootstrap', { scope: 'mine' }, {}, deps);
    assert.equal(boot.ok, true);
    assert.equal(boot.configured, true);
    assert.equal(boot.entries.length, 1);
    assert.equal(JSON.stringify(boot).includes(apiKey), false);

    const inbox = await handlePanelRequest('inbox', { scope: 'mine' }, {}, deps);
    assert.equal(inbox.ok, true);
    assert.equal(inbox.counts.plan_approval, 1);

    const queued = await handlePanelRequest('queue', { title: 'Panel quick item', problem_summary: 'Decide A vs B' }, {}, deps);
    assert.equal(queued.ok, true);
    assert.equal(queued.item_id, 'T-2');

    // Non-human-only actions (item_note) succeed via API key without Console sign-in
    const noted = await handlePanelRequest('decide', { action: 'item_note', item_id: 'T-1', note: 'Checked' }, {}, deps);
    assert.equal(noted.ok, true);
    assert.equal(noted.result.note.note_id, 'nt_p1');

    // Human-only actions (plan_approve, pr_merge) fail closed with 401 sign_in_required when signed out (zero API-key fallback!)
    const preDecideCount = server.requests.length;
    const planDenied = await handlePanelRequest('decide', { action: 'plan_approve', plan_id: 'pln_p1', item_id: 'T-1' }, {}, deps);
    assert.equal(planDenied.ok, false);
    assert.equal(planDenied.error.status, 401);
    assert.equal(planDenied.error.code, 'sign_in_required');
    assert.equal(planDenied.error.details.sign_in_required, true);

    const mergeDenied = await handlePanelRequest('decide', { action: 'pr_merge', pr_id: 'pr_1', item_id: 'T-1' }, {}, deps);
    assert.equal(mergeDenied.ok, false);
    assert.equal(mergeDenied.error.status, 401);
    assert.equal(mergeDenied.error.code, 'sign_in_required');
    assert.equal(server.requests.length, preDecideCount, 'Signed-out human-only panel decisions must fail closed before sending any API-key HTTP request');

    const gate = await handlePanelRequest('gate', { action: 'status' }, {}, deps);
    assert.equal(gate.ok, true);
    assert.equal(gate.count, 0);

    const unknown = await handlePanelRequest('nonexistent_action', {}, {}, deps);
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, 'unknown_panel_action');

    assert.deepEqual(server.unexpected, []);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Option A: panel-only POST /v1/session human sign-in/out unlocks human decisions while agent tool subtext_decide NEVER uses panel cookies', async () => {
  const dir = makeTempDir('subtext-panel-session-');
  const kikiHome = path.join(dir, 'kiki-home');
  const subtextHome = path.join(dir, 'subtext');
  mkdirSync(path.join(subtextHome, 'state'), { recursive: true });
  writeFileSync(path.join(subtextHome, 'state', 'branches.json'), JSON.stringify({}), 'utf8');

  const agentKey = 'nbk_agent_only_secret_11223344';
  const sessionToken1 = 'nbs_human_cookie_secret_alpha_99887766';
  const sessionToken2 = 'nbs_human_cookie_secret_beta_55443322';
  const loginLinkToken = 'nbl_onetime_login_secret_77665544';
  const userPassword = 'super-secret-password-123';
  const activeSessions = new Set();

  const serverA = await startMockSubtextServer({
    'POST /v1/session': (req) => {
      if (req.body?.email === 'alice@example.com' && req.body?.password === userPassword && req.body?.totp === '123456') {
        activeSessions.add(sessionToken1);
        return {
          status: 200,
          headers: {
            'set-cookie': `nbhub_session=${encodeURIComponent(sessionToken1)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`,
          },
          body: { ok: true, user_id: 'usr_alice', must_set_password: false },
        };
      }
      if (req.body?.token === loginLinkToken) {
        activeSessions.add(sessionToken2);
        return {
          status: 200,
          headers: {
            'set-cookie': `nbhub_session=${encodeURIComponent(sessionToken2)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`,
          },
          body: { ok: true, user_id: 'usr_alice', must_set_password: true },
        };
      }
      return {
        status: 401,
        body: { error: { code: 'invalid_credentials', message: 'Wrong email or password.' } },
      };
    },
    'GET /v1/me': (req) => {
      assert.equal(req.headers.authorization, undefined, 'Cookie auth must NOT send Authorization header');
      const cookie = String(req.headers.cookie || '');
      const tok = cookie.startsWith('nbhub_session=') ? decodeURIComponent(cookie.slice('nbhub_session='.length)) : '';
      if (!activeSessions.has(tok)) {
        return { status: 401, body: { error: { code: 'unauthorized', message: 'Invalid session' } } };
      }
      return {
        status: 200,
        body: {
          user: { user_id: 'usr_alice', name: 'Alice', email: 'alice@example.com', role: 'admin', kind: 'human' },
          auth: { via: 'session', mfa: true },
          key: { key_id: 'ses_alice', kind: 'login', scopes: ['read', 'write', 'send', 'admin'] },
        },
      };
    },
    'DELETE /v1/session': (req) => {
      assert.equal(req.headers['x-nb-hub'], '1', 'DELETE /v1/session must send X-NB-Hub: 1');
      assert.equal(req.headers.authorization, undefined);
      const cookie = String(req.headers.cookie || '');
      const tok = cookie.startsWith('nbhub_session=') ? decodeURIComponent(cookie.slice('nbhub_session='.length)) : '';
      activeSessions.delete(tok);
      return {
        status: 200,
        headers: { 'set-cookie': 'nbhub_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' },
        body: { ok: true },
      };
    },
    'GET /v1/decision-inbox': () => ({
      status: 200,
      body: {
        scope: 'mine',
        counts: { total: 1, plan_approval: 1, pr_review: 0, ab_choice: 0, alert: 0, item_due: 0, triage_queue: 0 },
        entries: [{
          type: 'plan_approval',
          id: 'pln_gate',
          item_id: 'T-55',
          urgency: 1,
          at: '2026-12-02T00:00:00.000Z',
          plan: { plan_id: 'pln_gate', version: 1, problem_summary: 'Approve Option A' },
          item: { item_id: 'T-55', title: 'Gate test', priority: 2 },
        }],
        truncated: false,
      },
    }),
    'POST /v1/plans/pln_gate/decide': (req) => {
      if (req.headers.authorization) {
        return {
          status: 403,
          body: { error: { code: 'person_decides', message: 'Only a person may approve a plan.' } },
        };
      }
      if (req.headers['x-nb-hub'] !== '1') {
        return { status: 403, body: { error: { code: 'csrf', message: 'Send header X-NB-Hub: 1.' } } };
      }
      const cookie = String(req.headers.cookie || '');
      const tok = cookie.startsWith('nbhub_session=') ? decodeURIComponent(cookie.slice('nbhub_session='.length)) : '';
      if (!activeSessions.has(tok)) {
        return { status: 401, body: { error: { code: 'unauthorized', message: 'Session expired' } } };
      }
      return {
        status: 200,
        body: { plan: { plan_id: 'pln_gate', status: req.body.decision, item_id: 'T-55' }, item: { item_id: 'T-55' } },
      };
    },
  });

  // Second server to prove cookies are strictly scoped per normalized baseUrl
  const serverB = await startMockSubtextServer({
    'POST /v1/plans/pln_b/decide': (req) => {
      assert.equal(req.headers.cookie, undefined, 'Cookie for Server A must NEVER be sent to Server B');
      return {
        status: 403,
        body: { error: { code: 'person_decides', message: 'Only a person may approve a plan.' } },
      };
    },
  });

  try {
    const credsFile = path.join(dir, 'credentials.json');
    writeFileSync(credsFile, JSON.stringify({
      default: 'a',
      profiles: {
        a: { url: serverA.baseUrl, key: agentKey },
        b: { url: serverB.baseUrl, key: agentKey },
      },
    }), 'utf8');

    const ctx = { kikiHome, settings: {} };
    const deps = { configPath: credsFile, subtextHome, env: {} };

    // 1. Before sign-in, bootstrap reports human_session.signed_in === false
    const bootBefore = await handlePanelRequest('bootstrap', { scope: 'mine' }, ctx, deps);
    assert.equal(bootBefore.ok, true);
    assert.equal(bootBefore.human_session.signed_in, false);

    // 2. Panel sign_in with email + password + totp stores cookie in plugin-data/kiki-subtext/panel-sessions.json
    const signedIn = await handlePanelRequest('sign_in', {
      baseUrl: serverA.baseUrl,
      email: 'alice@example.com',
      password: userPassword,
      totp: '123456',
    }, ctx, deps);
    assert.equal(signedIn.ok, true);
    assert.equal(signedIn.human_session.signed_in, true);
    assert.equal(signedIn.human_session.user.name, 'Alice');
    const signedInJson = JSON.stringify(signedIn);
    assert.equal(signedInJson.includes(sessionToken1), false, 'sign_in must NEVER return raw nbs_* cookie to panel.html');
    assert.equal(signedInJson.includes(userPassword), false, 'sign_in must NEVER return raw password');

    const sessionFile = path.join(kikiHome, 'plugin-data', 'kiki-subtext', 'panel-sessions.json');
    const savedRaw = JSON.parse(readFileSync(sessionFile, 'utf8'));
    assert.equal(savedRaw.sessions[serverA.baseUrl].token, sessionToken1);

    // 3. Panel decide uses Cookie + X-NB-Hub: 1 (NO Authorization) and succeeds!
    const panelApprove = await handlePanelRequest('decide', {
      action: 'plan_approve',
      plan_id: 'pln_gate',
      item_id: 'T-55',
      baseUrl: serverA.baseUrl,
    }, ctx, deps);
    assert.equal(panelApprove.ok, true);
    assert.equal(panelApprove.auth_via, 'panel_session');
    assert.equal(panelApprove.result.plan.status, 'approved');
    assert.equal(JSON.stringify(panelApprove).includes(sessionToken1), false);

    // 4. HARD SECURITY PROOF (nb-hub Invariant #10):
    // Even with a live human session saved under ctx.kikiHome, the registered AI agent tool `subtext_decide`
    // MUST ONLY send the agent API key, NEVER send Cookie/X-NB-Hub, and MUST be blocked by 403 person_decides!
    const registeredTools = createRegisteredTools();
    const decideTool = registeredTools.get('subtext_decide');
    const preReqCount = serverA.requests.length;
    const prevEnvConfig = process.env.NB_HUB_CONFIG;
    process.env.NB_HUB_CONFIG = credsFile;
    let agentToolRes;
    try {
      agentToolRes = await decideTool.fn(
        { action: 'plan_approve', plan_id: 'pln_gate', item_id: 'T-55' },
        { kikiHome, settings: {} },
      );
    } finally {
      if (prevEnvConfig === undefined) delete process.env.NB_HUB_CONFIG;
      else process.env.NB_HUB_CONFIG = prevEnvConfig;
    }
    assert.equal(agentToolRes.isError, true, 'Agent tool subtext_decide must be rejected with 403 person_decides');
    const agentPayload = JSON.parse(agentToolRes.output);
    assert.equal(agentPayload.ok, false);
    assert.equal(agentPayload.error.status, 403);
    assert.equal(agentPayload.error.code, 'person_decides');
    const agentHttpReq = serverA.requests[preReqCount];
    assert.equal(agentHttpReq.headers.authorization, `Bearer ${agentKey}`);
    assert.equal(agentHttpReq.headers.cookie, undefined, 'Agent tool MUST NEVER send panel human session cookie');

    // 5. Cross-server isolation: cookie for Server A is NEVER sent to Server B, and Server B fails closed with 401 sign_in_required
    const crossServer = await handlePanelRequest('decide', {
      action: 'plan_approve',
      plan_id: 'pln_b',
      profile: 'b',
      baseUrl: serverB.baseUrl,
    }, ctx, deps);
    assert.equal(crossServer.ok, false);
    assert.equal(crossServer.error.status, 401);
    assert.equal(crossServer.error.code, 'sign_in_required');
    assert.equal(crossServer.error.details.sign_in_required, true);
    assert.equal(serverB.requests.length, 0, 'Cross-server decision without Server B session must fail closed with zero HTTP traffic to Server B');

    // 6. Expired server session returns 401 -> clears stale entry from panel-sessions.json cleanly
    activeSessions.delete(sessionToken1);
    const expiredRes = await handlePanelRequest('decide', {
      action: 'plan_approve',
      plan_id: 'pln_gate',
      item_id: 'T-55',
      baseUrl: serverA.baseUrl,
    }, ctx, deps);
    assert.equal(expiredRes.ok, false);
    assert.equal(expiredRes.error.status, 401);
    assert.equal(expiredRes.error.code, 'session_expired');
    assert.equal(expiredRes.error.details.session_cleared, true);
    assert.equal(expiredRes.error.details.sign_in_required, true);
    const afterExpireStore = JSON.parse(readFileSync(sessionFile, 'utf8'));
    assert.equal(afterExpireStore.sessions[serverA.baseUrl], undefined, 'Stale 401 session must be removed from disk');

    // 7. One-time login link URL sign-in + sign_out (DELETE /v1/session)
    const tokenSignIn = await handlePanelRequest('sign_in', {
      baseUrl: serverA.baseUrl,
      token: `${serverA.baseUrl}/console/login#token=${loginLinkToken}`,
    }, ctx, deps);
    assert.equal(tokenSignIn.ok, true);
    assert.equal(tokenSignIn.must_set_password, true);
    assert.equal(JSON.stringify(tokenSignIn).includes(loginLinkToken), false);
    assert.equal(JSON.stringify(tokenSignIn).includes(sessionToken2), false);
    assert.equal(activeSessions.has(sessionToken2), true);

    const signedOut = await handlePanelRequest('sign_out', { baseUrl: serverA.baseUrl }, ctx, deps);
    assert.equal(signedOut.ok, true);
    assert.equal(signedOut.remote_revoked, true);
    assert.equal(signedOut.human_session.signed_in, false);
    assert.equal(activeSessions.has(sessionToken2), false, 'DELETE /v1/session must revoke server session');
    const afterSignOutStore = JSON.parse(readFileSync(sessionFile, 'utf8'));
    assert.equal(afterSignOutStore.sessions[serverA.baseUrl], undefined);

    assert.deepEqual(serverA.unexpected, []);
    assert.deepEqual(serverB.unexpected, []);
  } finally {
    await serverA.close();
    await serverB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F1: secret scrubbing removes nbk_*, nbs_*, nbl_*, and nbhub_session across makeInputError, publicConnectionInfo, and formatErrorResult', () => {
  const nbk = 'nbk_f1_secret_99887766';
  const nbs = 'nbs_f1_session_55443322';
  const nbl = 'nbl_f1_onetime_11002233';

  const inputErr = makeInputError(`bad_${nbs}`, `Rejected ${nbk}, ${nbs}, ${nbl}, nbhub_session=${nbs}`);
  const formatted = formatErrorResult(inputErr);
  const errStr = JSON.stringify(formatted);
  assert.equal(errStr.includes(nbk), false);
  assert.equal(errStr.includes(nbs), false);
  assert.equal(errStr.includes(nbl), false);

  const info = publicConnectionInfo({
    configured: false,
    profileName: `prof_${nbs}`,
    source: `src_${nbl}`,
    url: `https://hub.example.com/?t=${nbl}`,
    key: nbk,
    configFile: `/tmp/${nbk}/credentials.json`,
    configExists: true,
    configParseError: `Unexpected token near "${nbk}" and "${nbs}"`,
    matchedPrefix: `/repo/${nbl}`,
  });
  const infoStr = JSON.stringify(info);
  assert.equal(infoStr.includes(nbk), false);
  assert.equal(infoStr.includes(nbs), false);
  assert.equal(infoStr.includes(nbl), false);
});

test('F2: URL-bound key matching prevents sending key for URL A to URL B in selectedProfile, path, default, and bound baseUrl', () => {
  const dir = makeTempDir('subtext-f2-');
  try {
    const credsFile = path.join(dir, 'credentials.json');
    const keyA = 'nbk_server_a_secret_111111';
    const keyEnvB = 'nbk_server_b_env_222222';
    writeFileSync(credsFile, JSON.stringify({
      default: 'a_no_key',
      profiles: {
        a_full: { url: 'https://a.example.com', key: keyA },
        a_no_key: { url: 'https://a.example.com' },
        orphan_profile: { url: 'https://orphan.example.com' },
      },
      routes: {
        paths: {
          [path.join(dir, 'repo-orphan')]: 'orphan_profile',
        },
      },
    }), 'utf8');

    // selectedProfile pointing to orphan.example.com (no key) MUST NOT borrow NB_HUB_KEY bound to b.example.com
    const r1 = resolveConnection({
      profile: 'orphan_profile',
      configPath: credsFile,
      env: { NB_HUB_URL: 'https://b.example.com', NB_HUB_KEY: keyEnvB },
    });
    assert.equal(r1.url, 'https://orphan.example.com');
    assert.equal(r1.key, '');
    assert.equal(r1.configured, false);

    // selectedProfile unknown falling back to settings.baseUrl MUST NOT borrow NB_HUB_KEY bound to a different URL
    const r2 = resolveConnection({
      profile: 'missing_prof',
      settings: { baseUrl: 'https://other.example.com' },
      configPath: credsFile,
      env: { NB_HUB_URL: 'https://b.example.com', NB_HUB_KEY: keyEnvB },
    });
    assert.equal(r2.url, 'https://other.example.com');
    assert.equal(r2.key, '');
    assert.equal(r2.configured, false);

    // selectedProfile a_no_key (a.example.com) CAN match saved key for a.example.com via URL-bound findKeyForUrl
    const r3 = resolveConnection({
      profile: 'a_no_key',
      configPath: credsFile,
      env: { NB_HUB_URL: 'https://b.example.com', NB_HUB_KEY: keyEnvB },
    });
    assert.equal(r3.url, 'https://a.example.com');
    assert.equal(r3.key, keyA);
    assert.equal(r3.configured, true);

    // Path route to orphan_profile (no key) MUST NOT borrow another server's saved profile key
    const r4 = resolveConnection({
      cwd: path.join(dir, 'repo-orphan', 'sub'),
      configPath: credsFile,
      env: {},
    });
    assert.equal(r4.url, 'https://orphan.example.com');
    assert.equal(r4.key, '');
    assert.equal(r4.configured, false);

    // Explicit bound baseUrl locks request strictly to that URL even if profile points elsewhere
    const r5 = resolveConnection({
      profile: 'a_full',
      baseUrl: 'https://b.example.com',
      configPath: credsFile,
      env: { NB_HUB_URL: 'https://b.example.com', NB_HUB_KEY: keyEnvB },
    });
    assert.equal(r5.url, 'https://b.example.com');
    assert.equal(r5.key, keyEnvB);
    assert.equal(r5.source, 'bound:baseUrl');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F5: buildSubtextLaunch handles standalone Node, Electron, Kiki SEA, node fallback, and missing script with shell:false', async () => {
  const script = '/home/dev/.agents/subtext/bin/subtext.mjs';
  const cliArgs = ['approve', 'feat/x', '--json'];

  // 1. Standalone Node
  const nodeLaunch = buildSubtextLaunch(script, cliArgs, {
    execPath: '/usr/local/bin/node',
    versions: { node: '24.15.0' },
    env: { PATH: '/usr/bin' },
    scriptExists: true,
  });
  assert.equal(nodeLaunch.mode, 'node');
  assert.equal(nodeLaunch.bin, '/usr/local/bin/node');
  assert.deepEqual(nodeLaunch.args, [script, ...cliArgs]);

  // 2. Electron host -> ELECTRON_RUN_AS_NODE=1
  const electronLaunch = buildSubtextLaunch(script, cliArgs, {
    execPath: 'C:\\Program Files\\Kiki\\kiki-desktop.exe',
    versions: { node: '24.15.0', electron: '44.0.0' },
    env: { PATH: 'C:\\Windows' },
    scriptExists: true,
  });
  assert.equal(electronLaunch.mode, 'electron');
  assert.equal(electronLaunch.bin, 'C:\\Program Files\\Kiki\\kiki-desktop.exe');
  assert.deepEqual(electronLaunch.args, [script, ...cliArgs]);
  assert.equal(electronLaunch.env.ELECTRON_RUN_AS_NODE, '1');

  // 3. Packaged Kiki native SEA -> __plugin_run_node + KIKI_NODE_SHIM=1 + KIKI_PLUGIN_ROOT stripped
  const seaLaunch = buildSubtextLaunch(script, cliArgs, {
    execPath: 'C:\\Runtime\\kiki-server.exe',
    versions: { node: '24.15.0' },
    env: { KIKI_PLUGIN_ROOT: 'C:\\kiki\\plugins\\kiki-subtext', KIKI_PLUGIN_HOST_RUNNER: 'C:\\Runtime\\hostRunner.mjs' },
    scriptExists: true,
  });
  assert.equal(seaLaunch.mode, 'kiki_sea');
  assert.equal(seaLaunch.bin, 'C:\\Runtime\\kiki-server.exe');
  assert.deepEqual(seaLaunch.args, ['__plugin_run_node', script, ...cliArgs]);
  assert.equal(seaLaunch.env.KIKI_NODE_SHIM, '1');
  assert.equal(seaLaunch.env.KIKI_PLUGIN_ROOT, undefined);

  // 4. Non-Kiki native executable -> fallback to `node` on PATH
  const fallbackNode = buildSubtextLaunch(script, cliArgs, {
    execPath: '/opt/custom-embedder/host-bin',
    versions: { node: '24.15.0' },
    env: {},
    scriptExists: true,
  });
  assert.equal(fallbackNode.mode, 'node_fallback');
  assert.equal(fallbackNode.bin, 'node');
  assert.deepEqual(fallbackNode.args, [script, ...cliArgs]);

  // 5. Missing subtext.mjs -> fallback to `subtext` on PATH
  const fallbackSubtext = buildSubtextLaunch(script, cliArgs, {
    execPath: '/usr/local/bin/node',
    versions: { node: '24.15.0' },
    env: {},
    scriptExists: false,
  });
  assert.equal(fallbackSubtext.mode, 'path_subtext');
  assert.equal(fallbackSubtext.bin, 'subtext');
  assert.deepEqual(fallbackSubtext.args, cliArgs);

  // 6. End-to-end through runGate with SEA execPath passes shell:false & __plugin_run_node
  const calls = [];
  const res = await runGate(
    { action: 'approve', branch: 'feat/sea' },
    {},
    {
      subtextHome: '/tmp/subtext-home',
      scriptExists: true,
      execPath: 'C:\\Runtime\\kiki-server.exe',
      versions: { node: '24.15.0' },
      env: { KIKI_PLUGIN_ROOT: 'C:\\kiki\\plugins\\kiki-subtext' },
      execFileImpl: async (bin, args, opts) => {
        calls.push({ bin, args, opts });
        return { stdout: JSON.stringify({ branch: 'feat/sea', last_verdict: 'APPROVED' }) };
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, 'C:\\Runtime\\kiki-server.exe');
  assert.equal(calls[0].args[0], '__plugin_run_node');
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.env.KIKI_NODE_SHIM, '1');
  assert.equal(calls[0].opts.env.KIKI_PLUGIN_ROOT, undefined);
});

test('F6b: client wraps response.text() stream errors as scrubbed SubtextHttpError', async () => {
  const secretKey = 'nbk_stream_err_secret_987654';
  const client = createSubtextClient(
    { url: 'https://hub.example.com', key: secretKey, profileName: 'default' },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        async text() {
          throw new Error(`Socket reset while reading stream for ${secretKey}`);
        },
      }),
    },
  );

  await assert.rejects(
    () => client.get('/v1/decision-inbox'),
    (err) => {
      assert.equal(err instanceof SubtextHttpError, true);
      assert.equal(err.code, 'response_read_error');
      assert.equal(err.status, 200);
      assert.equal(err.message.includes(secretKey), false);
      return true;
    },
  );
});

test('panel.html runtime honors F4 snapshot binding & select revert, F6 retry_with_item_id, F7 local_gates tab, and Option A sign-in UX', async () => {
  const panelHtml = readFileSync(path.join(PLUGIN_ROOT, 'panel.html'), 'utf8');
  const scriptMatch = panelHtml.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch);

  // Minimal DOM harness to execute the real panel.html script end-to-end
  const elementsById = new Map();
  class FakeClassList {
    constructor(el) { this.el = el; }
    toggle(cls, force) {
      const set = new Set((this.el.className || '').split(/\s+/).filter(Boolean));
      const add = force === undefined ? !set.has(cls) : Boolean(force);
      if (add) set.add(cls); else set.delete(cls);
      this.el.className = [...set].join(' ');
    }
    contains(cls) {
      return (this.el.className || '').split(/\s+/).includes(cls);
    }
  }
  class FakeElement {
    constructor(tag, id = '') {
      this.tagName = String(tag).toUpperCase();
      this.id = id;
      this.className = '';
      this.classList = new FakeClassList(this);
      this.dataset = {};
      this.style = { setProperty() {} };
      this.attributes = new Map();
      this.children = [];
      this.listeners = new Map();
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.checked = false;
      this.selected = false;
      this.textContent = '';
      if (id) elementsById.set(id, this);
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'value') this.value = String(v);
      if (k === 'id') { this.id = String(v); elementsById.set(this.id, this); }
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(type, list.filter((f) => f !== fn));
    }
    dispatch(type, ev = {}) {
      const event = { target: this, ...ev };
      if (type === 'click' && typeof this.onclick === 'function') this.onclick(event);
      for (const fn of this.listeners.get(type) || []) fn(event);
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') {
          this.children.push(n);
          if (this.tagName === 'SELECT' && n.selected) this.value = n.value;
        } else if (typeof n === 'string') {
          this.textContent += n;
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    remove() {}
    focus() { this.focused = true; }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children || []) {
          if (
            (selector.startsWith('.') && child.classList?.contains(selector.slice(1)))
            || (selector === 'input' && child.tagName === 'INPUT')
            || (selector === '[data-i18n]' && child.getAttribute?.('data-i18n'))
          ) {
            out.push(child);
          }
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }

  // Register static element IDs declared in panel.html
  const staticIds = [
    'brand-title', 'pending-pill', 'profile-select', 'scope-mine', 'scope-all',
    'auth-pill', 'auth-user-label', 'btn-sign-out', 'btn-sign-in', 'btn-refresh',
    'btn-compose', 'btn-console', 'filter-strip', 'count-all', 'count-plans',
    'count-pr', 'count-alerts', 'count-gates', 'conn-meta', 'notice', 'notice-body',
    'notice-actions', 'signin-drawer', 'signin-heading', 'signin-host', 'btn-signin-close',
    'signin-mode-password', 'signin-mode-token', 'signin-password-fields', 'signin-token-fields',
    'lbl-si-email', 'si-email', 'lbl-si-password', 'si-password', 'lbl-si-totp', 'si-totp',
    'lbl-si-token', 'si-token', 'btn-signin-console', 'btn-signin-cancel', 'btn-signin-submit',
    'composer', 'compose-heading', 'btn-compose-close', 'compose-retry-bar', 'compose-retry-text',
    'btn-compose-reset-retry', 'lbl-q-title', 'q-title', 'lbl-q-priority', 'q-priority',
    'lbl-q-repo', 'q-repo', 'lbl-q-summary', 'q-summary', 'lbl-q-options', 'q-options',
    'lbl-q-rec', 'q-rec', 'btn-add-option', 'btn-compose-cancel', 'btn-compose-submit',
    'setup-card', 'setup-title', 'setup-desc', 'setup-cmd', 'btn-copy-setup', 'setup-path',
    'loading', 'feed', 'empty-card', 'empty-title', 'empty-desc',
  ];
  for (const id of staticIds) {
    const tag = id === 'profile-select' || id === 'q-priority' ? 'select' : 'div';
    new FakeElement(tag, id);
  }
  const filterStrip = elementsById.get('filter-strip');
  for (const f of ['all', 'plan_approval', 'pr_review', 'alerts_due', 'local_gates']) {
    const tab = new FakeElement('button');
    tab.className = 'filter-tab';
    tab.dataset.filter = f;
    filterStrip.append(tab);
  }

  const rpcCalls = [];
  let queueAttempts = 0;
  let signedInState = false;

  const baseSnapshot = () => ({
    ok: true,
    configured: true,
    profile: 'work',
    base_url: 'https://work.example.com',
    console_url: 'https://work.example.com/console/',
    profiles: [
      { name: 'work', base_url: 'https://work.example.com', has_key: true, is_default: true },
      { name: 'broken', base_url: 'https://broken.example.com', has_key: true, is_default: false },
    ],
    scope: 'mine',
    counts: { total: 3, plan_approval: 1, pr_review: 0, ab_choice: 0, alert: 0, item_due: 0, local_gates: 2, triage_queue: 0 },
    // F7 scenario: entries clipped to 1 remote item, while local_gates has 2 gates
    entries: [{
      type: 'plan_approval',
      id: 'pln_dom_1',
      item_id: 'T-99',
      urgency: 1,
      at: '2026-12-02T00:00:00.000Z',
      plan: { plan_id: 'pln_dom_1', version: 1, problem_summary: 'Approve migration' },
      item: { item_id: 'T-99', title: 'DOM Plan', priority: 2 },
    }],
    local_gates: [
      { key: 'g1', repo_name: 'alpha', branch: 'feat/1', round: 1, last_verdict: 'HELD_FOR_LEAD', needs_approval: true, open_findings: [], updated_at: '2026-12-02T00:00:00.000Z' },
      { key: 'g2', repo_name: 'beta', branch: 'feat/2', round: 1, last_verdict: 'PENDING', needs_approval: true, open_findings: [], updated_at: '2026-12-02T00:00:00.000Z' },
    ],
    human_session: signedInState
      ? { signed_in: true, base_url: 'https://work.example.com', user: { user_id: 'usr_1', name: 'Alice', email: 'alice@example.com', role: 'admin' } }
      : { signed_in: false, base_url: 'https://work.example.com', user: null },
  });

  const testBridge = async (method, payload) => {
    rpcCalls.push({ method, payload });
    if (method !== 'plugin.call') return { ok: true };
    const { action, args } = payload;
    if (action === 'bootstrap') return baseSnapshot();
    if (action === 'inbox') {
      if (args.profile === 'broken') {
        return { ok: false, error: { status: 0, code: 'network_error', message: 'Cannot reach broken server' } };
      }
      return baseSnapshot();
    }
    if (action === 'sign_in') {
      signedInState = true;
      return {
        ok: true,
        base_url: args.baseUrl,
        human_session: {
          signed_in: true,
          base_url: args.baseUrl,
          user: { user_id: 'usr_1', name: 'Alice', email: 'alice@example.com', role: 'admin' },
        },
      };
    }
    if (action === 'decide') {
      return {
        ok: true,
        action: args.action,
        result: { plan: { plan_id: args.plan_id, status: 'approved' } },
      };
    }
    if (action === 'queue') {
      queueAttempts += 1;
      if (queueAttempts === 1) {
        return {
          ok: false,
          error: {
            status: 500,
            code: 'plan_write_failed',
            message: 'DB lock',
            details: { created_item_id: 'T-201', retry_with_item_id: 'T-201' },
          },
        };
      }
      return { ok: true, item_id: args.item_id || 'T-DUP', plan_id: 'pln_201', console_url: 'https://work.example.com/console/items?item=T-201' };
    }
    return { ok: true };
  };

  const fakeDoc = {
    documentElement: new FakeElement('html'),
    getElementById: (id) => elementsById.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => String(text),
    querySelectorAll: () => [],
  };
  const fakeWin = {
    document: fakeDoc,
    location: { search: '' },
    navigator: { language: 'zh-CN' },
    addEventListener() {},
    removeEventListener() {},
    __SUBTEXT_TEST_BRIDGE__: testBridge,
  };

  const sandbox = {
    window: fakeWin,
    document: fakeDoc,
    navigator: fakeWin.navigator,
    location: fakeWin.location,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    Promise,
    Date,
    console,
  };
  vm.runInNewContext(scriptMatch[1], sandbox, { filename: 'kiki-subtext/panel.html' });
  await new Promise((r) => setTimeout(r, 20));

  // 1. F4: Profile switch failure MUST revert <select> back to 'work'
  const select = elementsById.get('profile-select');
  assert.equal(select.value, 'work');
  select.value = 'broken';
  select.dispatch('change', { target: select });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(select.value, 'work', 'Failed profile switch must revert <select> back to active profile');

  // 2. F7: Local Gates tab reads all 2 gates from dedicated local_gates field (not clipped entries)
  const localGatesTab = filterStrip.children.find((c) => c.dataset.filter === 'local_gates');
  localGatesTab.dispatch('click');
  assert.equal(elementsById.get('feed').children.length, 2, 'Local Gates tab must render all gates from dedicated local_gates field');
  filterStrip.children[0].dispatch('click'); // back to 'all'

  // 3. Option A UI: clicking Approve while signed out opens sign-in drawer + does NOT send decide RPC
  const planCard = elementsById.get('feed').children[0];
  const cardActions = planCard.children.find((c) => c.className === 'card-actions');
  const approveBtn = cardActions.children[0];
  const decideCountBefore = rpcCalls.filter((c) => c.payload?.action === 'decide').length;
  approveBtn.dispatch('click');
  assert.equal(elementsById.get('signin-drawer').hidden, false, 'Clicking human-only decision while signed out must open sign-in drawer');
  assert.equal(rpcCalls.filter((c) => c.payload?.action === 'decide').length, decideCountBefore);

  // Sign in via drawer -> updates auth pill, clears password, and unlocks 1-click Approve with snapshot { profile, baseUrl }
  elementsById.get('si-email').value = 'alice@example.com';
  elementsById.get('si-password').value = 'pw-secret-123';
  elementsById.get('btn-signin-submit').dispatch('click');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elementsById.get('signin-drawer').hidden, true);
  assert.equal(elementsById.get('si-password').value, '', 'Sign-in must clear password input');
  assert.equal(elementsById.get('auth-pill').hidden, false);

  const planCardSignedIn = elementsById.get('feed').children[0];
  const approveBtnSignedIn = planCardSignedIn.children.find((c) => c.className === 'card-actions').children[0];
  approveBtnSignedIn.dispatch('click');
  await new Promise((r) => setTimeout(r, 20));
  const decideCall = rpcCalls.find((c) => c.payload?.action === 'decide');
  assert.ok(decideCall, 'Approve after sign-in must invoke decide RPC');
  assert.equal(decideCall.payload.args.profile, 'work', 'F4: decide must bind snapshot profile');
  assert.equal(decideCall.payload.args.baseUrl, 'https://work.example.com', 'F4: decide must bind snapshot baseUrl');

  // 4. F6a: Partial compose failure retains retry_with_item_id and retry passes item_id='T-201'
  elementsById.get('q-title').value = 'New decision';
  elementsById.get('q-summary').value = 'Trade-off context';
  elementsById.get('btn-compose-submit').dispatch('click');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elementsById.get('compose-retry-bar').hidden, false, 'F6a: partial failure must show retry banner');
  elementsById.get('btn-compose-submit').dispatch('click');
  await new Promise((r) => setTimeout(r, 20));
  const queueCalls = rpcCalls.filter((c) => c.payload?.action === 'queue');
  assert.equal(queueCalls.length, 2);
  assert.equal(queueCalls[0].payload.args.item_id, undefined);
  assert.equal(queueCalls[1].payload.args.item_id, 'T-201', 'F6a: retry must pass retained retry_with_item_id');
  assert.equal(queueCalls[1].payload.args.baseUrl, 'https://work.example.com', 'F4: compose must bind snapshot baseUrl');
  assert.equal(elementsById.get('compose-retry-bar').hidden, true, 'Successful retry clears retry banner');
});

test('R1 hardening: reject unbound profile keys, block credential redirects, require positive /v1/me, guard concurrent sign-out race, scrub final payloads, and honor workspaceRoot/workspaces.json', async () => {
  const dir = makeTempDir('subtext-r1-hardening-');
  const kikiHome = path.join(dir, 'kiki-home');
  const subtextHome = path.join(dir, 'subtext');
  const repoWs = path.join(dir, 'ws-alpha');
  mkdirSync(path.join(subtextHome, 'state'), { recursive: true });
  mkdirSync(kikiHome, { recursive: true });
  mkdirSync(repoWs, { recursive: true });

  const leakedNbs = 'nbs_local_gate_leak_123456';
  const leakedNbk = 'nbk_stdout_leak_987654321';
  writeFileSync(path.join(subtextHome, 'state', 'branches.json'), JSON.stringify({
    'repo::feat/leak': {
      repo_root: repoWs,
      branch: 'feat/leak',
      round: 1,
      last_verdict: 'HELD_FOR_LEAD',
      last_head_sha: 'abcdef123456',
      approved_reason: `seen ${leakedNbs}`,
      open_findings: [{ id: 'F-1', file: 'a.mjs', line: 1, message: `token ${leakedNbk}` }],
      closed: false,
      updated_at: '2026-12-02T00:00:00.000Z',
    },
  }), 'utf8');

  writeFileSync(path.join(kikiHome, 'workspaces.json'), JSON.stringify({
    workspaces: {
      ws_alpha: { root: repoWs, name: 'Alpha' },
    },
  }), 'utf8');

  let meBody = { user: { name: 'Incomplete' } }; // missing user_id, kind, key.kind
  let releaseSignOut;
  const signOutStarted = new Promise((r) => { releaseSignOut = r; });
  let unblockDelete;
  const deleteGate = new Promise((r) => { unblockDelete = r; });
  let sessionSeq = 0;

  const server = await startMockSubtextServer({
    'GET /v1/decision-inbox': () => ({
      status: 200,
      body: { scope: 'mine', counts: { total: 0, plan_approval: 0, pr_review: 0, ab_choice: 0, alert: 0, item_due: 0, triage_queue: 0 }, entries: [], truncated: false },
    }),
    'GET /v1/redirect-me': () => ({
      status: 302,
      headers: { location: 'https://evil.example.test/steal' },
      body: {},
    }),
    'POST /v1/session': () => {
      sessionSeq += 1;
      const tok = `nbs_race_token_${sessionSeq}_99887766`;
      return {
        status: 200,
        headers: { 'set-cookie': `nbhub_session=${tok}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000` },
        body: { ok: true, user_id: 'usr_1' },
      };
    },
    'GET /v1/me': () => ({ status: 200, body: meBody }),
    'DELETE /v1/session': async () => {
      releaseSignOut();
      await deleteGate;
      return { status: 200, body: { ok: true } };
    },
  });

  try {
    const credsFile = path.join(dir, 'credentials.json');
    const unboundKey = 'nbk_unbound_profile_key_55555';
    const wsKey = 'nbk_ws_alpha_secret_66666';
    writeFileSync(credsFile, JSON.stringify({
      default: 'unbound',
      profiles: {
        unbound: { key: unboundKey }, // NO url!
        alpha: { url: server.baseUrl, key: wsKey },
      },
      routes: {
        paths: {
          [repoWs]: 'alpha',
        },
      },
    }), 'utf8');

    // 1. Unbound profile key (missing prof.url) MUST NOT be sent to settings.baseUrl
    const unboundRes = resolveConnection({
      profile: 'unbound',
      settings: { baseUrl: 'https://other.example.com' },
      configPath: credsFile,
      env: {},
    });
    assert.equal(unboundRes.url, 'https://other.example.com');
    assert.equal(unboundRes.key, '');
    assert.equal(unboundRes.configured, false);

    // 2. Credential-bearing HTTP 302 redirect MUST be refused (never followed)
    const redirectClient = createSubtextClient({ url: server.baseUrl, key: wsKey, profileName: 'alpha' });
    await assert.rejects(
      () => redirectClient.get('/v1/redirect-me'),
      (err) => err instanceof SubtextHttpError && err.code === 'unexpected_redirect' && err.status === 302,
    );

    // 3. Final non-HTTP payloads (local_gates findings, runGate stdout) scrub nbk_*/nbs_*
    const gateStatus = await handlePanelRequest('gate', { action: 'status' }, { kikiHome, settings: {} }, { subtextHome, env: {} });
    assert.equal(JSON.stringify(gateStatus).includes(leakedNbs), false);
    assert.equal(JSON.stringify(gateStatus).includes(leakedNbk), false);

    const gateApprove = await runGate(
      { action: 'approve', branch: 'feat/leak' },
      {},
      {
        subtextHome,
        env: {},
        execFileImpl: async () => ({ stdout: JSON.stringify({ note: `leaked ${leakedNbs} and ${leakedNbk}` }) }),
      },
    );
    assert.equal(JSON.stringify(gateApprove).includes(leakedNbs), false);
    assert.equal(JSON.stringify(gateApprove).includes(leakedNbk), false);

    // 4. Positive /v1/me verification rejects incomplete /v1/me lacking user_id/kind/key.kind
    const badSignIn = await handlePanelRequest(
      'sign_in',
      { baseUrl: server.baseUrl, email: 'a@example.com', password: 'password-1234' },
      { kikiHome, settings: {} },
      { configPath: credsFile, env: {} },
    );
    assert.equal(badSignIn.ok, false);
    assert.equal(badSignIn.error.code, 'human_account_required');

    // 5. Compare-and-delete: concurrent slow sign_out of session #1 MUST NOT erase newer session #2
    meBody = {
      user: { user_id: 'usr_1', name: 'Alice', email: 'a@example.com', role: 'admin', kind: 'human' },
      key: { key_id: 'ses_1', kind: 'login', scopes: ['read', 'write'] },
    };
    const s1 = await handlePanelRequest(
      'sign_in',
      { baseUrl: server.baseUrl, email: 'a@example.com', password: 'password-1234' },
      { kikiHome, settings: {} },
      { configPath: credsFile, env: {} },
    );
    assert.equal(s1.ok, true);

    const signOutPromise = handlePanelRequest('sign_out', { baseUrl: server.baseUrl }, { kikiHome, settings: {} }, { configPath: credsFile, env: {} });
    await signOutStarted;

    const s2 = await handlePanelRequest(
      'sign_in',
      { baseUrl: server.baseUrl, email: 'a@example.com', password: 'password-1234' },
      { kikiHome, settings: {} },
      { configPath: credsFile, env: {} },
    );
    assert.equal(s2.ok, true);
    unblockDelete();
    const signOutRes = await signOutPromise;
    assert.equal(signOutRes.ok, true);
    assert.equal(signOutRes.human_session.signed_in, true, 'Slow sign_out of older token must NOT erase newer concurrent session');

    // 6. Real host context.workspaceRoot AND panel (kikiHome + workspaceId -> workspaces.json) route to `alpha`
    const toolInbox = await fetchInbox(
      { scope: 'mine' },
      { workspaceRoot: path.join(repoWs, 'sub'), settings: {} },
      { configPath: credsFile, subtextHome, env: {} },
    );
    assert.equal(toolInbox.profile, 'alpha');
    assert.equal(toolInbox.base_url, server.baseUrl);

    const panelBoot = await handlePanelRequest(
      'bootstrap',
      { scope: 'mine' },
      { kikiHome, workspaceId: 'ws_alpha', settings: {} },
      { configPath: credsFile, subtextHome, env: {} },
    );
    assert.equal(panelBoot.profile, 'alpha');
    assert.equal(panelBoot.base_url, server.baseUrl);

    assert.deepEqual(server.unexpected, []);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
