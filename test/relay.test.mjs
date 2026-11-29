import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { packageFiles } from '../scripts/package-files.mjs';
import { validateRegistration } from '../scripts/validate-registration.mjs';
import { register, slots } from '../plugins/official/kiki-relay/entry.mjs';
import { definitions } from '../plugins/official/kiki-relay/lib/definitions.mjs';
import { RelayPluginService, generateRelayDeployGuide } from '../plugins/official/kiki-relay/lib/service.mjs';
import { buildRelayGuiSlots, createRelaySlotHandlers } from '../plugins/official/kiki-relay/lib/slots.mjs';
import {
  RELAY_WS_SUBPROTOCOL,
  canonicalOriginPath,
  startKikiRelayServer,
} from '../plugins/official/kiki-relay/server/kiki-relay-server.mjs';
import { WebSocket } from '../plugins/official/kiki-relay/vendor/ws/wrapper.mjs';

const scratch = path.resolve('.tmp/relay-plugin/tests');

function generateHostIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const fp = createHash('sha256').update(spkiDer).digest('hex');
  return { publicKey, privateKey, spkiDer, fp };
}

function mintPairingTicket(capKeyHex, fp, expSec) {
  const mac = createHmac('sha256', Buffer.from(capKeyHex, 'hex'))
    .update(`pair:${fp}:${expSec}`, 'utf8')
    .digest('hex');
  return `p.${expSec}.${mac}`;
}

function mintGrantTicket(capKeyHex, fp, grantId) {
  const mac = createHmac('sha256', Buffer.from(capKeyHex, 'hex'))
    .update(`grant:${fp}:${grantId}`, 'utf8')
    .digest('hex');
  return `g.${grantId}.${mac}`;
}

function mintPoolToken(capKeyHex, fp, nonce, ticket = '') {
  return createHmac('sha256', Buffer.from(capKeyHex, 'hex'))
    .update(`pool:${fp}:${nonce}:${ticket}`, 'utf8')
    .digest('hex');
}

function waitForJsonFrame(ws) {
  return new Promise((resolve, reject) => {
    const onMessage = (raw, isBinary) => {
      if (isBinary) return;
      cleanup();
      resolve(JSON.parse(Buffer.from(raw).toString('utf8')));
    };
    const onError = (err) => { cleanup(); reject(err); };
    const onClose = (code) => { cleanup(); reject(new Error(`closed ${code}`)); };
    const cleanup = () => {
      ws.off('message', onMessage);
      ws.off('error', onError);
      ws.off('close', onClose);
    };
    ws.on('message', onMessage);
    ws.on('error', onError);
    ws.on('close', onClose);
  });
}

test('manifest, catalog entry, packaged server assets, and tool registrations match', async () => {
  const pluginRoot = path.resolve('plugins/official/kiki-relay');
  const manifest = JSON.parse(await readFile(path.join(pluginRoot, 'kimi.plugin.json'), 'utf8'));
  assert.equal(manifest['x-kiki'].activation, 'app');
  assert.equal(manifest.version, '0.2.0');
  assert.equal(manifest['x-kiki'].panels[0].id, 'relay');
  assert.equal(manifest['x-kiki'].panels[0].slot, 'rail');
  assert.equal(manifest['x-kiki'].panels[0].rail?.defaultPinned, true);
  assert.ok(manifest['x-kiki'].slots.includes('E12:server-gui-slots'));
  assert.equal(typeof slots['E12:server-gui-slots'], 'function');
  assert.equal(manifest['x-kiki'].commands[0].name, 'relay-setup');
  assert.deepEqual(manifest['x-kiki'].tools, definitions);

  await validateRegistration(manifest, register);

  const catalog = JSON.parse(await readFile('plugins/marketplace.json', 'utf8'));
  const entry = catalog.plugins.find((item) => item.id === 'kiki-relay');
  assert.ok(entry);
  assert.equal(entry.version, manifest.version);
  assert.equal(entry.source, './official/kiki-relay');

  const files = await packageFiles(pluginRoot);
  assert.ok(files.includes('lib/slots.mjs'));
  assert.ok(files.includes('server/kiki-relay-server.mjs'));
  assert.ok(files.includes('server/Dockerfile'));
  assert.ok(files.includes('server/docker-compose.yml'));
  assert.ok(files.includes('panel.html'));
  assert.ok(files.includes('THIRD_PARTY_NOTICES.md'));
  assert.ok(files.includes('vendor/ws/wrapper.mjs'));
});

test('RelayPluginService discovers live kap-server from Kiki home, routes all CRUD/probe to /api/remote-connections/relays*, rejects cleartext public URLs, and runs embedded server without parallel state', async (t) => {
  await mkdir(scratch, { recursive: true });
  const kikiHome = await mkdtemp(path.join(scratch, 'home-'));
  t.after(() => rm(kikiHome, { recursive: true, force: true }));

  const pluginDataDir = path.join(kikiHome, 'plugins', 'data', 'kiki-relay');
  await mkdir(pluginDataDir, { recursive: true });
  await mkdir(path.join(kikiHome, 'server', 'instances'), { recursive: true });
  await writeFile(path.join(kikiHome, 'server.local-owner'), 'owner-secret-token-123\n', 'utf8');
  await writeFile(
    path.join(kikiHome, 'server', 'instances', 'srv-live.json'),
    JSON.stringify({
      server_id: 'srv-live',
      pid: process.pid,
      host: '127.0.0.1',
      port: 58627,
      started_at: Date.now(),
      heartbeat_at: Date.now(),
      workspaces: [],
    }),
    'utf8',
  );

  const kapNodes = [];
  const kapSubs = [];
  const calls = [];

  const buildKapStatus = () => ({
    schemaVersion: 1,
    inboundEnabled: true,
    ...(kapNodes[0] ? { homeNodeId: kapNodes[0].id } : {}),
    standbyNodeIds: kapNodes.slice(1, 3).map((n) => n.id),
    nodes: kapNodes.map((n, idx) => ({
      id: n.id,
      label: n.label,
      url: n.url,
      role: n.role,
      enabled: n.enabled,
      tokenConfigured: n.tokenConfigured,
      slot: idx === 0 ? 'home' : 'standby',
      connected: true,
      rttMs: 12 + idx * 10,
    })),
    subscriptions: kapSubs.map((s) => ({ ...s })),
  });

  const service = new RelayPluginService({
    fetchFn: async (url, init = {}) => {
      assert.equal(init.headers?.authorization, 'Bearer owner-secret-token-123');
      const parsed = new URL(url);
      assert.equal(parsed.origin, 'http://127.0.0.1:58627');
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ method: init.method, path: parsed.pathname, body });

      if (init.method === 'GET' && parsed.pathname === '/api/remote-connections/relays') {
        return Response.json({ code: 0, msg: 'ok', data: buildKapStatus() });
      }
      if (init.method === 'POST' && parsed.pathname === '/api/remote-connections/relays/nodes') {
        kapNodes.push({
          id: 'node-hk',
          label: 'HK Home',
          url: 'wss://relay-hk.example.com/relay',
          role: 'auto',
          enabled: true,
          tokenConfigured: true,
        });
        return Response.json({ code: 0, msg: 'ok', data: buildKapStatus() });
      }
      if (init.method === 'POST' && parsed.pathname === '/api/remote-connections/relays/subscriptions') {
        kapSubs.push({
          id: 'sub-team',
          url: body.url,
          label: 'Team Relays',
          enabled: true,
          etag: '"rev-1"',
          lastSyncedAt: Date.now(),
        });
        kapNodes.push({
          id: 'sub:sub-team:sg',
          label: 'SG Standby',
          url: 'wss://relay-sg.example.com',
          role: 'auto',
          enabled: true,
          tokenConfigured: true,
        });
        return Response.json({ code: 0, msg: 'ok', data: buildKapStatus() });
      }
      if (init.method === 'POST' && parsed.pathname === '/api/remote-connections/relays/subscriptions/sub-team/refresh') {
        return Response.json({ code: 0, msg: 'ok', data: buildKapStatus() });
      }
      if (init.method === 'POST' && parsed.pathname === '/api/remote-connections/relays/probe') {
        return Response.json({ code: 0, msg: 'ok', data: { ok: true, url: body.url, rttMs: 14, version: 1 } });
      }
      throw new Error(`Unexpected request: ${init.method} ${url}`);
    },
  });
  t.after(() => service.deactivate());

  const initial = await service.activate({ dataDir: pluginDataDir, settings: {} });
  assert.deepEqual(initial.nodes, []);
  assert.deepEqual(initial.subscriptions, []);

  await assert.rejects(
    service.panel('addNode', { uri: 'ws://relay-hk.example.com/relay' }),
    /Invalid or insecure/,
  );
  await assert.rejects(
    service.panel('addNode', { uri: 'kiki-relay://relay-hk.example.com/relay?insecure=1&token=leak' }),
    /Invalid or insecure/,
  );
  await assert.rejects(
    service.panel('addSubscription', { url: 'http://team.example.com/relays.json' }),
    /HTTPS/,
  );

  const afterShare = await service.panel('addNode', {
    uri: 'kiki-relay://relay-hk.example.com/relay?name=HK%20Home&token=top-secret-token',
  });
  assert.equal(afterShare.nodes.length, 1);
  assert.equal(afterShare.nodes[0].tokenConfigured, true);
  assert.equal(JSON.stringify(afterShare).includes('top-secret-token'), false);
  assert.equal(afterShare.homeNodeId, 'node-hk');

  const afterSub = await service.panel('addSubscription', { url: 'https://team.example.com/relays.json' });
  assert.equal(afterSub.subscriptions.length, 1);
  assert.equal(afterSub.subscriptions[0].etag, '"rev-1"');
  assert.equal(afterSub.nodes.length, 2);

  await service.panel('refreshSubscription', { id: 'sub-team' });
  const probed = await service.panel('probe', { url: 'wss://relay-hk.example.com/relay' });
  assert.equal(probed.ok, true);
  assert.equal(probed.rttMs, 14);

  await assert.rejects(access(path.join(pluginDataDir, 'relay-state.json')));
  assert.ok(calls.some((c) => c.method === 'POST' && c.path === '/api/remote-connections/relays/nodes'));
  assert.ok(calls.some((c) => c.method === 'POST' && c.path === '/api/remote-connections/relays/subscriptions'));

  const guide = await service.panel('deployGuide', { publicHost: 'relay.example.com', proxyTarget: 'nginx' });
  assert.equal(guide.port, 9440);
  assert.match(guide.proxySnippet, /proxy_buffering off;/);
  assert.match(guide.npxCommand, /RELAY_SECRET=/);
  assert.match(guide.dockerCommand, /docker build -f server\/Dockerfile/);
  assert.equal(guide.dockerCommand.includes('ghcr.io'), false);

  const started = await service.panel('startLocalServer');
  assert.equal(started.localServer.state, 'running');
  assert.match(started.localServer.shareUri, /^kiki-relay:\/\/127\.0\.0\.1:\d+/);

  const stopped = await service.panel('stopLocalServer');
  assert.equal(stopped.localServer.state, 'stopped');
});

test('kiki-relay-server enforces P-256 registration, single-use pool tokens, stateless p./g. stream tickets, warm pool 0ms handoff, and burst open fallback', async (t) => {
  const relay = await startKikiRelayServer({
    host: '127.0.0.1',
    port: 0,
    basePath: '/kiki-relay',
    hostToken: 'host-bearer-secret',
    secret: 'unit-test-hmac-secret',
  });
  t.after(() => relay.stop());

  const baseHttp = `http://127.0.0.1:${relay.port}/kiki-relay`;
  const baseWs = `ws://127.0.0.1:${relay.port}/kiki-relay`;

  const probeRes = await fetch(`${baseHttp}/v1/probe`);
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.headers.get('cache-control'), 'no-store');
  const probeBody = await probeRes.json();
  assert.equal(probeBody.ok, true);
  assert.equal(probeBody.version, 2);
  assert.equal(probeBody.impl, 'node');
  assert.deepEqual(probeBody.carriers, ['wss']);

  // Verify zero per-stream polling timers remain in bridgeRelaySockets
  const serverSource = await readFile(path.resolve('plugins/official/kiki-relay/server/kiki-relay-server.mjs'), 'utf8');
  const bridgeBody = serverSource.slice(
    serverSource.indexOf('function bridgeRelaySockets'),
    serverSource.indexOf('export async function startKikiRelayServer'),
  );
  assert.equal(bridgeBody.includes('setInterval'), false, 'bridgeRelaySockets must not use polling setInterval timers');

  await assert.rejects(
    new Promise((resolve, reject) => {
      const bad = new WebSocket(`${baseWs}/v1/host`, [RELAY_WS_SUBPROTOCOL], {
        headers: { authorization: 'Bearer wrong-token' },
      });
      bad.on('open', resolve);
      bad.on('unexpected-response', (_req, res) => {
        res.resume();
        reject(new Error(`status:${res.statusCode}`));
      });
      bad.on('error', reject);
    }),
    /status:401/,
  );

  const hostId = generateHostIdentity();
  const controlWs = new WebSocket(`${baseWs}/v1/host`, [RELAY_WS_SUBPROTOCOL], {
    headers: { authorization: 'Bearer host-bearer-secret' },
    perMessageDeflate: false,
  });
  t.after(() => controlWs.terminate());

  const challenge = await waitForJsonFrame(controlWs);
  assert.equal(challenge.type, 'challenge');

  const originPath = canonicalOriginPath(baseWs);
  const sig = sign(
    'sha256',
    Buffer.from(`kiki-relay-host-v1:${originPath}:${hostId.fp}:${challenge.nonce}:${challenge.ts}`, 'utf8'),
    hostId.privateKey,
  );
  controlWs.send(
    JSON.stringify({
      type: 'register',
      spkiDer: hostId.spkiDer.toString('base64'),
      signature: sig.toString('base64'),
    }),
  );

  const registered = await waitForJsonFrame(controlWs);
  assert.equal(registered.type, 'registered');
  assert.equal(registered.fp, hostId.fp);
  assert.match(registered.capKey, /^[a-f0-9]{64}$/);

  const openPool = (nonce, ticket = '') => {
    const poolToken = mintPoolToken(registered.capKey, hostId.fp, nonce, ticket);
    const params = new URLSearchParams({ fp: hostId.fp, nonce, poolToken, ...(ticket ? { ticket } : {}) });
    return new WebSocket(`${baseWs}/v1/pool?${params.toString()}`, [RELAY_WS_SUBPROTOCOL], {
      headers: { authorization: 'Bearer host-bearer-secret' },
      perMessageDeflate: false,
    });
  };

  const warmNonce = randomBytes(16).toString('hex');
  const warmPoolWs = openPool(warmNonce);
  t.after(() => warmPoolWs.terminate());
  await new Promise((resolve, reject) => {
    warmPoolWs.once('open', resolve);
    warmPoolWs.once('error', reject);
  });

  await assert.rejects(
    new Promise((resolve, reject) => {
      const replay = openPool(warmNonce);
      replay.on('open', resolve);
      replay.on('unexpected-response', (_req, res) => {
        res.resume();
        reject(new Error(`status:${res.statusCode}`));
      });
      replay.on('error', reject);
    }),
    /status:403/,
  );

  await assert.rejects(
    new Promise((resolve, reject) => {
      const unticketed = new WebSocket(`${baseWs}/v1/stream?target=${hostId.fp}`, [RELAY_WS_SUBPROTOCOL]);
      unticketed.on('open', resolve);
      unticketed.on('unexpected-response', (_req, res) => {
        res.resume();
        reject(new Error(`status:${res.statusCode}`));
      });
      unticketed.on('error', reject);
    }),
    /status:403/,
  );

  let warmActivated = false;
  warmPoolWs.on('message', (data, isBinary) => {
    if (!isBinary) {
      const msg = JSON.parse(Buffer.from(data).toString('utf8'));
      if (msg.type === 'activate') warmActivated = true;
      return;
    }
    warmPoolWs.send(Buffer.concat([Buffer.from('echo:'), Buffer.from(data)]), { binary: true, compress: false });
  });

  const replenishPromise = waitForJsonFrame(controlWs);
  const pairTicket = mintPairingTicket(registered.capKey, hostId.fp, Math.floor(Date.now() / 1000) + 600);
  const client1 = new WebSocket(
    `${baseWs}/v1/stream?target=${hostId.fp}&rt=${encodeURIComponent(pairTicket)}`,
    { perMessageDeflate: false },
  );
  t.after(() => client1.terminate());
  await new Promise((resolve, reject) => {
    client1.once('open', resolve);
    client1.once('error', reject);
  });

  const replenishMsg = await replenishPromise;
  assert.deepEqual(replenishMsg, { type: 'replenish', need: 1 });

  const echoed1 = await new Promise((resolve, reject) => {
    client1.once('message', (data, isBinary) => {
      assert.equal(isBinary, true);
      resolve(Buffer.from(data).toString('utf8'));
    });
    client1.once('error', reject);
    client1.send(Buffer.from('tls-client-hello-1'), { binary: true, compress: false });
  });
  assert.equal(warmActivated, true);
  assert.equal(echoed1, 'echo:tls-client-hello-1');
  client1.close();

  controlWs.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(Buffer.from(raw).toString('utf8'));
    if (msg.type === 'open' && typeof msg.ticket === 'string') {
      const burstWs = openPool(randomBytes(16).toString('hex'), msg.ticket);
      t.after(() => burstWs.terminate());
      burstWs.on('message', (d, bin) => {
        if (!bin) return;
        burstWs.send(Buffer.concat([Buffer.from('burst:'), Buffer.from(d)]), { binary: true, compress: false });
      });
    }
  });

  const grantTicket = mintGrantTicket(registered.capKey, hostId.fp, 'grant_01');
  const client2 = new WebSocket(
    `${baseWs}/v1/stream?target=${hostId.fp}&rt=${encodeURIComponent(grantTicket)}`,
    [RELAY_WS_SUBPROTOCOL],
    { perMessageDeflate: false },
  );
  t.after(() => client2.terminate());
  await new Promise((resolve, reject) => {
    client2.once('open', resolve);
    client2.once('error', reject);
  });
  const echoed2 = await new Promise((resolve, reject) => {
    client2.once('message', (data) => resolve(Buffer.from(data).toString('utf8')));
    client2.once('error', reject);
    client2.send(Buffer.from('tls-client-hello-2'), { binary: true, compress: false });
  });
  assert.equal(echoed2, 'burst:tls-client-hello-2');
  client2.close();
});

test('E12 rail-item status dots preserve authoritative KAP snapshot on transient read errors and deploy recipes enforce strict shell quoting', async () => {
  let kapFailing = false;
  let kapSnapshot = {
    schemaVersion: 1,
    revision: 4,
    inboundEnabled: true,
    homeNodeId: 'sg-1',
    standbyNodeIds: ['eu-1'],
    policy: { preferredNodeId: null, relayTcpWssOnly: false, p2pEnabled: true },
    nodes: [
      {
        id: 'sg-1',
        label: 'Singapore',
        url: 'wss://sg.example.com/kiki-relay',
        role: 'auto',
        enabled: true,
        tokenConfigured: true,
        slot: 'home',
        connected: true,
        rttMs: 38,
        region: 'SG',
        capabilities: { impl: 'go', carriers: ['wss'], stunPort: 3478, bbr: 'active', transitPeers: ['eu-1'] },
      },
    ],
    subscriptions: [],
  };

  let clock = 10_000;
  const service = new RelayPluginService({
    kapOrigin: 'http://127.0.0.1:59001',
    ownerToken: 'owner-tok',
    nowFn: () => clock,
    fetchFn: async (url, init = {}) => {
      if (kapFailing) throw new Error('ECONNRESET transient');
      const parsed = new URL(url);
      if (init.method === 'GET' && parsed.pathname === '/api/remote-connections/relays') {
        return Response.json({ code: 0, msg: 'ok', data: kapSnapshot });
      }
      if (init.method === 'PATCH' && parsed.pathname === '/api/remote-connections/relays/policy') {
        const patch = JSON.parse(init.body);
        kapSnapshot = {
          ...kapSnapshot,
          revision: kapSnapshot.revision + 1,
          policy: { ...kapSnapshot.policy, ...patch },
          preferredFallbackReason: patch.preferredNodeId === 'tyo-1' ? '已锁定东京 · 暂回退新加坡' : undefined,
        };
        return Response.json({ code: 0, msg: 'ok', data: kapSnapshot });
      }
      if (init.method === 'POST' && parsed.pathname === '/api/remote-connections/relays/nodes/sg-1/reconnect') {
        return Response.json({ code: 0, msg: 'ok', data: kapSnapshot });
      }
      throw new Error(`Unexpected ${init.method} ${url}`);
    },
  });

  const slotHandlers = createRelaySlotHandlers(service);
  const desc1 = await slotHandlers['E12:server-gui-slots']({ kind: 'describe' });
  assert.equal(desc1.guiSlots[0].slot, 'rail-item');
  assert.equal(desc1.guiSlots[0].dotTone, 'ok');
  assert.equal(desc1.guiSlots[0].badgeText, '38ms');

  // Advance clock past cache TTL and simulate transient KAP read error:
  // authoritative snapshot MUST be preserved (dotTone stays 'ok', not overwritten to empty/error).
  clock += 20_000;
  kapFailing = true;
  const descStale = await slotHandlers['E12:server-gui-slots']({ kind: 'describe' });
  assert.equal(descStale.guiSlots[0].dotTone, 'ok');
  assert.equal(descStale.guiSlots[0].badgeText, '38ms');
  const trySnap = await service.tryStatus();
  assert.equal(trySnap.nodes.length, 1);

  // Recover KAP and apply locked-node fallback policy -> dotTone becomes 'warn'
  kapFailing = false;
  await service.panel('setPolicy', { preferredNodeId: 'tyo-1', relayTcpWssOnly: true });
  clock += 10_000;
  const descWarn = await slotHandlers['E12:server-gui-slots']({ kind: 'describe' });
  assert.equal(descWarn.guiSlots[0].dotTone, 'warn');
  assert.match(descWarn.guiSlots[0].tooltip.zh, /已锁定东京/);

  // Reconnect action works cleanly
  const reconnected = await service.panel('reconnectNode', { id: 'sg-1' });
  assert.equal(reconnected.policy.relayTcpWssOnly, true);

  // Offline all nodes -> 'error'
  const offlineSlots = buildRelayGuiSlots('kiki-relay', {
    nodes: [{ id: 'sg-1', label: 'SG', url: 'wss://sg.example.com', enabled: true, connected: false, slot: 'error' }],
  });
  assert.equal(offlineSlots[0].dotTone, 'error');

  // Deploy guide strict shell escaping & fresh-VPS recipes
  const safeGuide = generateRelayDeployGuide({
    publicHost: 'evil.example.com; rm -rf /',
    basePath: '/kiki-relay$(whoami)',
    port: 9440,
    region: 'EU',
    nodeId: 'eu-1',
    proxyTarget: 'caddy',
  });
  assert.equal(safeGuide.publicHost, 'relay.example.com');
  assert.equal(safeGuide.basePath, '/kiki-relay');
  assert.match(safeGuide.systemdCommand, /GOMEMLIMIT=28MiB/);
  assert.match(safeGuide.systemdCommand, /StateDirectory=kiki-relay/);
  assert.match(safeGuide.systemdCommand, /EnvironmentFile=\/etc\/kiki-relay\.env/);
  assert.equal(safeGuide.systemdCommand.includes('mkdir -p /var/lib/kiki-relay'), false);
  assert.match(safeGuide.dockerCommand, /kiki-relay-state:\/var\/lib\/kiki-relay/);
  assert.match(safeGuide.railwayGuide, /RELAY_STUN_PORT=0/);

  // Dockerfile must not hardcode RELAY_PORT so PaaS $PORT works automatically
  const dockerfile = await readFile(path.resolve('plugins/official/kiki-relay/server/Dockerfile'), 'utf8');
  assert.equal(/RELAY_PORT=/.test(dockerfile), false, 'Dockerfile must not bake RELAY_PORT so Railway $PORT works');
});
