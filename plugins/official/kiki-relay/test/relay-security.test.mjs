import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  RELAY_WS_SUBPROTOCOL,
  canonicalOriginPath,
  mintGrantTicket,
  startKikiRelayServer,
} from '../server/kiki-relay-server.mjs';
import { RelayPluginService } from '../lib/service.mjs';
import { WebSocket } from '../vendor/ws/wrapper.mjs';

const scratch = path.resolve('.tmp/relay-security-tests');

function generateHostIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const fp = createHash('sha256').update(spkiDer).digest('hex');
  return { publicKey, privateKey, spkiDer, fp };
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
    const onClose = (code, reason) => { cleanup(); reject(new Error(`closed:${code}:${reason?.toString?.() ?? ''}`)); };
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

function dialExpectStatus(url, protocols, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols, { headers, perMessageDeflate: false });
    ws.once('open', () => {
      ws.terminate();
      resolve(101);
    });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode);
    });
    ws.once('error', reject);
  });
}

async function registerHost(baseWs, hostId, { signOrigin, token, headers = {}, minGrantEpoch = 0 } = {}) {
  const ws = new WebSocket(`${baseWs}/v1/host`, [RELAY_WS_SUBPROTOCOL], {
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    perMessageDeflate: false,
  });
  const challenge = await waitForJsonFrame(ws);
  assert.equal(challenge.type, 'challenge');
  const origin = signOrigin ?? canonicalOriginPath(baseWs);
  const sig = sign(
    'sha256',
    Buffer.from(`kiki-relay-host-v1:${origin}:${hostId.fp}:${challenge.nonce}:${challenge.ts}`, 'utf8'),
    hostId.privateKey,
  );
  ws.send(JSON.stringify({
    type: 'register',
    spkiDer: hostId.spkiDer.toString('base64'),
    signature: sig.toString('base64'),
    ...(minGrantEpoch > 0 ? { minGrantEpoch } : {}),
  }));
  const registered = await waitForJsonFrame(ws);
  assert.equal(registered.type, 'registered');
  return { ws, registered };
}

test('H1 (Node): host-challenge ignores forged Host and X-Forwarded-Host when publicUrl is configured', async (t) => {
  const relay = await startKikiRelayServer({
    host: '127.0.0.1',
    port: 0,
    publicUrl: 'wss://relay.honest.example/kiki-relay',
    allowedOrigins: ['relay-alias.honest.example/kiki-relay'],
    trustProxy: true,
    requireTicket: true,
  });
  t.after(() => relay.stop());

  const baseWs = `ws://127.0.0.1:${relay.port}/kiki-relay`;
  const hostId = generateHostIdentity();

  await assert.rejects(
    registerHost(baseWs, hostId, {
      signOrigin: 'evil.example:7000/kiki-relay',
      headers: { host: 'evil.example:7000', 'x-forwarded-host': 'evil.example:7000' },
    }),
    /closed:1008/,
  );
  assert.equal(relay.stats().registeredHosts, 0);

  const ok = await registerHost(baseWs, hostId, { signOrigin: 'relay.honest.example/kiki-relay' });
  t.after(() => ok.ws.terminate());
  assert.equal(ok.registered.fp, hostId.fp);

  const host2 = generateHostIdentity();
  const okAlias = await registerHost(baseWs, host2, { signOrigin: 'relay-alias.honest.example/kiki-relay' });
  t.after(() => okAlias.ws.terminate());
  assert.equal(okAlias.registered.fp, host2.fp);
});

test('H2 (Node): enforces pre-register semaphore, maxHostsPerIp with supersede, and /v1/host rate limits', async (t) => {
  const relay = await startKikiRelayServer({
    host: '127.0.0.1',
    port: 0,
    maxHosts: 3,
    maxHostsPerIp: 2,
    maxPreRegisterConns: 2,
    rateLimitPerMinute: 100,
    requireTicket: true,
  });
  t.after(() => relay.stop());
  const baseWs = `ws://127.0.0.1:${relay.port}`;

  // Pre-register concurrency cap = 2
  const pre1 = new WebSocket(`${baseWs}/v1/host`, [RELAY_WS_SUBPROTOCOL], { perMessageDeflate: false });
  const pre2 = new WebSocket(`${baseWs}/v1/host`, [RELAY_WS_SUBPROTOCOL], { perMessageDeflate: false });
  await Promise.all([waitForJsonFrame(pre1), waitForJsonFrame(pre2)]);
  assert.equal(await dialExpectStatus(`${baseWs}/v1/host`, [RELAY_WS_SUBPROTOCOL]), 503);
  pre1.terminate();
  pre2.terminate();
  await new Promise((r) => setTimeout(r, 30));

  // MaxHostsPerIP = 2
  const h1 = generateHostIdentity();
  const h2 = generateHostIdentity();
  const h3 = generateHostIdentity();
  const r1 = await registerHost(baseWs, h1);
  t.after(() => r1.ws.terminate());
  const r2 = await registerHost(baseWs, h2);
  t.after(() => r2.ws.terminate());
  await assert.rejects(registerHost(baseWs, h3), /closed:1013/);
  assert.equal(relay.stats().registeredHosts, 2);

  // Supersede of existing host at cap still succeeds
  const r1New = await registerHost(baseWs, h1);
  t.after(() => r1New.ws.terminate());
  assert.equal(relay.stats().registeredHosts, 2);

  // Rate limit on /v1/host and /v1/pool
  const rateRelay = await startKikiRelayServer({
    host: '127.0.0.1',
    port: 0,
    rateLimitPerMinute: 2,
    requireTicket: true,
  });
  t.after(() => rateRelay.stop());
  const rBase = `ws://127.0.0.1:${rateRelay.port}`;
  assert.equal(await dialExpectStatus(`${rBase}/v1/pool?fp=bad`, [RELAY_WS_SUBPROTOCOL]), 400);
  assert.equal(await dialExpectStatus(`${rBase}/v1/pool?fp=bad`, [RELAY_WS_SUBPROTOCOL]), 400);
  assert.equal(await dialExpectStatus(`${rBase}/v1/host`, [RELAY_WS_SUBPROTOCOL]), 429);
});

test('M2 (Node parity): enforces 4 MiB payload limit, per-host/waiter/global caps, and persisted stateDir secret across restarts', async (t) => {
  await mkdir(scratch, { recursive: true });
  const stateDir = await mkdtemp(path.join(scratch, 'state-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const hostId = generateHostIdentity();

  // Boot 1 with stateDir -> persists secret
  const relay1 = await startKikiRelayServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    maxStreamsPerHost: 2,
    maxPendingWaiters: 1,
    maxGlobalStreams: 2,
    requireTicket: true,
  });
  const ws1 = `ws://127.0.0.1:${relay1.port}`;
  const reg1 = await registerHost(ws1, hostId);
  const grantTicket = mintGrantTicket(reg1.registered.capKey, hostId.fp, 'grant_persist');
  reg1.ws.terminate();
  await relay1.stop();

  const secretStat = await stat(path.join(stateDir, 'secret'));
  assert.equal(secretStat.isFile(), true);

  // Boot 2 with same stateDir -> identical capKey and grant ticket survives restart
  const relay2 = await startKikiRelayServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    maxStreamsPerHost: 2,
    maxPendingWaiters: 1,
    maxGlobalStreams: 2,
    requireTicket: true,
  });
  t.after(() => relay2.stop());
  const ws2 = `ws://127.0.0.1:${relay2.port}`;
  const reg2 = await registerHost(ws2, hostId);
  t.after(() => reg2.ws.terminate());
  assert.equal(reg2.registered.capKey, reg1.registered.capKey);

  // Open 1 warm pool socket and verify >4 MiB payload is rejected by ws maxPayload=4MiB
  const nonce = randomBytes(16).toString('hex');
  const poolToken = mintPoolToken(reg2.registered.capKey, hostId.fp, nonce);
  const poolWs = new WebSocket(
    `${ws2}/v1/pool?fp=${hostId.fp}&nonce=${nonce}&poolToken=${poolToken}`,
    [RELAY_WS_SUBPROTOCOL],
    { perMessageDeflate: false },
  );
  t.after(() => poolWs.terminate());
  await new Promise((resolve, reject) => {
    poolWs.once('open', resolve);
    poolWs.once('error', reject);
  });

  const c1 = new WebSocket(
    `${ws2}/v1/stream?target=${hostId.fp}&rt=${encodeURIComponent(grantTicket)}`,
    [RELAY_WS_SUBPROTOCOL],
    { perMessageDeflate: false },
  );
  t.after(() => c1.terminate());
  await new Promise((resolve, reject) => {
    c1.once('open', resolve);
    c1.once('error', reject);
  });

  const closedCode = await new Promise((resolve) => {
    c1.once('close', (code) => resolve(code));
    c1.send(Buffer.alloc(4 * 1024 * 1024 + 1, 0x41), { binary: true, compress: false });
  });
  assert.equal(closedCode, 1009, 'expected 1009 Message Too Big for >4MiB frame');
  await new Promise((r) => setTimeout(r, 30));

  // Pool is now empty; 1st waiter takes the single waiter slot; 2nd waiter hits maxPendingWaiters=1 -> 503
  const w1 = new WebSocket(
    `${ws2}/v1/stream?target=${hostId.fp}&rt=${encodeURIComponent(grantTicket)}`,
    [RELAY_WS_SUBPROTOCOL],
    { perMessageDeflate: false },
  );
  t.after(() => w1.terminate());
  await new Promise((resolve, reject) => {
    w1.once('open', resolve);
    w1.once('error', reject);
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    await dialExpectStatus(`${ws2}/v1/stream?target=${hostId.fp}&rt=${encodeURIComponent(grantTicket)}`, [RELAY_WS_SUBPROTOCOL]),
    503,
  );
  w1.terminate();

  // Verify RelayPluginService.startLocalServer passes stateDir under plugin dataDir
  const pluginDataDir = await mkdtemp(path.join(scratch, 'svc-'));
  t.after(() => rm(pluginDataDir, { recursive: true, force: true }));
  let capturedOpts = null;
  const svc = new RelayPluginService({
    kapOrigin: 'http://127.0.0.1:1',
    ownerToken: 'test',
    startServerFn: async (opts) => {
      capturedOpts = opts;
      return startKikiRelayServer(opts);
    },
  });
  t.after(() => svc.deactivate());
  svc.context = { dataDir: pluginDataDir };
  await svc.startLocalServer();
  assert.equal(capturedOpts?.stateDir, path.join(pluginDataDir, 'local-relay'));
  assert.equal((await stat(path.join(pluginDataDir, 'local-relay', 'secret'))).isFile(), true);
});

test('M3 & XFF/bucket bounds (Node): grant expiry/revocation, rightmost XFF, and bounded pruned buckets', async (t) => {
  let clockMs = 1_750_000_000_000;
  const relay = await startKikiRelayServer({
    host: '127.0.0.1',
    port: 0,
    trustProxy: true,
    rateLimitPerMinute: 3,
    maxIpRateBuckets: 4,
    requireTicket: true,
    nowFn: () => clockMs,
  });
  t.after(() => relay.stop());
  const baseWs = `ws://127.0.0.1:${relay.port}`;

  // 1. Spoofing left XFF entries while proxy appends 203.0.113.10 shares one bucket.
  for (let i = 0; i < 3; i += 1) {
    assert.equal(
      await dialExpectStatus(`${baseWs}/v1/stream?target=bad`, [RELAY_WS_SUBPROTOCOL], {
        'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.10`,
      }),
      400,
    );
  }
  assert.equal(
    await dialExpectStatus(`${baseWs}/v1/stream?target=bad`, [RELAY_WS_SUBPROTOCOL], {
      'x-forwarded-for': '198.51.100.99, 203.0.113.10',
    }),
    429,
  );

  // 2. Bucket map stays capped at 4 and fails closed on 5th unseen IP until window expires.
  for (let i = 1; i <= 3; i += 1) {
    assert.equal(
      await dialExpectStatus(`${baseWs}/v1/stream?target=bad`, [RELAY_WS_SUBPROTOCOL], {
        'x-forwarded-for': `203.0.113.${20 + i}`,
      }),
      400,
    );
  }
  assert.equal(
    await dialExpectStatus(`${baseWs}/v1/stream?target=bad`, [RELAY_WS_SUBPROTOCOL], {
      'x-forwarded-for': '203.0.113.99',
    }),
    429,
  );
  assert.equal(relay.stats().rateBucketCount, 4);

  // Advance clock > 60s -> expired buckets pruned and 203.0.113.99 admitted.
  clockMs += 65_000;
  assert.equal(
    await dialExpectStatus(`${baseWs}/v1/stream?target=bad`, [RELAY_WS_SUBPROTOCOL], {
      'x-forwarded-for': '203.0.113.99',
    }),
    400,
  );

  // 3. Grant ticket expiry & host revocation (reuse same client IP or advance clock past bucket window)
  clockMs += 65_000;
  const hostId = generateHostIdentity();
  const reg = await registerHost(baseWs, hostId, { headers: { 'x-forwarded-for': '203.0.113.50' } });
  t.after(() => reg.ws.terminate());
  const capKey = reg.registered.capKey;
  const nowSec = Math.floor(clockMs / 1000);

  const expiredGrant = mintGrantTicket(capKey, hostId.fp, 'g_exp', { expSec: nowSec - 10 });
  assert.equal(
    await dialExpectStatus(`${baseWs}/v1/stream?target=${hostId.fp}&rt=${encodeURIComponent(expiredGrant)}`, [RELAY_WS_SUBPROTOCOL], {
      'x-forwarded-for': '203.0.113.51',
    }),
    403,
  );

  const legacyGrant = mintGrantTicket(capKey, hostId.fp, 'g_legacy');
  const revAckPromise = waitForJsonFrame(reg.ws);
  reg.ws.send(JSON.stringify({ type: 'revoke_grants', minEpoch: 1 }));
  assert.deepEqual(await revAckPromise, { type: 'grants_revoked', minEpoch: 1 });

  assert.equal(
    await dialExpectStatus(`${baseWs}/v1/stream?target=${hostId.fp}&rt=${encodeURIComponent(legacyGrant)}`, [RELAY_WS_SUBPROTOCOL], {
      'x-forwarded-for': '203.0.113.51',
    }),
    403,
  );

  const epoch1Grant = mintGrantTicket(capKey, hostId.fp, 'g_ep1', { expSec: nowSec + 300, epoch: 1 });
  assert.equal(
    await dialExpectStatus(`${baseWs}/v1/stream?target=${hostId.fp}&rt=${encodeURIComponent(epoch1Grant)}`, [RELAY_WS_SUBPROTOCOL], {
      'x-forwarded-for': '203.0.113.51',
    }),
    101,
  );
});

test('Lens 6 (Node): host-side pool shrink close(1000, "pool shrink") evicts dead idle sockets and subsequent clients succeed 100%', async (t) => {
  const relay = await startKikiRelayServer({
    host: '127.0.0.1',
    port: 0,
    maxWarmPool: 8,
    requireTicket: true,
  });
  t.after(() => relay.stop());
  const baseWs = `ws://127.0.0.1:${relay.port}`;

  const hostId = generateHostIdentity();
  const { ws: ctrlWs, registered } = await registerHost(baseWs, hostId);
  t.after(() => ctrlWs.terminate());
  const capKey = registered.capKey;
  const grantTicket = mintGrantTicket(capKey, hostId.fp, 'grant_lens6_node');

  const openPool = (ticket = '') => {
    const nonce = randomBytes(16).toString('hex');
    const poolToken = mintPoolToken(capKey, hostId.fp, nonce, ticket);
    const params = new URLSearchParams({ fp: hostId.fp, nonce, poolToken, ...(ticket ? { ticket } : {}) });
    return new WebSocket(`${baseWs}/v1/pool?${params.toString()}`, [RELAY_WS_SUBPROTOCOL], {
      perMessageDeflate: false,
    });
  };

  // Handle burst `open` fallback after remaining live warm sockets are consumed.
  ctrlWs.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(Buffer.from(raw).toString('utf8'));
    if (msg.type === 'open' && typeof msg.ticket === 'string') {
      const burstWs = openPool(msg.ticket);
      t.after(() => burstWs.terminate());
      burstWs.on('message', (d, bin) => {
        if (!bin) return;
        burstWs.send(Buffer.concat([Buffer.from('open-echo:'), Buffer.from(d)]), { binary: true, compress: false });
      });
    }
  });

  // Open 4 idle pool sockets (post-burst warm pool).
  const pools = [];
  for (let i = 0; i < 4; i += 1) {
    const p = openPool();
    t.after(() => p.terminate());
    await new Promise((resolve, reject) => {
      p.once('open', resolve);
      p.once('error', reject);
    });
    pools.push(p);
  }
  assert.equal(relay.stats().warmSockets, 4);

  // Wire echo handlers on the 2 newer live sockets.
  for (let i = 2; i < 4; i += 1) {
    pools[i].on('message', (d, bin) => {
      if (!bin) return;
      pools[i].send(Buffer.concat([Buffer.from(`warm${i}-echo:`), Buffer.from(d)]), { binary: true, compress: false });
    });
  }

  // Host shrinks the 2 oldest idle pool sockets with 1000 "pool shrink".
  const closedEvents = [0, 1].map((i) => new Promise((resolve) => {
    pools[i].once('close', resolve);
    pools[i].close(1000, 'pool shrink');
  }));
  await Promise.all(closedEvents);
  assert.equal(relay.stats().warmSockets, 2);

  // Subsequent 4 clients (2 warm + 2 burst open) must all echo cleanly.
  for (let i = 0; i < 4; i += 1) {
    const client = new WebSocket(
      `${baseWs}/v1/stream?target=${hostId.fp}&rt=${encodeURIComponent(grantTicket)}`,
      [RELAY_WS_SUBPROTOCOL],
      { perMessageDeflate: false },
    );
    t.after(() => client.terminate());
    await new Promise((resolve, reject) => {
      client.once('open', resolve);
      client.once('error', reject);
    });
    const echoed = await new Promise((resolve, reject) => {
      client.once('message', (d, bin) => {
        assert.equal(bin, true);
        resolve(Buffer.from(d).toString('utf8'));
      });
      client.once('close', (code, reason) => reject(new Error(`unexpected close ${code} ${reason?.toString?.() ?? ''}`)));
      client.once('error', reject);
      client.send(Buffer.from(`probe-${i}`), { binary: true, compress: false });
    });
    assert.match(echoed, new RegExp(`:(?:probe-${i})$`));
    client.close();
  }
});
