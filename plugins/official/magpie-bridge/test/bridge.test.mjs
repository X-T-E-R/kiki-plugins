import assert from 'node:assert/strict';
import { once } from 'node:events';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { encodeLlmBinding, nativePluginLlmProviderDescriptionSchema } from '@kiki/plugin-sdk/llm-provider';
import { handlePanelRequest as panel, register } from '../dist/index.mjs';
import { localGateway } from '../src/local.mjs';
import { resolveCatalog } from '../src/catalog.mjs';

const signal = AbortSignal.timeout(30_000);
const id = 'magpie-bridge';
const root = { name: 'magpie', pid: 98, version: '0.1.3847', serves: 'tray' };
const chat = { id: 'one/chat', native_endpoints: ['/v1/chat/completions'], context_length: 123456, max_input_tokens: 100000,
  max_output_tokens: 6543, tool_call: true, modalities: { input: ['text', 'image'] }, reasoning: true, reasoning_levels: ['low', 'high'] };
const routes = [chat, { id: 'two/demo', native_endpoints: ['/v1/chat/completions', '/v1/responses'], context_window: 65536 },
  { id: 'third/native', native_endpoints: ['/v1/responses', '/v1/messages'], context_window: 32768 },
  { id: 'wgem/gx', owned_by: 'google' }, { id: 'group/same', owned_by: 'one', context_length: 123456 },
  { id: 'auto/unresolved' }, { id: 'not-a-chat', kind: 'embedding' }, { id: 'malformed', reasoning: 5 }];
const time = '2026-12-31T15:23:25.2143865+08:00';
const cards = [12.5, 0, null].map((amount, i) => ({ provider: `p${i}`, name: `card-${i}`, kind: 'balance', windows: [], readAt: time,
  balance: `Funds ${amount === null ? '—' : '$' + amount.toFixed(2)} · 5h 20% · 7d 75% · Other —`, last: !i, lastServedAt: time }));
let adapter, quota, invalidate;
register({
  registerLlmProvider(def, api) { assert.equal(def.schemaVersion, 2); assert.equal(def.id, id); adapter = api; return { invalidate: () => invalidate() }; },
  registerProviderQuotaSource(def, api) { assert.equal(def.providerId, id); quota = api; },
});
async function temp(t) {
  await mkdir('.tmp', { recursive: true });
  const dir = await mkdtemp(resolve('.tmp/bridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function listener(t) {
  const calls = [];
  let body = root;
  const server = createServer((req, res) => {
    calls.push([req.url, req.headers.authorization]);
    if (req.url !== '/') return res.writeHead(404).end();
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => server.close());
  return { addr: `127.0.0.1:${server.address().port}`, calls, body(value) { body = value; } };
}

test('local identity: address priority, stale leases, false running, impostor 200 and mismatched PID', async t => {
  const live = await listener(t);
  const { addr } = live;
  const dir = await temp(t);
  const saved = join(dir, 'magpie', 'gateway.json');
  await mkdir(join(dir, 'magpie'));
  const lease = { addr, pid: root.pid, version: root.version, serves: 'tray' };
  await writeFile(saved, JSON.stringify(lease));
  let report = { ...lease, running: false, url: `http://${addr}` };
  const cli = [];
  const env = { XDG_CONFIG_HOME: dir };
  const exec = async (_, args) => { cli.push(args); return { stdout: JSON.stringify(report) }; };
  const gateway = localGateway({ env, exec });
  assert.equal((await gateway.discover(signal)).running, false);
  assert.deepEqual(live.calls, []);
  report.running = true;
  assert.equal((await gateway.discover(signal)).pid, 98);
  assert.deepEqual(cli, [['status', '--json'], ['status', '--json'], ['healthcheck', '--addr', addr]]);
  live.body({ status: 'ok', service: 'ordinary' });
  await assert.rejects(gateway.discover(signal), /身份/);
  const absent = async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }); };
  const fallback = localGateway({ env, exec: absent });
  assert.equal((await fallback.discover(signal)).running, false);
  live.body({ ...root, pid: 99 });
  await assert.rejects(fallback.discover(signal), /过期/);
  live.body(root);
  assert.equal((await fallback.discover(signal)).running, true);
  await writeFile(saved, 'not a lease');
  env.MAGPIE_ADDR = addr;
  assert.equal((await fallback.discover(signal)).running, true);
  env.MAGPIE_ADDR = 'outside.example.test:80';
  await assert.rejects(gateway.discover(signal));
  assert.ok(live.calls.length >= 5 && live.calls.every(([path, auth]) => path === '/' && !auth));
});

test('same instance CLI hints: whole group intersection, no owner inference, alias preserved', async () => {
  const baseUrl = 'http://127.0.0.1:40000';
  const exec = async (_, args) => ({ stdout: {
    'status --json': JSON.stringify({ ...root, running: true, addr: '127.0.0.1:40000', url: baseUrl }),
    'model apis': 'wgem/gx  gemini\n  wgem/gy  gemini',
    groups: 'Same  group/same  order · stays off  wgem/gx → wgem/gy\n  Mix   group/mix   order · stays off  wgem/gx → one/chat',
  }[args.join(' ')] });
  const local = localGateway({ exec });
  const hints = await local.hints(baseUrl, root, signal);
  assert.equal((await local.hints(baseUrl, { ...root, pid: 5 }, signal)).apis.size, 0);
  const rows = [chat, { ...chat, id: 'wgem/gx', native_endpoints: undefined },
    { id: 'wgem/gy', context_window: 1024, tool_call: true }, ...['group/same', 'group/mix', 'auto/x'].map(id => ({ ...chat, id }))];
  const { models, items } = resolveCatalog(id, 'test', rows, ['openai', 'google-genai'], new Map(), hints);
  const group = models.find(m => m.wireModel === 'group/same');
  assert.equal(group.protocol, 'google-genai'); assert.equal(group.maxContextSize, 1024);
  assert.deepEqual(group.capabilities, ['tool_use']); assert.equal(group.maxOutputSize, undefined);
  assert.deepEqual(items.filter(item => item.reason).map(item => item.id), ['group/mix', 'auto/x']);
});

const auth = (name, baseUrl = 'https://a.example.test/proxy/v1/v1/') => ({
  auth: 'key', baseUrl, key: `fixture-${name}`, revision: `rev-${name}`,
});
function apiFixture(t) {
  const calls = [];
  const unexpected = [];
  t.after(() => assert.deepEqual(unexpected, []));
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const { hostname, pathname, search } = new URL(url);
    const path = pathname.replace(/^\/proxy\/v1/, '') + search;
    const name = opts.headers.authorization?.replace('Bearer fixture-', '') ?? 'none';
    calls.push([hostname, path, name]);
    const json = (body, status = 200) => Response.json(body, { status });
    const deny = code => json({ error: { code, message: `credential ${opts.headers.authorization}` } }, 403);
    if (opts.redirect !== 'error' || !['a.example.test', 'b.example.test', '127.0.0.1'].includes(hostname)) unexpected.push(url);
    if (path === '/') return json(root);
    if (path === '/v1/magpie/limit') return json({ key: ['none', 'wrong', 'revoked', 'magpie-kiki'].includes(name) ? '' : 'live',
      limited: false, ...(['models_off', 'limited'].includes(name) ? { quotas: name === 'limited', models: ['one/*'], heldTo: ['models'] } : {}) });
    if (path === '/v1/models') return name === 'read' ? deny('gateway_key_read_only') : json({ object: 'list', data:
      ['models_off', 'limited'].includes(name) ? [chat] : name === 'none' ? routes.slice(0, 3) : routes });
    if (path === '/v1/magpie/quotas') return name === 'models_off' ? deny('gateway_key_held') : json({ object: 'list', data: name === 'limited' ? [] : cards });
    unexpected.push(url); return json({}, 404);
  });
  return calls;
}

test('nine credential classes: /limit, inference and quota are independent axes', async t => {
  const calls = apiFixture(t);
  const dataDir = await temp(t);
  for (const name of ['none', 'wrong', 'full', 'other', 'read', 'noquota', 'models_off', 'limited', 'revoked']) {
    const input = name === 'none' ? { baseUrl: 'http://127.0.0.1:40000', auth: 'anonymous', revision: 'anon' } : auth(name);
    const ctx = { settings: { connection: encodeLlmBinding(input) }, dataDir, signal };
    const before = calls.length;
    const report = nativePluginLlmProviderDescriptionSchema.parse(await adapter.describe(ctx));
    assert.equal(calls[before + 1][1], '/v1/magpie/limit');
    assert.equal(calls[before + 1][2], name);
    assert.equal(report.target.sessionHeader, 'X-Magpie-Session');
    if (['wrong', 'revoked'].includes(name)) {
      assert.equal(report.readiness, 'auth_required'); assert.match(report.statusText, /无效或已撤销/);
      assert.equal(calls.length - before, 2); continue;
    }
    assert.equal(report.readiness, 'ready');
    if (name === 'read') { assert.deepEqual(report.models, []); assert.match(report.statusText, /只读密钥仅可查看额度/); }
    else if (['models_off', 'limited'].includes(name)) assert.deepEqual(report.models.map(m => m.wireModel), ['one/chat']);
    else assert.deepEqual(report.models.map(m => m.protocol), ['openai', 'openai_responses', 'anthropic']);
    const count = calls.length;
    const targets = await quota.listTargets(ctx);
    assert.equal(calls.length, count); assert.equal(targets.length, 1); assert.equal(targets[0].revision, input.revision);
    assert.ok(!JSON.stringify(targets).includes('fixture-'));
    const result = await quota.read(targets[0].id, ctx);
    assert.deepEqual(calls.slice(count).map(c => c[1]), [name === 'none' ? '/' : '/v1/magpie/limit', '/v1/magpie/quotas']);
    assert.equal(report.statusText.includes('网关未开放额度'), name === 'models_off');
    if (name === 'models_off') assert.deepEqual(result, { ok: false, reason: 'unsupported' });
    else if (name === 'limited') assert.deepEqual(result.meters, []);
    else {
      assert.deepEqual(result.meters.map(m => m.remaining), [12.5, 0, null]);
      assert.equal(result.meters[0].data_as_of, time); assert.match(result.meters[0].message, /最近使用/);
      assert.equal(result.meters[2].status, 'unknown'); assert.ok(result.meters.every(m => !m.window));
    }
  }
});

test('structured QuotaSpan percentages, count units and unknown windows stay separate', async t => {
  const windows = [{ name: '5h', used: 0.5, remaining: 99.5, resetsAt: time, duration_seconds: 18000 },
    { name: '7d', amount: 200, limit: 500, used: 40, remaining: 60, unit: 'credits' },
    { name: 'info', text: true, used: 0, remaining: 100 }, { name: 'open', unlimited: true, remaining: 100 },
    { name: 'points', balance: 0, unit: 'credits', runsOutAt: time }];
  const data = ['one', 'two'].map(user => ({ user, provider: 'p', name: 'Plan', kind: 'plan', windows }));
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/magpie/limit')) return Response.json({ key: 'card-holder', limited: false });
    if (url.endsWith('/magpie/quotas')) return Response.json({ object: 'list', data });
    throw new Error('Unexpected request');
  });
  const { meters } = await quota.read('gateway', { settings: { connection: encodeLlmBinding(auth('full')) }, signal });
  assert.equal(new Set(meters.map(m => m.id)).size, 10);
  assert.deepEqual(meters.slice(0, 5).map(m => m.remaining), [99.5, 300, null, null, 0]);
  assert.equal(meters[0].window.reset_at, time); assert.equal(meters[4].window.reset_at, undefined);
});

test('panel candidate validation, atomic failure, remote source and override isolation, disconnect', async t => {
  const calls = apiFixture(t);
  const cli = t.mock.method(childProcess, 'execFile', (_exe, args, _options, callback) => {
    callback(null, JSON.stringify({ running: false, addr: '127.0.0.1:40000', url: 'http://127.0.0.1:40000' }), '');
  });
  syncBuiltinESMExports();
  t.after(() => { cli.mock.restore(); syncBuiltinESMExports(); });
  const ctx = { settings: {}, dataDir: await temp(t), signal, credentials: { async set(field, value) {
    assert.equal(field, 'connection');
    const settings = value === null ? {} : { connection: value };
    if (value) {
      const result = nativePluginLlmProviderDescriptionSchema.parse(await adapter.describe({ ...ctx, settings }));
      assert.equal(result.readiness, 'ready');
    }
    ctx.settings = settings;
  } } };
  let published;
  invalidate = () => { published = adapter.describe(ctx); };
  assert.equal((await panel('status', {}, ctx)).connection.configured, false);
  assert.deepEqual(await quota.listTargets(ctx), []); assert.equal(calls.length, 0);
  const a = { mode: 'remote', ...auth('full', 'HTTPS://a.example.test/proxy/v1/v1/') };
  assert.equal((await panel('test', a, ctx)).ok, true); assert.equal(ctx.settings.connection, undefined);
  const first = await panel('connect', a, ctx);
  assert.equal(first.connection.baseUrl, 'https://a.example.test/proxy/v1'); assert.equal(first.details.items.length, 6);
  assert.deepEqual(first.details.invalid, ['malformed']); assert.ok(!JSON.stringify(first).includes(a.key));
  const { source } = first.details;
  const edit = { source, id: 'wgem/gx', protocol: 'google-genai', context: 32768 };
  const before = calls.length;
  const corrected = await panel('override', edit, ctx);
  assert.equal(corrected.ok, true);
  const gemini = (await published).models.find(m => m.wireModel === edit.id);
  assert.deepEqual(calls.slice(before).map(c => c[1]), ['/', '/v1/magpie/limit', '/v1/models']);
  assert.equal(gemini.protocol, 'google-genai'); assert.equal(gemini.id, `${id}/${source}/wgem/gx`);
  assert.equal(gemini.maxContextSize, 32768);
  const old = ctx.settings.connection;
  const b = { mode: 'remote', baseUrl: 'https://b.example.test/proxy/v1/v1/', key: 'fixture-wrong' };
  const failed = await panel('connect', b, ctx);
  assert.equal(failed.ok, false); assert.match(failed.message, /无效或已撤销/);
  assert.equal(ctx.settings.connection, old);
  assert.deepEqual(calls.filter(([host]) => host === 'b.example.test').map(([, ,name]) => name), ['wrong', 'wrong']);
  const second = await panel('connect', { ...b, key: 'fixture-other' }, ctx);
  assert.notEqual(second.details.source, source);
  assert.equal(second.details.items.find(m => m.id === edit.id).protocol, undefined);
  assert.equal((await panel('override', edit, ctx)).ok, false);
  assert.equal((await panel('disconnect', {}, ctx)).connection.configured, false);
  const n = calls.length;
  assert.equal((await panel('connect', { ...a, baseUrl: 'http://a.example.test' }, ctx)).ok, false);
  assert.equal((await panel('test', { ...a, baseUrl: 'http://127.0.0.1' }, ctx)).ok, false);
  assert.equal(calls.length, n);
  assert.equal(cli.mock.callCount(), 0);
  assert.equal((await panel('discover', {}, ctx)).running, false);
  assert.deepEqual(cli.mock.calls[0].arguments[1], ['status', '--json']);
});

async function quotaListener(t, { models, balances = cards } = {}) {
  const calls = [];
  let active = true, revoked = false;
  const server = createServer((req, res) => {
    calls.push([req.url, req.headers.authorization]);
    const json = value => res.end(JSON.stringify(value));
    if (!active) return json({ name: 'ordinary', version: root.version, pid: root.pid });
    if (req.url === '/') return json(root);
    if (req.url === '/v1/magpie/limit') return json({ key: revoked ? '' : 'test', limited: false });
    if (req.url === '/v1/magpie/quotas') return json({ object: 'list', data: balances });
    if (models && req.url === '/v1/models') return models(json);
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const context = binding => ({ signal, settings: { connection: encodeLlmBinding({ baseUrl, revision: 'one', ...binding }) } });
  return { calls, context, revoke() { revoked = true; }, replace() { active = false; } };
}

test('engine 0.4.5: one gateway returns all meters up to 2,000 and explicitly rejects overflow', async t => {
  const balances = [];
  const service = await quotaListener(t, { balances });
  const ctx = service.context({ auth: 'anonymous' });
  const targets = await quota.listTargets(ctx);
  assert.deepEqual(targets.map(target => target.id), ['gateway']);
  for (const count of [200, 201, 2000, 2001]) {
    while (balances.length < count) {
      const i = balances.length;
      balances.push({ provider: 'test', name: `card-${i}`, kind: 'balance', balance: `$${i}`, windows: [] });
    }
    const result = await quota.read(targets[0].id, ctx);
    assert.deepEqual(service.calls.splice(0), [['/', undefined], ['/v1/magpie/quotas', undefined]]);
    if (count === 2001) {
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'request_failed');
      assert.match(result.message, /超出/);
      assert.equal(result.partialMeters, undefined);
    } else {
      assert.equal(result.ok, true);
      assert.equal(new Set(result.meters.map(m => m.id)).size, count);
      assert.deepEqual(result.meters.map(m => m.remaining), Array.from({ length: count }, (_, i) => i));
    }
  }
});

test('MG2-01: a replacement listener only sees the anonymous Magpie identity request', async t => {
  const service = await quotaListener(t);
  const ctx = service.context({ auth: 'key', key: 'fixture-active' });
  const [{ id }] = await quota.listTargets(ctx);
  assert.deepEqual(service.calls, []);
  assert.equal((await quota.read(id, ctx)).meters[0].remaining, 12.5);
  assert.deepEqual(service.calls.splice(0), [['/', undefined], ['/v1/magpie/limit', 'Bearer fixture-active'], ['/v1/magpie/quotas', 'Bearer fixture-active']]);
  service.replace();
  assert.equal((await quota.read(id, ctx)).ok, false);
  assert.deepEqual(service.calls, [['/', undefined]]);
});

test('MG2-02: a revoked named key cannot inherit anonymous balances; intentional anonymous access still works', async t => {
  const service = await quotaListener(t);
  const ctx = service.context({ auth: 'key', key: 'fixture-active' });
  assert.equal((await quota.read('gateway', ctx)).ok, true);
  service.revoke();
  service.calls.length = 0;
  assert.deepEqual(await quota.read('gateway', ctx), { ok: false, reason: 'auth_required' });
  assert.deepEqual(service.calls.splice(0), [['/', undefined], ['/v1/magpie/limit', 'Bearer fixture-active']]);
  for (const binding of [{ auth: 'anonymous' }, { auth: 'attribution', key: 'magpie-kiki' }]) {
    const result = await quota.read('gateway', service.context(binding));
    assert.deepEqual(result.meters.map(m => m.remaining), [12.5, 0, null]);
    assert.deepEqual(service.calls.splice(0), [['/', undefined], ['/v1/magpie/quotas', binding.key && `Bearer ${binding.key}`]]);
  }
});

test('MG2-03: a test candidate reflected in gateway metadata never reaches the panel response', async t => {
  const marker = crypto.randomUUID();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (options.headers.authorization !== `Bearer ${marker}`) throw new Error('wrong credentials');
    if (path === '/') return Response.json({ ...root, version: marker, serves: marker });
    if (path === '/v1/magpie/limit') return Response.json({ key: marker, limited: true, heldTo: [marker], models: [marker], quotas: true });
    if (path === '/v1/models') return Response.json({ object: 'list', data: [{ ...chat, display_name: marker }, { id: marker }] });
    throw new Error('Unexpected request');
  });
  const result = await panel('test', { mode: 'remote', baseUrl: 'https://probe.example.test', key: marker }, { signal, settings: {}, dataDir: await temp(t) });
  assert.equal(result.ok, true); assert.equal(result.test.readyModels, 1); assert.equal(result.test.pendingModels, 1);
  assert.deepEqual(calls, ['/', '/v1/magpie/limit', '/v1/models']);
  assert.equal(JSON.stringify(result).includes(marker), false);
  assert.equal(result.test.items, undefined);
});

test('MG2-04: invalidating a directory shares one host describe; only an explicit quota read fetches cards', async t => {
  const calls = apiFixture(t);
  const ctx = { settings: { connection: encodeLlmBinding(auth('full')) }, dataDir: await temp(t), signal };
  let notifications = 0;
  invalidate = () => { notifications++; };
  const refreshed = await panel('refresh', {}, ctx);
  assert.equal(refreshed.ok, true);
  assert.equal(notifications, 1);
  assert.equal(refreshed.details.items.length, 6);
  const directory = ['/', '/v1/magpie/limit', '/v1/models'];
  assert.deepEqual(calls.splice(0).map(c => c[1]), directory);
  assert.equal((await adapter.describe(ctx)).models.length, 3);
  assert.deepEqual(calls, []);
  assert.equal((await adapter.describe(ctx)).models.length, 3);
  assert.deepEqual(calls.splice(0).map(c => c[1]), directory);
  const [{ id }] = await quota.listTargets(ctx);
  assert.deepEqual(calls, []);
  assert.equal((await quota.read(id, ctx)).meters[0].remaining, 12.5);
  assert.deepEqual(calls.map(c => c[1]), ['/v1/magpie/limit', '/v1/magpie/quotas']);
});

test('MG2-04Δ: a shadowed directory refreshes without a callback and hands off only the latest binding and edits', async t => {
  const calls = apiFixture(t);
  const ctx = { settings: { connection: encodeLlmBinding(auth('full')) }, dataDir: await temp(t), signal };
  let notifications = 0;
  invalidate = () => { notifications++; };
  const first = await panel('refresh', {}, ctx);
  const edit = { source: first.details.source, id: 'wgem/gx', protocol: 'google-genai', context: 32768 };
  assert.equal((await panel('override', edit, ctx)).ok, true);
  assert.equal((await adapter.describe(ctx)).models.find(m => m.wireModel === edit.id).protocol, edit.protocol);
  assert.equal((await panel('refresh', {}, ctx)).ok, true);
  assert.equal((await panel('refresh', {}, ctx)).ok, true);
  assert.equal(notifications, 4);
  assert.deepEqual(calls.splice(0).map(c => c[1]), Array(4).fill(['/', '/v1/magpie/limit', '/v1/models']).flat());
  const revoked = encodeLlmBinding({ ...auth('full'), key: 'fixture-revoked' });
  assert.equal((await adapter.describe({ ...ctx, settings: { connection: revoked } })).readiness, 'auth_required');
  assert.deepEqual(calls.splice(0).map(c => c[1]), ['/', '/v1/magpie/limit']);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const invalid = { ...ctx, settings: { connection: revoked } };
  assert.equal((await panel('refresh', {}, invalid)).ok, false);
  assert.equal((await adapter.describe(invalid)).readiness, 'auth_required');
  assert.deepEqual(calls.splice(0).map(c => c[1]), ['/', '/v1/magpie/limit']);
  assert.equal((await panel('refresh', {}, ctx)).ok, true);
  now = 1000;
  assert.equal((await adapter.describe(ctx)).readiness, 'ready');
  assert.deepEqual(calls.map(c => c[1]), Array(2).fill(['/', '/v1/magpie/limit', '/v1/models']).flat());
});

test('MG2-04Δ: disconnect commits before a blocked refresh receives its model list', { timeout: 5000 }, async t => {
  const received = Promise.withResolvers();
  const service = await quotaListener(t, { models: received.resolve });
  const ctx = service.context({ auth: 'key', key: 'fixture-active' });
  ctx.dataDir = await temp(t);
  ctx.managedProcess = async () => ({ running: false });
  ctx.credentials = { async set(field, value) { assert.equal(field, 'connection'); assert.equal(value, null); delete ctx.settings.connection; } };
  let notifications = 0;
  invalidate = () => { notifications++; };
  const pending = panel('refresh', {}, ctx);
  const respond = await received.promise;
  assert.deepEqual(service.calls.map(c => c[0]), ['/', '/v1/magpie/limit', '/v1/models']);
  const disconnected = await panel('disconnect', {}, ctx);
  respond({ object: 'list', data: [chat] });
  assert.equal(disconnected.ok, true);
  assert.equal((await pending).ok, false);
  assert.equal(notifications, 0);
  assert.equal((await panel('status', {}, ctx)).connection.configured, false);
});
