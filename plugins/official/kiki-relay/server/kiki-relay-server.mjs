#!/usr/bin/env node
import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify,
} from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import http from 'node:http';
import { isIP } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
const wsModule = await import(new URL('../vendor/ws/wrapper.mjs', import.meta.url).href).catch(() =>
  import('ws'),
);
const { WebSocket, WebSocketServer } = wsModule;

export const RELAY_PROTOCOL_VERSION = 2;
export const RELAY_WS_SUBPROTOCOL = 'kiki-relay-v1';

const CHALLENGE_WINDOW_MS = 120_000;
const REGISTER_TIMEOUT_MS = 5_000;
const OPEN_POOL_TIMEOUT_MS = 10_000;
const HEARTBEAT_INTERVAL_MS = 25_000;
const HEARTBEAT_TIMEOUT_MS = 15_000;
const NONCE_REPLAY_TTL_MS = 60_000;
const MAX_NONCE_CACHE = 4096;
const CONTROL_MAX_PAYLOAD = 65_536;
const STREAM_MAX_PAYLOAD = 4 * 1024 * 1024;
const BACKPRESSURE_HIGH_WATER = 1024 * 1024;
const BACKPRESSURE_LOW_WATER = 256 * 1024;
const DEFAULT_MAX_STREAMS_PER_HOST = 64;
const DEFAULT_MAX_PENDING_WAITERS = 16;
const DEFAULT_MAX_GLOBAL_STREAMS = 2048;
const DEFAULT_MAX_HOSTS = 1024;
const DEFAULT_MAX_HOSTS_PER_IP = 32;
const DEFAULT_MAX_PRE_REGISTER_CONNS = 64;
const DEFAULT_MAX_IP_RATE_BUCKETS = 8192;
const MAX_REVOKED_GRANTS_PER_HOST = 1024;
const RATE_BUCKET_PRUNE_INTERVAL_MS = 30_000;
const GRANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function normalizeBasePath(raw) {
  const trimmed = String(raw ?? '').trim();
  if (trimmed === '' || trimmed === '/') return '';
  return `/${trimmed.replace(/^\/+|\/+$/g, '')}`;
}

export function canonicalOriginPath(rawUrl) {
  const parsed = new URL(rawUrl);
  const defaultPort =
    ((parsed.protocol === 'wss:' || parsed.protocol === 'https:') && parsed.port === '443') ||
    ((parsed.protocol === 'ws:' || parsed.protocol === 'http:') && parsed.port === '80');
  const host = defaultPort ? parsed.hostname.toLowerCase() : parsed.host.toLowerCase();
  const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  return `${host}${pathname}`;
}

export function normalizeOriginPath(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return undefined;
  try {
    return canonicalOriginPath(trimmed.includes('://') ? trimmed : `wss://${trimmed}`);
  } catch {
    return undefined;
  }
}

function parsePersistedSecret(rawText) {
  const s = String(rawText ?? '').trim();
  if (!s) throw new Error('persisted secret file is empty');
  const lower = s.toLowerCase();
  if (/^[a-f0-9]{64}$/.test(lower)) return Buffer.from(lower, 'hex');
  return createHash('sha256').update(s, 'utf8').digest();
}

async function loadOrCreateSecret(rawSecret, stateDir) {
  if (rawSecret) {
    return createHash('sha256').update(rawSecret, 'utf8').digest();
  }
  const dir = String(stateDir ?? '').trim();
  if (!dir) {
    return randomBytes(32);
  }
  const secretPath = path.join(dir, 'secret');
  try {
    return parsePersistedSecret(await readFile(secretPath, 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const buf = randomBytes(32);
  const tmpPath = path.join(dir, `.secret.tmp.${randomBytes(8).toString('hex')}`);
  const fh = await open(tmpPath, 'wx', 0o600);
  try {
    await fh.writeFile(`${buf.toString('hex')}\n`, 'utf8');
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  await fh.close();
  try {
    await rename(tmpPath, secretPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    try {
      return parsePersistedSecret(await readFile(secretPath, 'utf8'));
    } catch {
      throw err;
    }
  }
  return buf;
}

export function formatShareUri({ publicUrl, label, token, role }) {
  const parsed = new URL(publicUrl);
  const insecure = parsed.protocol === 'ws:' || parsed.protocol === 'http:';
  const defaultPort =
    ((parsed.protocol === 'wss:' || parsed.protocol === 'https:') && parsed.port === '443') ||
    ((parsed.protocol === 'ws:' || parsed.protocol === 'http:') && parsed.port === '80');
  const host = defaultPort ? parsed.hostname.toLowerCase() : parsed.host.toLowerCase();
  const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  const params = new URLSearchParams();
  if (label && String(label).trim() !== '') params.set('name', String(label).trim());
  if (token && String(token).trim() !== '') params.set('token', String(token).trim());
  if (role === 'backup-only') params.set('role', 'backup-only');
  if (insecure) params.set('insecure', '1');
  const query = params.toString();
  return `kiki-relay://${host}${pathname}${query ? `?${query}` : ''}`;
}

export function deriveCapKey(serverSecretBuf, fp) {
  return createHmac('sha256', serverSecretBuf)
    .update(`kiki-relay-cap-v1:${fp}`, 'utf8')
    .digest('hex');
}

function verifyBearerToken(headerValue, expectedToken) {
  if (!expectedToken) return true;
  if (typeof headerValue !== 'string') return false;
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  if (!match) return false;
  const actualDigest = createHash('sha256').update(match[1], 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expectedToken, 'utf8').digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

export function verifyStreamTicket(
  capKeyHex,
  fp,
  ticket,
  nowSec = Math.floor(Date.now() / 1000),
  policy = {},
) {
  if (typeof ticket !== 'string') return false;
  const parts = ticket.split('.');
  if (parts.length < 3 || parts.length > 5) return false;
  const kind = parts[0];
  const macHex = parts[parts.length - 1];
  if (!macHex || !/^[a-f0-9]{64}$/i.test(macHex)) return false;
  let expectedHex;
  if (kind === 'p') {
    if (parts.length !== 3) return false;
    const expStr = parts[1];
    if (!expStr || !/^\d{1,12}$/.test(expStr)) return false;
    const expSec = Number(expStr);
    if (!Number.isSafeInteger(expSec) || expSec < nowSec || expSec > nowSec + 86_400) return false;
    expectedHex = createHmac('sha256', Buffer.from(capKeyHex, 'hex'))
      .update(`pair:${fp}:${expSec}`, 'utf8')
      .digest('hex');
  } else if (kind === 'g') {
    const grantId = parts[1];
    if (!grantId || !GRANT_ID_RE.test(grantId)) return false;
    const minGrantEpoch = Number(policy?.minGrantEpoch ?? 0) || 0;
    const revokedGrantIds = policy?.revokedGrantIds;
    if (revokedGrantIds && revokedGrantIds.has(grantId)) return false;
    let payload;
    if (parts.length === 3) {
      if (minGrantEpoch > 0) return false;
      payload = `grant:${fp}:${grantId}`;
    } else if (parts.length === 4) {
      if (minGrantEpoch > 0) return false;
      const expStr = parts[2];
      if (!expStr || !/^\d{1,12}$/.test(expStr)) return false;
      const expSec = Number(expStr);
      if (!Number.isSafeInteger(expSec) || expSec <= 0 || expSec < nowSec) return false;
      payload = `grant:${fp}:${grantId}:${expSec}`;
    } else if (parts.length === 5) {
      const expStr = parts[2];
      const epochStr = parts[3];
      if (!expStr || !/^\d{1,12}$/.test(expStr) || !epochStr || !/^\d{1,12}$/.test(epochStr)) return false;
      const expSec = Number(expStr);
      const epoch = Number(epochStr);
      if (!Number.isSafeInteger(expSec) || (expSec !== 0 && expSec < nowSec)) return false;
      if (!Number.isSafeInteger(epoch) || epoch < minGrantEpoch) return false;
      payload = `grant:${fp}:${grantId}:${expSec}:${epoch}`;
    } else {
      return false;
    }
    expectedHex = createHmac('sha256', Buffer.from(capKeyHex, 'hex'))
      .update(payload, 'utf8')
      .digest('hex');
  } else {
    return false;
  }
  return timingSafeEqual(Buffer.from(macHex.toLowerCase(), 'hex'), Buffer.from(expectedHex, 'hex'));
}

export function mintGrantTicket(capKeyHex, fp, grantId, { expSec = 0, epoch = 0 } = {}) {
  if (!GRANT_ID_RE.test(String(grantId ?? ''))) {
    throw new Error('invalid grant id');
  }
  const key = Buffer.from(capKeyHex, 'hex');
  const cleanExp = Number.isSafeInteger(expSec) && expSec > 0 ? expSec : 0;
  const cleanEpoch = Number.isSafeInteger(epoch) && epoch > 0 ? epoch : 0;
  if (cleanEpoch > 0) {
    const mac = createHmac('sha256', key)
      .update(`grant:${fp}:${grantId}:${cleanExp}:${cleanEpoch}`, 'utf8')
      .digest('hex');
    return `g.${grantId}.${cleanExp}.${cleanEpoch}.${mac}`;
  }
  if (cleanExp > 0) {
    const mac = createHmac('sha256', key)
      .update(`grant:${fp}:${grantId}:${cleanExp}`, 'utf8')
      .digest('hex');
    return `g.${grantId}.${cleanExp}.${mac}`;
  }
  const mac = createHmac('sha256', key)
    .update(`grant:${fp}:${grantId}`, 'utf8')
    .digest('hex');
  return `g.${grantId}.${mac}`;
}

function verifyPoolToken(capKeyHex, fp, nonce, ticket, poolToken) {
  if (!/^[a-f0-9]{64}$/i.test(poolToken)) return false;
  const expectedHex = createHmac('sha256', Buffer.from(capKeyHex, 'hex'))
    .update(`pool:${fp}:${nonce}:${ticket ?? ''}`, 'utf8')
    .digest('hex');
  return timingSafeEqual(Buffer.from(poolToken.toLowerCase(), 'hex'), Buffer.from(expectedHex, 'hex'));
}

function rawToBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

function normalizeIpString(raw) {
  let s = String(raw ?? '').trim();
  if (!s || s.length > 64) return undefined;
  if (s.startsWith('[')) {
    const closeIdx = s.indexOf(']');
    if (closeIdx === -1) return undefined;
    s = s.slice(1, closeIdx);
  } else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) {
    s = s.slice(0, s.lastIndexOf(':'));
  }
  if (s.toLowerCase().startsWith('::ffff:')) {
    const v4 = s.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  if (isIP(s) !== 0) return s.toLowerCase();
  return undefined;
}

function isLoopbackBindHost(host) {
  const bare = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (bare === 'localhost' || bare === '::1') return true;
  if (isIP(bare) === 4 && bare.startsWith('127.')) return true;
  return false;
}

function extractRightmostXff(xffHeader, trustedProxyHops = 1) {
  const hops = Math.max(1, Number.isInteger(trustedProxyHops) ? trustedProxyHops : 1);
  const values = Array.isArray(xffHeader) ? xffHeader : (typeof xffHeader === 'string' ? [xffHeader] : []);
  const maxScanBytes = 4096;
  const maxEntries = 32;
  let seen = 0;
  let fallback;
  for (let hi = values.length - 1; hi >= 0 && seen < maxEntries; hi -= 1) {
    let h = String(values[hi] ?? '');
    if (h.length > maxScanBytes) h = h.slice(h.length - maxScanBytes);
    let end = h.length;
    for (let i = h.length - 1; i >= -1 && seen < maxEntries; i -= 1) {
      if (i === -1 || h.charCodeAt(i) === 44) {
        const token = h.slice(i + 1, end).trim();
        end = i;
        if (!token) continue;
        seen += 1;
        const norm = normalizeIpString(token);
        if (!norm) {
          if (seen === hops) return undefined;
          continue;
        }
        if (seen === hops) return norm;
        fallback = norm;
      }
    }
  }
  return fallback;
}

function clientIpFromRequest(req, trustProxy, trustedProxyHops = 1) {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const parsed = extractRightmostXff(xff, trustedProxyHops);
    if (parsed) return parsed;
  }
  return normalizeIpString(req.socket.remoteAddress) ?? req.socket.remoteAddress ?? 'unknown';
}

function rejectHttpUpgrade(socket, statusCode, message) {
  const reason =
    statusCode === 401 ? 'Unauthorized'
      : statusCode === 403 ? 'Forbidden'
        : statusCode === 404 ? 'Not Found'
          : statusCode === 429 ? 'Too Many Requests'
            : statusCode === 502 ? 'Bad Gateway'
              : statusCode === 503 ? 'Service Unavailable'
                : 'Bad Request';
  const body = JSON.stringify({ ok: false, error: message });
  if (socket.writable) {
    socket.end(
      `HTTP/1.1 ${statusCode} ${reason}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' +
      body,
    );
  } else {
    socket.destroy();
  }
}

function bridgeRelaySockets(clientWs, hostPoolWs, onDone) {
  let closed = false;

  const resumeClientIfDrained = () => {
    if (!closed && clientWs.isPaused && hostPoolWs.readyState === WebSocket.OPEN && hostPoolWs.bufferedAmount <= BACKPRESSURE_LOW_WATER) {
      clientWs.resume();
    }
  };
  const resumeHostIfDrained = () => {
    if (!closed && hostPoolWs.isPaused && clientWs.readyState === WebSocket.OPEN && clientWs.bufferedAmount <= BACKPRESSURE_LOW_WATER) {
      hostPoolWs.resume();
    }
  };

  const clientSocket = clientWs._socket;
  const hostSocket = hostPoolWs._socket;
  hostSocket?.on('drain', resumeClientIfDrained);
  clientSocket?.on('drain', resumeHostIfDrained);

  const teardown = (closeCode = 1000, reason = '') => {
    if (closed) return;
    closed = true;
    hostSocket?.off('drain', resumeClientIfDrained);
    clientSocket?.off('drain', resumeHostIfDrained);
    if (clientWs.isPaused) clientWs.resume();
    if (hostPoolWs.isPaused) hostPoolWs.resume();
    try {
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close(closeCode, reason);
      }
    } catch {
      clientWs.terminate();
    }
    try {
      if (hostPoolWs.readyState === WebSocket.OPEN || hostPoolWs.readyState === WebSocket.CONNECTING) {
        hostPoolWs.close(closeCode, reason);
      }
    } catch {
      hostPoolWs.terminate();
    }
    onDone?.();
  };

  clientWs.on('message', (data, isBinary) => {
    if (closed) return;
    if (!isBinary) {
      teardown(1003, 'binary required');
      return;
    }
    if (hostPoolWs.readyState !== WebSocket.OPEN) {
      teardown(1001, 'host closed');
      return;
    }
    hostPoolWs.send(data, { binary: true, compress: false }, (err) => {
      if (err) {
        teardown(1011, 'forward error');
        return;
      }
      resumeClientIfDrained();
    });
    if (!clientWs.isPaused && hostPoolWs.bufferedAmount >= BACKPRESSURE_HIGH_WATER) {
      clientWs.pause();
    }
  });

  hostPoolWs.on('message', (data, isBinary) => {
    if (closed) return;
    if (!isBinary) {
      teardown(1003, 'binary required');
      return;
    }
    if (clientWs.readyState !== WebSocket.OPEN) {
      teardown(1001, 'client closed');
      return;
    }
    clientWs.send(data, { binary: true, compress: false }, (err) => {
      if (err) {
        teardown(1011, 'forward error');
        return;
      }
      resumeHostIfDrained();
    });
    if (!hostPoolWs.isPaused && clientWs.bufferedAmount >= BACKPRESSURE_HIGH_WATER) {
      hostPoolWs.pause();
    }
  });

  clientWs.once('close', () => teardown(1000));
  hostPoolWs.once('close', () => teardown(1000));
  clientWs.once('error', () => teardown(1011));
  hostPoolWs.once('error', () => teardown(1011));

  if (clientWs.isPaused) clientWs.resume();
  if (hostPoolWs.isPaused) hostPoolWs.resume();
}

export async function startKikiRelayServer(options = {}) {
  const host = options.host ?? process.env.RELAY_HOST ?? '0.0.0.0';
  const requestedPort = Number(options.port ?? process.env.RELAY_PORT ?? process.env.PORT ?? 9440);
  const publicUrlRaw = options.publicUrl ?? process.env.RELAY_PUBLIC_URL ?? '';
  const inferredPath = publicUrlRaw ? (() => {
    try { return normalizeBasePath(new URL(publicUrlRaw).pathname); } catch { return ''; }
  })() : '';
  const basePath = normalizeBasePath(options.basePath ?? process.env.RELAY_BASE_PATH ?? inferredPath);
  const hostToken = (options.hostToken ?? process.env.RELAY_HOST_TOKEN ?? '').trim() || undefined;
  const label = (options.label ?? process.env.RELAY_NAME ?? '').trim() || undefined;
  const nodeId = (options.nodeId ?? process.env.RELAY_NODE_ID ?? 'node-local').trim() || 'node-local';
  const region = (options.region ?? process.env.RELAY_REGION ?? '').trim() || undefined;
  const verifyUrl = (options.verifyUrl ?? process.env.RELAY_VERIFY_URL ?? '').trim() || undefined;
  const trustProxy = Boolean(options.trustProxy ?? (process.env.RELAY_TRUST_PROXY === '1' || process.env.RELAY_TRUST_PROXY === 'true'));
  const trustedProxyHops = Math.max(1, Number(options.trustedProxyHops ?? process.env.RELAY_TRUSTED_PROXY_HOPS ?? 1) || 1);
  const requireTicketRaw = options.requireTicket ?? process.env.RELAY_REQUIRE_TICKET;
  const requireTicket = requireTicketRaw === undefined
    ? true
    : (requireTicketRaw !== false && requireTicketRaw !== '0' && String(requireTicketRaw).toLowerCase() !== 'false');
  const maxWarmPool = Number(options.maxWarmPool ?? 8);
  const maxStreamsPerHost = Number(options.maxStreamsPerHost ?? DEFAULT_MAX_STREAMS_PER_HOST);
  const maxPendingWaiters = Number(options.maxPendingWaiters ?? DEFAULT_MAX_PENDING_WAITERS);
  const maxGlobalStreams = Number(options.maxGlobalStreams ?? DEFAULT_MAX_GLOBAL_STREAMS);
  const maxStreamsPerIp = Number(options.maxStreamsPerIp ?? 32);
  const rateLimitPerMinute = Number(options.rateLimitPerMinute ?? 120);
  const maxHosts = Number(options.maxHosts ?? DEFAULT_MAX_HOSTS);
  const maxHostsPerIp = Number(options.maxHostsPerIp ?? DEFAULT_MAX_HOSTS_PER_IP);
  const maxPreRegisterConns = Number(options.maxPreRegisterConns ?? DEFAULT_MAX_PRE_REGISTER_CONNS);
  const maxPreRegPerIp = Math.max(1, Math.min(16, maxPreRegisterConns));
  const maxIpRateBuckets = Number(options.maxIpRateBuckets ?? DEFAULT_MAX_IP_RATE_BUCKETS);
  const registerTimeoutMs = Number(options.registerTimeoutMs ?? REGISTER_TIMEOUT_MS);
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  let probeDelayMs = Math.max(0, Number(options.probeDelayMs ?? 0) || 0);

  const rawSecret = (options.secret ?? process.env.RELAY_SERVER_SECRET ?? process.env.RELAY_SECRET ?? '').trim();
  const stateDir = (options.stateDir ?? process.env.RELAY_STATE_DIR ?? '').trim();
  const serverSecret = await loadOrCreateSecret(rawSecret, stateDir);

  const configuredOriginPath = publicUrlRaw ? (() => {
    try { return canonicalOriginPath(publicUrlRaw); } catch { return undefined; }
  })() : undefined;

  const rawAllowedOrigins = Array.isArray(options.allowedOrigins)
    ? options.allowedOrigins
    : String(process.env.RELAY_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const configuredOriginSet = new Set();
  if (configuredOriginPath) configuredOriginSet.add(configuredOriginPath);
  for (const rawAllowed of rawAllowedOrigins) {
    const normalized = normalizeOriginPath(rawAllowed);
    if (normalized) configuredOriginSet.add(normalized);
  }
  const configuredOrigins = [...configuredOriginSet];

  if (configuredOrigins.length === 0 && !isLoopbackBindHost(host)) {
    console.warn(`[kiki-relay] WARNING: RELAY_PUBLIC_URL is unset on non-loopback bind (${host}); host challenge origin falls back to request Host header. Set RELAY_PUBLIC_URL in production.`);
  }

  const hosts = new Map();
  const ipHosts = new Map();
  const ipPreRegister = new Map();
  let preRegisterActive = 0;
  let globalStreams = 0;
  const usedNonces = new Map();
  const ipStreams = new Map();
  const ipRateBuckets = new Map();

  const pruneNonces = (now) => {
    if (usedNonces.size === 0) return;
    for (const [key, exp] of usedNonces) {
      if (exp <= now) usedNonces.delete(key);
    }
    while (usedNonces.size > MAX_NONCE_CACHE) {
      const oldest = usedNonces.keys().next().value;
      if (oldest === undefined) break;
      usedNonces.delete(oldest);
    }
  };

  const pruneRateBuckets = (now) => {
    for (const [ip, bucket] of ipRateBuckets) {
      if (now - bucket.windowStart >= 60_000) {
        ipRateBuckets.delete(ip);
      }
    }
  };

  const ratePruneTimer = setInterval(() => {
    pruneRateBuckets(nowFn());
  }, RATE_BUCKET_PRUNE_INTERVAL_MS);
  ratePruneTimer.unref?.();

  const checkIpRate = (ip) => {
    const now = nowFn();
    let bucket = ipRateBuckets.get(ip);
    if (!bucket) {
      if (ipRateBuckets.size >= maxIpRateBuckets) {
        pruneRateBuckets(now);
        if (ipRateBuckets.size >= maxIpRateBuckets) return false;
      }
      ipRateBuckets.set(ip, { windowStart: now, count: 1 });
      return true;
    }
    if (now - bucket.windowStart >= 60_000) {
      bucket.windowStart = now;
      bucket.count = 1;
      return true;
    }
    if (bucket.count >= rateLimitPerMinute) return false;
    bucket.count += 1;
    return true;
  };

  const checkIpAdmission = (ip) => {
    const active = ipStreams.get(ip) ?? 0;
    if (active >= maxStreamsPerIp) return false;
    return checkIpRate(ip);
  };

  const matchRouteSuffix = (pathname) => {
    if (basePath !== '' && pathname.startsWith(`${basePath}/v1/`)) {
      return { suffix: pathname.slice(basePath.length), prefix: basePath };
    }
    if (pathname.startsWith('/v1/')) {
      return { suffix: pathname, prefix: '' };
    }
    return undefined;
  };

  const resolveAllowedOriginPaths = (req, prefix) => {
    // Strict origin binding when PublicURL or explicit allowedOrigins is configured.
    if (configuredOrigins.length > 0) {
      return [...configuredOrigins];
    }
    const set = new Set();
    const reqHost = String(req.headers.host ?? '').trim().toLowerCase();
    if (reqHost) {
      const strippedHost = reqHost.replace(/:(80|443)$/, '');
      const effectivePrefix = prefix || basePath;
      set.add(`${strippedHost}${effectivePrefix}`);
      if (prefix !== basePath) set.add(`${strippedHost}${prefix}`);
    }
    if (trustProxy && typeof req.headers['x-forwarded-host'] === 'string') {
      const parts = req.headers['x-forwarded-host'].split(',');
      const fwdHost = parts[parts.length - 1].trim().toLowerCase().replace(/:(80|443)$/, '');
      if (fwdHost) {
        set.add(`${fwdHost}${prefix || basePath}`);
        if (prefix !== basePath) set.add(`${fwdHost}${prefix}`);
      }
    }
    return [...set];
  };

  const controlWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: CONTROL_MAX_PAYLOAD,
    handleProtocols: (protocols) => (protocols.has(RELAY_WS_SUBPROTOCOL) ? RELAY_WS_SUBPROTOCOL : false),
  });

  const poolWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: STREAM_MAX_PAYLOAD,
    handleProtocols: (protocols) => (protocols.has(RELAY_WS_SUBPROTOCOL) ? RELAY_WS_SUBPROTOCOL : false),
  });

  const streamWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: STREAM_MAX_PAYLOAD,
    handleProtocols: (protocols) => (protocols.has(RELAY_WS_SUBPROTOCOL) ? RELAY_WS_SUBPROTOCOL : ''),
  });

  const popHealthyIdleSocket = (entry) => {
    while (entry.idlePool.length > 0) {
      const candidate = entry.idlePool.shift();
      candidate.cleanup?.();
      if (candidate.ws.readyState === WebSocket.OPEN && !candidate.ws._socket?.destroyed) {
        return candidate.ws;
      }
      try { candidate.ws.terminate(); } catch {}
    }
    return undefined;
  };

  const tryActivateIdleSocket = (clientWs, hostPoolWs, onFinished) => {
    if (hostPoolWs.readyState !== WebSocket.OPEN || hostPoolWs._socket?.destroyed) {
      try { hostPoolWs.terminate(); } catch {}
      return false;
    }
    try {
      hostPoolWs.send(JSON.stringify({ type: 'activate' }), { binary: false, compress: false });
    } catch {
      try { hostPoolWs.terminate(); } catch {}
      return false;
    }
    bridgeRelaySockets(clientWs, hostPoolWs, onFinished);
    return true;
  };

  const handoffPoolToClient = (entry, clientWs, hostPoolWs, onFinished) => {
    try {
      hostPoolWs.send(JSON.stringify({ type: 'activate' }), { binary: false, compress: false });
    } catch {
      clientWs.close(1011, 'pool activate failed');
      hostPoolWs.terminate();
      onFinished();
      return;
    }
    bridgeRelaySockets(clientWs, hostPoolWs, onFinished);
  };

  const closeHostEntry = (fp, entry, reason = 'host disconnected') => {
    if (hosts.get(fp) === entry) {
      hosts.delete(fp);
      const nextCount = (ipHosts.get(entry.clientIp) ?? 1) - 1;
      if (nextCount <= 0) ipHosts.delete(entry.clientIp);
      else ipHosts.set(entry.clientIp, nextCount);
    }
    clearInterval(entry.pingTimer);
    for (const item of entry.idlePool.splice(0)) {
      item.cleanup?.();
      item.ws.terminate();
    }
    for (const [, waiter] of entry.pendingTickets) {
      clearTimeout(waiter.timer);
      waiter.reject();
    }
    entry.pendingTickets.clear();
    for (const waiter of entry.fifoWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject();
    }
    try {
      if (entry.controlWs.readyState === WebSocket.OPEN) {
        entry.controlWs.close(1000, reason);
      } else {
        entry.controlWs.terminate();
      }
    } catch {
      entry.controlWs.terminate();
    }
  };

  controlWss.on('connection', (ws, req, allowedOriginPaths, clientIp, releasePreReg) => {
    const nonce = randomBytes(16).toString('hex');
    const challengeTs = nowFn();
    let registeredFp = null;

    const regTimer = setTimeout(() => {
      if (!registeredFp) ws.close(1008, 'register timeout');
    }, registerTimeoutMs);
    regTimer.unref?.();

    ws.send(JSON.stringify({ type: 'challenge', nonce, ts: challengeTs }));

    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        ws.close(1003, 'text required on control');
        return;
      }
      let msg;
      try {
        msg = JSON.parse(rawToBuffer(raw).toString('utf8'));
      } catch {
        ws.close(1008, 'invalid json');
        return;
      }

      if (!registeredFp) {
        if (msg?.type !== 'register' || typeof msg.spkiDer !== 'string' || typeof msg.signature !== 'string') {
          ws.close(1008, 'expected register');
          return;
        }
        if (Math.abs(nowFn() - challengeTs) > CHALLENGE_WINDOW_MS) {
          ws.close(1008, 'challenge expired');
          return;
        }
        let publicKey;
        let canonicalSpki;
        try {
          const spkiBuf = Buffer.from(msg.spkiDer, 'base64');
          publicKey = createPublicKey({ key: spkiBuf, format: 'der', type: 'spki' });
          if (publicKey.asymmetricKeyType !== 'ec') {
            ws.close(1008, 'ec key required');
            return;
          }
          canonicalSpki = publicKey.export({ type: 'spki', format: 'der' });
          if (!canonicalSpki.equals(spkiBuf)) {
            ws.close(1008, 'non-canonical spki');
            return;
          }
        } catch {
          ws.close(1008, 'invalid spki');
          return;
        }

        const fp = createHash('sha256').update(canonicalSpki).digest('hex');
        const sigBuf = Buffer.from(msg.signature, 'base64');
        const verified = allowedOriginPaths.some((originPath) => {
          const preimage = Buffer.from(`kiki-relay-host-v1:${originPath}:${fp}:${nonce}:${challengeTs}`, 'utf8');
          try {
            return verify('sha256', preimage, publicKey, sigBuf);
          } catch {
            return false;
          }
        });

        if (!verified) {
          ws.close(1008, 'invalid challenge signature');
          return;
        }

        const existing = hosts.get(fp);
        if (existing) {
          if (existing.clientIp !== clientIp && (ipHosts.get(clientIp) ?? 0) >= maxHostsPerIp) {
            ws.close(1013, 'host per-ip limit reached');
            return;
          }
          closeHostEntry(fp, existing, 'superseded');
        } else {
          if (hosts.size >= maxHosts) {
            ws.close(1013, 'max hosts limit reached');
            return;
          }
          if ((ipHosts.get(clientIp) ?? 0) >= maxHostsPerIp) {
            ws.close(1013, 'host per-ip limit reached');
            return;
          }
        }

        clearTimeout(regTimer);
        releasePreReg();
        registeredFp = fp;
        const capKey = deriveCapKey(serverSecret, fp);

        let awaitingPong = false;
        const pingTimer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (awaitingPong) {
            ws.terminate();
            return;
          }
          awaitingPong = true;
          try { ws.ping(); } catch { ws.terminate(); }
        }, HEARTBEAT_INTERVAL_MS);
        pingTimer.unref?.();

        ws.on('pong', () => { awaitingPong = false; });

        const initialEpoch = Number.isSafeInteger(msg.minGrantEpoch) && msg.minGrantEpoch > 0 ? msg.minGrantEpoch : 0;
        const entry = {
          fp,
          clientIp,
          capKey,
          controlWs: ws,
          pingTimer,
          minGrantEpoch: initialEpoch,
          revokedGrantIds: new Set(),
          activeStreams: 0,
          idlePool: [],
          pendingTickets: new Map(),
          fifoWaiters: [],
        };
        hosts.set(fp, entry);
        ipHosts.set(clientIp, (ipHosts.get(clientIp) ?? 0) + 1);

        ws.once('close', () => {
          clearTimeout(regTimer);
          closeHostEntry(fp, entry);
        });
        ws.once('error', () => {
          clearTimeout(regTimer);
          closeHostEntry(fp, entry);
        });

        ws.send(JSON.stringify({ type: 'registered', fp, capKey }));
        return;
      }

      const activeEntry = hosts.get(registeredFp);
      if (msg?.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: typeof msg.ts === 'number' ? msg.ts : nowFn() }));
      } else if (msg?.type === 'revoke_grants' && activeEntry) {
        const nextEpoch = Number(msg.minEpoch);
        if (Number.isSafeInteger(nextEpoch) && nextEpoch > activeEntry.minGrantEpoch) {
          activeEntry.minGrantEpoch = nextEpoch;
        }
        ws.send(JSON.stringify({ type: 'grants_revoked', minEpoch: activeEntry.minGrantEpoch }));
      } else if (msg?.type === 'revoke_grant' && activeEntry && typeof msg.grantId === 'string' && GRANT_ID_RE.test(msg.grantId)) {
        if (activeEntry.revokedGrantIds.size < MAX_REVOKED_GRANTS_PER_HOST) {
          activeEntry.revokedGrantIds.add(msg.grantId);
        }
        ws.send(JSON.stringify({ type: 'grant_revoked', grantId: msg.grantId }));
      }
    });

    ws.once('close', () => {
      clearTimeout(regTimer);
      releasePreReg();
    });
    ws.once('error', () => {
      clearTimeout(regTimer);
      releasePreReg();
    });
  });

  poolWss.on('connection', (poolWs, _req, fp, ticket) => {
    const entry = hosts.get(fp);
    if (!entry) {
      poolWs.close(1008, 'host not registered');
      return;
    }

    if (ticket && entry.pendingTickets.has(ticket)) {
      const waiter = entry.pendingTickets.get(ticket);
      entry.pendingTickets.delete(ticket);
      clearTimeout(waiter.timer);
      waiter.resolve(poolWs);
      return;
    }

    if (entry.fifoWaiters.length > 0) {
      const waiter = entry.fifoWaiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(poolWs);
      return;
    }

    while (entry.idlePool.length >= maxWarmPool) {
      const dropped = entry.idlePool.shift();
      if (dropped) {
        dropped.cleanup?.();
        dropped.ws.close(1000, 'pool full');
      }
    }

    let alive = true;
    const pingTimer = setInterval(() => {
      if (poolWs.readyState !== WebSocket.OPEN) return;
      if (!alive) {
        poolWs.terminate();
        return;
      }
      alive = false;
      try { poolWs.ping(); } catch { poolWs.terminate(); }
    }, HEARTBEAT_INTERVAL_MS);
    pingTimer.unref?.();

    const onPong = () => { alive = true; };
    poolWs.on('pong', onPong);

    const record = { ws: poolWs, pingTimer, cleanup: null };
    const removeIdle = () => {
      record.cleanup?.();
      const idx = entry.idlePool.indexOf(record);
      if (idx !== -1) entry.idlePool.splice(idx, 1);
    };
    const onUnexpectedIdleMessage = () => {
      removeIdle();
      try { poolWs.close(1002, 'unexpected data before activate'); } catch { poolWs.terminate(); }
    };
    record.cleanup = () => {
      clearInterval(pingTimer);
      poolWs.off('pong', onPong);
      poolWs.off('close', removeIdle);
      poolWs.off('error', removeIdle);
      poolWs.off('message', onUnexpectedIdleMessage);
      poolWs._socket?.off('end', removeIdle);
    };
    entry.idlePool.push(record);

    poolWs.once('close', removeIdle);
    poolWs.once('error', removeIdle);
    poolWs.once('message', onUnexpectedIdleMessage);
    poolWs._socket?.once('end', removeIdle);
  });

  streamWss.on('connection', (clientWs, _req, targetFp, clientIp, reservedEntry, releaseStreamSlot) => {
    clientWs.once('close', releaseStreamSlot);
    clientWs.once('error', releaseStreamSlot);

    const entry = hosts.get(targetFp);
    if (!entry || entry !== reservedEntry || entry.controlWs.readyState !== WebSocket.OPEN) {
      clientWs.close(1013, 'host offline');
      releaseStreamSlot();
      return;
    }

    while (entry.idlePool.length > 0) {
      const warmWs = popHealthyIdleSocket(entry);
      if (!warmWs) break;
      if (tryActivateIdleSocket(clientWs, warmWs, releaseStreamSlot)) {
        try {
          entry.controlWs.send(JSON.stringify({ type: 'replenish', need: 1 }));
        } catch {
          // Control socket errors are handled by controlWs lifecycle.
        }
        return;
      }
    }

    if (entry.fifoWaiters.length >= maxPendingWaiters) {
      clientWs.close(1013, 'host waiter limit reached');
      releaseStreamSlot();
      return;
    }

    clientWs.pause();
    const openTicket = randomBytes(16).toString('hex');
    let settled = false;
    const waiter = {
      timer: setTimeout(() => {
        if (settled) return;
        settled = true;
        entry.pendingTickets.delete(openTicket);
        const idx = entry.fifoWaiters.indexOf(waiter);
        if (idx !== -1) entry.fifoWaiters.splice(idx, 1);
        clientWs.close(1013, 'relay pool timeout');
        releaseStreamSlot();
      }, OPEN_POOL_TIMEOUT_MS),
      resolve: (poolWs) => {
        if (settled) {
          poolWs.terminate();
          return;
        }
        settled = true;
        entry.pendingTickets.delete(openTicket);
        const idx = entry.fifoWaiters.indexOf(waiter);
        if (idx !== -1) entry.fifoWaiters.splice(idx, 1);
        if (clientWs.readyState !== WebSocket.OPEN) {
          poolWs.terminate();
          releaseStreamSlot();
          return;
        }
        handoffPoolToClient(entry, clientWs, poolWs, releaseStreamSlot);
      },
      reject: () => {
        if (settled) return;
        settled = true;
        clientWs.close(1013, 'host disconnected');
        releaseStreamSlot();
      },
    };
    waiter.timer.unref?.();
    entry.pendingTickets.set(openTicket, waiter);
    entry.fifoWaiters.push(waiter);

    clientWs.once('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(waiter.timer);
      entry.pendingTickets.delete(openTicket);
      const idx = entry.fifoWaiters.indexOf(waiter);
      if (idx !== -1) entry.fifoWaiters.splice(idx, 1);
      releaseStreamSlot();
    });

    try {
      entry.controlWs.send(JSON.stringify({ type: 'open', ticket: openTicket }));
    } catch {
      clearTimeout(waiter.timer);
      waiter.reject();
    }
  });

  const verifyViaWebhook = async (targetFp, ticket) => {
    if (!verifyUrl) return false;
    try {
      const response = await fetch(verifyUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: targetFp, ticket }),
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) return false;
      const body = await response.json();
      return body?.ok === true;
    } catch {
      return false;
    }
  };

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const matched = matchRouteSuffix(parsedUrl.pathname);
    if (matched && (matched.suffix === '/v1/probe' || matched.suffix === '/v1/health')) {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const sendProbe = () => {
          const payload = JSON.stringify({
            ok: true,
            version: RELAY_PROTOCOL_VERSION,
            ts: Date.now(),
            impl: 'node',
            nodeId,
            ...(region ? { region } : {}),
            carriers: ['wss'],
            bbr: 'unknown',
            transitPeers: [],
          });
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(payload),
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*',
          });
          res.end(req.method === 'HEAD' ? undefined : payload);
        };
        if (probeDelayMs > 0) {
          setTimeout(sendProbe, probeDelayMs).unref?.();
        } else {
          sendProbe();
        }
        return;
      }
    }
    res.writeHead(404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const matched = matchRouteSuffix(parsedUrl.pathname);
    if (!matched) {
      rejectHttpUpgrade(socket, 404, 'unknown relay path');
      return;
    }

    if (matched.suffix === '/v1/host') {
      const offered = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim());
      if (!offered.includes(RELAY_WS_SUBPROTOCOL)) {
        rejectHttpUpgrade(socket, 400, 'kiki-relay-v1 subprotocol required');
        return;
      }
      if (!verifyBearerToken(req.headers.authorization, hostToken)) {
        rejectHttpUpgrade(socket, 401, 'invalid host token');
        return;
      }
      const clientIp = clientIpFromRequest(req, trustProxy, trustedProxyHops);
      if (!checkIpRate(clientIp)) {
        rejectHttpUpgrade(socket, 429, 'rate limit exceeded');
        return;
      }
      if (preRegisterActive >= maxPreRegisterConns || (ipPreRegister.get(clientIp) ?? 0) >= maxPreRegPerIp) {
        rejectHttpUpgrade(socket, 503, 'too many pending host registrations');
        return;
      }
      preRegisterActive += 1;
      ipPreRegister.set(clientIp, (ipPreRegister.get(clientIp) ?? 0) + 1);
      let preRegReleased = false;
      const releasePreReg = () => {
        if (preRegReleased) return;
        preRegReleased = true;
        preRegisterActive = Math.max(0, preRegisterActive - 1);
        const next = (ipPreRegister.get(clientIp) ?? 1) - 1;
        if (next <= 0) ipPreRegister.delete(clientIp);
        else ipPreRegister.set(clientIp, next);
      };
      const allowedOriginPaths = resolveAllowedOriginPaths(req, matched.prefix);
      try {
        controlWss.handleUpgrade(req, socket, head, (ws) => {
          controlWss.emit('connection', ws, req, allowedOriginPaths, clientIp, releasePreReg);
        });
      } catch {
        releasePreReg();
      }
      return;
    }

    if (matched.suffix === '/v1/pool') {
      const offered = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim());
      if (!offered.includes(RELAY_WS_SUBPROTOCOL)) {
        rejectHttpUpgrade(socket, 400, 'kiki-relay-v1 subprotocol required');
        return;
      }
      if (!verifyBearerToken(req.headers.authorization, hostToken)) {
        rejectHttpUpgrade(socket, 401, 'invalid host token');
        return;
      }
      const clientIp = clientIpFromRequest(req, trustProxy, trustedProxyHops);
      if (!checkIpRate(clientIp)) {
        rejectHttpUpgrade(socket, 429, 'rate limit exceeded');
        return;
      }
      const fp = (parsedUrl.searchParams.get('fp') ?? '').toLowerCase();
      const nonce = (parsedUrl.searchParams.get('nonce') ?? '').toLowerCase();
      const poolToken = parsedUrl.searchParams.get('poolToken') ?? '';
      const ticket = parsedUrl.searchParams.get('ticket') ?? '';
      if (!/^[a-f0-9]{64}$/.test(fp) || !/^[a-f0-9]{32,128}$/.test(nonce)) {
        rejectHttpUpgrade(socket, 400, 'invalid pool parameters');
        return;
      }
      const now = nowFn();
      pruneNonces(now);
      const nonceKey = `${fp}:${nonce}`;
      if (usedNonces.has(nonceKey)) {
        rejectHttpUpgrade(socket, 403, 'replayed pool nonce');
        return;
      }
      const capKey = deriveCapKey(serverSecret, fp);
      if (!verifyPoolToken(capKey, fp, nonce, ticket, poolToken)) {
        rejectHttpUpgrade(socket, 403, 'invalid pool token');
        return;
      }
      if (!hosts.has(fp)) {
        rejectHttpUpgrade(socket, 404, 'host not registered');
        return;
      }
      usedNonces.set(nonceKey, now + NONCE_REPLAY_TTL_MS);
      poolWss.handleUpgrade(req, socket, head, (ws) => {
        poolWss.emit('connection', ws, req, fp, ticket || undefined);
      });
      return;
    }

    if (matched.suffix === '/v1/stream') {
      const rawSubproto = req.headers['sec-websocket-protocol'];
      if (typeof rawSubproto === 'string' && rawSubproto.trim() !== '') {
        const offered = rawSubproto.split(',').map((s) => s.trim());
        if (!offered.includes(RELAY_WS_SUBPROTOCOL)) {
          rejectHttpUpgrade(socket, 400, 'unsupported subprotocol');
          return;
        }
      }
      const clientIp = clientIpFromRequest(req, trustProxy, trustedProxyHops);
      if (!checkIpAdmission(clientIp)) {
        rejectHttpUpgrade(socket, 429, 'rate limit exceeded');
        return;
      }
      const targetFp = (parsedUrl.searchParams.get('target') ?? '').toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(targetFp)) {
        rejectHttpUpgrade(socket, 400, 'invalid target fingerprint');
        return;
      }
      const rt = parsedUrl.searchParams.get('rt') ?? '';
      const capKey = deriveCapKey(serverSecret, targetFp);

      const proceedStreamUpgrade = () => {
        const entry = hosts.get(targetFp);
        if (!entry || entry.controlWs.readyState !== WebSocket.OPEN) {
          rejectHttpUpgrade(socket, 502, 'target host offline');
          return;
        }
        if (entry.activeStreams >= maxStreamsPerHost) {
          rejectHttpUpgrade(socket, 503, 'host stream limit reached');
          return;
        }
        if (entry.idlePool.length === 0 && entry.fifoWaiters.length >= maxPendingWaiters) {
          rejectHttpUpgrade(socket, 503, 'host pending waiter limit reached');
          return;
        }
        if (globalStreams >= maxGlobalStreams || (ipStreams.get(clientIp) ?? 0) >= maxStreamsPerIp) {
          rejectHttpUpgrade(socket, 503, 'stream capacity reached');
          return;
        }
        globalStreams += 1;
        ipStreams.set(clientIp, (ipStreams.get(clientIp) ?? 0) + 1);
        entry.activeStreams += 1;
        let released = false;
        const releaseStreamSlot = () => {
          if (released) return;
          released = true;
          globalStreams = Math.max(0, globalStreams - 1);
          const next = (ipStreams.get(clientIp) ?? 1) - 1;
          if (next <= 0) ipStreams.delete(clientIp);
          else ipStreams.set(clientIp, next);
          entry.activeStreams = Math.max(0, entry.activeStreams - 1);
        };
        try {
          streamWss.handleUpgrade(req, socket, head, (ws) => {
            streamWss.emit('connection', ws, req, targetFp, clientIp, entry, releaseStreamSlot);
          });
        } catch {
          releaseStreamSlot();
        }
      };

      if (!requireTicket) {
        proceedStreamUpgrade();
        return;
      }

      const hostEntryForPolicy = hosts.get(targetFp);
      const ticketPolicy = hostEntryForPolicy
        ? { minGrantEpoch: hostEntryForPolicy.minGrantEpoch, revokedGrantIds: hostEntryForPolicy.revokedGrantIds }
        : {};
      if (verifyStreamTicket(capKey, targetFp, rt, Math.floor(nowFn() / 1000), ticketPolicy)) {
        proceedStreamUpgrade();
        return;
      }

      if (verifyUrl && rt) {
        void verifyViaWebhook(targetFp, rt).then((allowed) => {
          if (!allowed) {
            rejectHttpUpgrade(socket, 403, 'invalid relay ticket');
            return;
          }
          proceedStreamUpgrade();
        });
        return;
      }

      rejectHttpUpgrade(socket, 403, 'invalid or missing relay ticket');
      return;
    }

    rejectHttpUpgrade(socket, 404, 'unknown relay endpoint');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : requestedPort;
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const effectivePublicUrl = publicUrlRaw || `ws://${displayHost}:${actualPort}${basePath}`;
  const shareUri = formatShareUri({
    publicUrl: effectivePublicUrl,
    label,
    token: hostToken,
  });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(ratePruneTimer);
    for (const [fp, entry] of [...hosts.entries()]) {
      try {
        if (entry.controlWs.readyState === WebSocket.OPEN) {
          entry.controlWs.send(JSON.stringify({ type: 'restarting', reconnectInMs: 1000 }));
        }
      } catch {
        // Ignore best-effort restart advisory failure.
      }
      closeHostEntry(fp, entry, 'server stopping');
    }
    for (const ws of streamWss.clients) ws.terminate();
    for (const ws of poolWss.clients) ws.terminate();
    for (const ws of controlWss.clients) ws.terminate();
    controlWss.close();
    poolWss.close();
    streamWss.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return {
    server,
    host,
    port: actualPort,
    basePath,
    publicUrl: effectivePublicUrl,
    shareUri,
    stats: () => ({
      registeredHosts: hosts.size,
      warmSockets: [...hosts.values()].reduce(
        (acc, e) => acc + e.idlePool.filter((item) => item.ws.readyState === WebSocket.OPEN && !item.ws._socket?.destroyed).length,
        0,
      ),
      activeClientStreams: globalStreams,
      pendingWaiters: [...hosts.values()].reduce((acc, e) => acc + e.fifoWaiters.length, 0),
      rateBucketCount: ipRateBuckets.size,
    }),
    setProbeDelayMs: (ms) => {
      probeDelayMs = Math.max(0, Number(ms) || 0);
    },
    stop,
  };
}

async function runCli() {
  const { values } = parseArgs({
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      'base-path': { type: 'string' },
      'public-url': { type: 'string' },
      'allowed-origin': { type: 'string', multiple: true },
      name: { type: 'string' },
      token: { type: 'string' },
      secret: { type: 'string' },
      'state-dir': { type: 'string' },
      'verify-url': { type: 'string' },
      'trust-proxy': { type: 'boolean' },
      'trusted-proxy-hops': { type: 'string' },
      'no-ticket': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  });

  if (values.help) {
    process.stdout.write(
      'kiki-relay-server — Zero-knowledge E2E TLS-pinned WebSocket relay for Kiki\n\n' +
      'Usage:\n' +
      '  node server/kiki-relay-server.mjs [options]\n\n' +
      'Options:\n' +
      '  --host <addr>         Bind address (default: RELAY_HOST or 0.0.0.0)\n' +
      '  --port <port>         Listen port (default: RELAY_PORT or 9440)\n' +
      '  --base-path <path>    URL prefix, e.g. /kiki-relay (default: RELAY_BASE_PATH)\n' +
      '  --public-url <url>    External URL, e.g. wss://relay.example.com/kiki-relay\n' +
      '  --name <label>        Display name embedded in printed kiki-relay:// link\n' +
      '  --token <secret>      Require Bearer token for Host registration (RELAY_HOST_TOKEN)\n' +
      '  --secret <secret>     Stateless HMAC root secret (RELAY_SECRET)\n' +
      '  --verify-url <url>    Optional ticket verification webhook (RELAY_VERIFY_URL)\n' +
      '  --trust-proxy         Trust X-Forwarded-For / X-Forwarded-Host headers\n' +
      '  --no-ticket           Allow unticketed /v1/stream connections (testing only)\n',
    );
    return;
  }

  const instance = await startKikiRelayServer({
    host: values.host,
    port: values.port ? Number(values.port) : undefined,
    basePath: values['base-path'],
    publicUrl: values['public-url'],
    allowedOrigins: values['allowed-origin'],
    label: values.name,
    hostToken: values.token,
    secret: values.secret,
    stateDir: values['state-dir'],
    verifyUrl: values['verify-url'],
    trustProxy: values['trust-proxy'],
    trustedProxyHops: values['trusted-proxy-hops'] ? Number(values['trusted-proxy-hops']) : undefined,
    requireTicket: values['no-ticket'] ? false : undefined,
  });

  process.stdout.write(
    `[kiki-relay] listening on http://${instance.host}:${instance.port}${instance.basePath || '/'}\n` +
    `[kiki-relay] paste into Kiki Settings -> External Connections:\n  ${instance.shareUri}\n`,
  );

  const shutdown = () => {
    void instance.stop().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err) => {
    process.stderr.write(`[kiki-relay] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
