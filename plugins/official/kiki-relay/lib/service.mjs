import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { startKikiRelayServer } from '../server/kiki-relay-server.mjs';

const INSTANCE_STALE_MS = 45_000;

function isLoopbackOrPrivateHost(hostname) {
  const bare = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (
    bare === 'localhost' ||
    bare === '::1' ||
    bare.startsWith('fe80:') ||
    bare.endsWith('.local') ||
    bare.endsWith('.ts.net')
  ) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (!m) return false;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return false;
  const [a, b] = parts;
  return (
    a === 127 ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254)
  );
}

export function shellQuote(value) {
  return `'${String(value ?? '').replaceAll("'", "'\\''")}'`;
}

function sanitizePublicHost(raw) {
  const trimmed = String(raw ?? '').trim().toLowerCase();
  if (!trimmed) return 'relay.example.com';
  const stripped = trimmed.replace(/^https?:\/\/|^wss?:\/\//, '').split(/[/?#]/, 1)[0] ?? '';
  const hostOnly = stripped.startsWith('[')
    ? stripped.slice(0, stripped.indexOf(']') + 1)
    : stripped.split(':', 1)[0];
  if (/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(hostOnly) || /^\[[0-9a-f:]+\]$/.test(hostOnly)) {
    return hostOnly;
  }
  return 'relay.example.com';
}

function sanitizeBasePath(raw) {
  const trimmed = String(raw ?? '').trim();
  if (trimmed === '' || trimmed === '/') return '';
  const cleaned = trimmed.replace(/^\/+|\/+$/g, '');
  if (!cleaned || !/^[A-Za-z0-9/_-]+$/.test(cleaned) || cleaned.includes('..')) {
    return '/kiki-relay';
  }
  return `/${cleaned}`;
}

function sanitizeSafeToken(raw, fallback) {
  const trimmed = String(raw ?? '').trim();
  if (trimmed && /^[A-Za-z0-9._-]{1,64}$/.test(trimmed)) return trimmed;
  return fallback;
}

export function isValidRelaySubscriptionUrl(raw) {
  try {
    const parsed = new URL(String(raw ?? '').trim());
    if (parsed.username || parsed.password || parsed.hash || !parsed.hostname) return false;
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:') return isLoopbackOrPrivateHost(parsed.hostname);
    return false;
  } catch {
    return false;
  }
}

export function normalizeRelayBaseUrl(raw, options = {}) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return undefined;
  let candidate = trimmed;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    const firstSegment = candidate.split(/[/?#]/, 1)[0] ?? '';
    const hostPart = firstSegment.startsWith('[')
      ? firstSegment.slice(0, firstSegment.indexOf(']') + 1)
      : (firstSegment.split(':', 1)[0] ?? '');
    candidate = `${isLoopbackOrPrivateHost(hostPart) ? 'ws' : 'wss'}://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    let protocol = parsed.protocol.toLowerCase();
    if (protocol === 'https:') protocol = 'wss:';
    else if (protocol === 'http:') protocol = 'ws:';
    if (protocol !== 'wss:' && protocol !== 'ws:') return undefined;
    if (parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.hostname) {
      return undefined;
    }
    const allowInsecure = Boolean(options.allowInsecureWs) || isLoopbackOrPrivateHost(parsed.hostname);
    if (protocol === 'ws:' && !allowInsecure) return undefined;
    let pathname = parsed.pathname
      .replace(/\/v1\/(?:host|probe|health|stream|pool|transit|mux|connect(?:\/[^/]*)?)\/?$/i, '')
      .replace(/\/+$/, '');
    if (pathname === '/') pathname = '';
    const defaultPort =
      (protocol === 'wss:' && parsed.port === '443') ||
      (protocol === 'ws:' && parsed.port === '80');
    const host = defaultPort ? parsed.hostname.toLowerCase() : parsed.host.toLowerCase();
    return `${protocol}//${host}${pathname}`;
  } catch {
    return undefined;
  }
}

export function parseRelayShareUri(raw) {
  const text = String(raw ?? '').trim();
  if (!/^kiki-relay:\/\//i.test(text)) return undefined;
  try {
    const parsed = new URL(`https://${text.slice('kiki-relay://'.length)}`);
    if (parsed.username || parsed.password || parsed.hash || !parsed.hostname) return undefined;
    const insecureParam = parsed.searchParams.get('insecure');
    const insecure = insecureParam === '1' || insecureParam?.toLowerCase() === 'true';
    const roleRaw = parsed.searchParams.get('role');
    let role = 'auto';
    if (roleRaw) {
      if (roleRaw === 'backup' || roleRaw === 'backup-only') role = 'backup-only';
      else if (roleRaw === 'auto') role = 'auto';
      else return undefined;
    }
    const label = parsed.searchParams.get('name')?.trim() || undefined;
    const token = parsed.searchParams.get('token')?.trim() || undefined;
    const url = normalizeRelayBaseUrl(`${insecure ? 'ws' : 'wss'}://${parsed.host}${parsed.pathname}`);
    if (!url) return undefined;
    return { url, ...(label ? { label } : {}), ...(token ? { token } : {}), role, insecure };
  } catch {
    return undefined;
  }
}

export function generateRelayDeployGuide(options = {}) {
  const publicHost = sanitizePublicHost(options.publicHost ?? 'relay.example.com');
  const basePath = sanitizeBasePath(options.basePath ?? '/kiki-relay');
  const port = Number.isInteger(options.port) && options.port >= 1 && options.port <= 65535 ? options.port : 9440;
  const stunPort = Number.isInteger(options.stunPort) && options.stunPort >= 0 && options.stunPort <= 65535
    ? options.stunPort
    : 3478;
  const region = sanitizeSafeToken(options.region ?? 'SG', 'SG');
  const nodeId = sanitizeSafeToken(options.nodeId ?? `${region.toLowerCase()}-1`, 'edge-1');
  const proxyTarget = ['nginx', 'caddy', 'openresty', 'cloudflare'].includes(options.proxyTarget)
    ? options.proxyTarget
    : 'caddy';
  const publicUrl = `wss://${publicHost}${basePath}`;
  const basePathFlag = basePath === '' ? '' : ` --base-path ${shellQuote(basePath)}`;

  const systemdCommand = [
    '# 1. Build static Linux Go binary (or copy prebuilt kiki-relay to /usr/local/bin/kiki-relay)',
    'CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -C go-relay -trimpath -ldflags="-s -w" -o /usr/local/bin/kiki-relay ./cmd/kiki-relay',
    '',
    '# 2. Optional: verify or enable kernel BBR (kiki-relay sets TCP_CONGESTION=bbr per socket automatically)',
    'sysctl net.ipv4.tcp_available_congestion_control',
    '# If bbr is absent: sudo modprobe tcp_bbr && echo "net.core.default_qdisc=fq" | sudo tee -a /etc/sysctl.d/99-kiki-relay.conf && echo "net.ipv4.tcp_congestion_control=bbr" | sudo tee -a /etc/sysctl.d/99-kiki-relay.conf && sudo sysctl --system',
    '',
    '# 3. Write host token to root-only 0600 env file & create systemd unit (StateDirectory creates /var/lib/kiki-relay for DynamicUser)',
    'printf "RELAY_HOST_TOKEN=%s\\n" "$(openssl rand -hex 24)" | sudo install -m 0600 /dev/stdin /etc/kiki-relay.env',
    'sudo tee /etc/systemd/system/kiki-relay.service >/dev/null <<EOF',
    '[Unit]',
    'Description=Kiki Encrypted Relay v2',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    'DynamicUser=yes',
    'StateDirectory=kiki-relay',
    'StateDirectoryMode=0700',
    'Environment=GOMEMLIMIT=28MiB',
    'Environment=GOGC=50',
    'EnvironmentFile=/etc/kiki-relay.env',
    `ExecStart=/usr/local/bin/kiki-relay --host 127.0.0.1 --port ${port} --stun-port ${stunPort}${basePathFlag} --public-url ${shellQuote(publicUrl)} --node-id ${shellQuote(nodeId)} --region ${shellQuote(region)} --state-dir /var/lib/kiki-relay --trust-proxy`,
    'Restart=always',
    'RestartSec=2',
    'LimitNOFILE=65536',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    'EOF',
    'sudo systemctl daemon-reload && sudo systemctl enable --now kiki-relay',
    'journalctl -u kiki-relay -n 20 --no-pager',
  ].join('\n');

  const dockerCommand = [
    'export RELAY_HOST_TOKEN="$(openssl rand -hex 24)" && \\',
    'docker build -f server/Dockerfile -t kiki-relay:local . && \\',
    'docker run -d --name kiki-relay --restart unless-stopped \\',
    `  -p 127.0.0.1:${port}:${port} \\`,
    ...(stunPort > 0 ? [`  -p ${stunPort}:${stunPort}/udp \\`] : []),
    '  -v kiki-relay-state:/var/lib/kiki-relay \\',
    '  -e GOMEMLIMIT=28MiB \\',
    '  -e GOGC=50 \\',
    `  -e RELAY_PORT=${shellQuote(port)} \\`,
    `  -e RELAY_STUN_PORT=${shellQuote(stunPort)} \\`,
    ...(basePath === '' ? [] : [`  -e RELAY_BASE_PATH=${shellQuote(basePath)} \\`]),
    `  -e RELAY_PUBLIC_URL=${shellQuote(publicUrl)} \\`,
    `  -e RELAY_NODE_ID=${shellQuote(nodeId)} \\`,
    `  -e RELAY_REGION=${shellQuote(region)} \\`,
    '  -e RELAY_STATE_DIR=/var/lib/kiki-relay \\',
    '  -e RELAY_TRUST_PROXY=1 \\',
    '  -e RELAY_HOST_TOKEN="${RELAY_HOST_TOKEN:?Set RELAY_HOST_TOKEN}" \\',
    '  kiki-relay:local',
  ].join('\n');

  const dockerComposeYaml = [
    'services:',
    '  kiki-relay:',
    '    build:',
    '      context: .',
    '      dockerfile: server/Dockerfile',
    '    restart: unless-stopped',
    '    ports:',
    `      - "127.0.0.1:${port}:${port}"`,
    ...(stunPort > 0 ? [`      - "${stunPort}:${stunPort}/udp"`] : []),
    '    volumes:',
    '      - kiki_relay_state:/var/lib/kiki-relay',
    '    environment:',
    '      GOMEMLIMIT: "28MiB"',
    '      GOGC: "50"',
    `      RELAY_PORT: "${port}"`,
    `      RELAY_STUN_PORT: "${stunPort}"`,
    ...(basePath === '' ? [] : [`      RELAY_BASE_PATH: "${basePath}"`]),
    `      RELAY_PUBLIC_URL: "${publicUrl}"`,
    `      RELAY_NODE_ID: "${nodeId}"`,
    `      RELAY_REGION: "${region}"`,
    '      RELAY_STATE_DIR: "/var/lib/kiki-relay"',
    '      RELAY_HOST_TOKEN: "${RELAY_HOST_TOKEN:?Set RELAY_HOST_TOKEN}"',
    '      RELAY_TRUST_PROXY: "1"',
    '',
    'volumes:',
    '  kiki_relay_state:',
  ].join('\n');

  const railwayGuide = [
    '# Railway (Europe West / US / Singapore) — binds $PORT automatically, HTTP/WSS only (STUN disabled)',
    '# 1. Create a Railway service from plugins/official/kiki-relay using server/Dockerfile',
    '# 2. Set Environment Variables (keeps grant tickets valid across redeploys):',
    `RELAY_PUBLIC_URL=${publicUrl}`,
    ...(basePath === '' ? [] : [`RELAY_BASE_PATH=${basePath}`]),
    `RELAY_NODE_ID=${nodeId}`,
    `RELAY_REGION=${region}`,
    'RELAY_STUN_PORT=0',
    'RELAY_TRUST_PROXY=1',
    'GOMEMLIMIT=28MiB',
    'GOGC=50',
    'RELAY_HOST_TOKEN=<openssl rand -hex 24>',
    'RELAY_SERVER_SECRET=<openssl rand -hex 32>',
    '# 3. Expose public domain on Railway -> paste kiki-relay://<domain>/?token=<RELAY_HOST_TOKEN> into Kiki',
  ].join('\n');

  const directTlsCommand = [
    '# Direct edge :443 mode without reverse proxy (provide Let\'s Encrypt / ACME PEM cert & key)',
    'export RELAY_HOST_TOKEN="$(openssl rand -hex 24)" && \\',
    `GOMEMLIMIT=28MiB GOGC=50 kiki-relay --host 0.0.0.0 --port 443 --stun-port ${stunPort}${basePathFlag} \\`,
    `  --public-url ${shellQuote(publicUrl)} --node-id ${shellQuote(nodeId)} --region ${shellQuote(region)} \\`,
    '  --state-dir /var/lib/kiki-relay --tls-cert /etc/ssl/kiki-relay/fullchain.pem --tls-key /etc/ssl/kiki-relay/privkey.pem',
  ].join('\n');

  const npxCommand =
    'export RELAY_HOST_TOKEN="$(openssl rand -hex 24)" RELAY_SECRET="$(openssl rand -hex 32)" && ' +
    `node server/kiki-relay-server.mjs --host 127.0.0.1 --port ${port}${basePathFlag} --public-url ${shellQuote(publicUrl)}`;

  const locationPath = basePath === '' ? '/v1' : basePath;
  let proxySnippet;
  if (proxyTarget === 'caddy') {
    proxySnippet =
      basePath === ''
        ? [
            `${publicHost} {`,
            `  reverse_proxy 127.0.0.1:${port} {`,
            '    flush_interval -1',
            '  }',
            '}',
          ].join('\n')
        : [
            `${publicHost} {`,
            `  handle ${basePath}* {`,
            `    reverse_proxy 127.0.0.1:${port} {`,
            '      flush_interval -1',
            '    }',
            '  }',
            '}',
          ].join('\n');
  } else if (proxyTarget === 'cloudflare') {
    proxySnippet = [
      'tunnel: <YOUR_TUNNEL_UUID>',
      'ingress:',
      `  - hostname: ${publicHost}`,
      ...(basePath === '' ? [] : [`    path: ^${basePath}(/.*)?$`]),
      `    service: http://127.0.0.1:${port}`,
      '    originRequest:',
      '      noHappyEyeballs: true',
      '      keepAliveTimeout: 300s',
      '  - service: http_status:404',
    ].join('\n');
  } else {
    proxySnippet = [
      `location ${locationPath}/ {`,
      `    proxy_pass http://127.0.0.1:${port};`,
      '    proxy_http_version 1.1;',
      '    proxy_set_header Upgrade $http_upgrade;',
      '    proxy_set_header Connection "upgrade";',
      '    proxy_set_header Host $host;',
      '    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
      '    proxy_set_header X-Forwarded-Proto $scheme;',
      '    proxy_read_timeout 3600s;',
      '    proxy_send_timeout 3600s;',
      '    proxy_buffering off;',
      '}',
    ].join('\n');
  }

  return {
    publicHost,
    basePath,
    port,
    stunPort,
    nodeId,
    region,
    proxyTarget,
    systemdCommand,
    dockerCommand,
    dockerComposeYaml,
    railwayGuide,
    directTlsCommand,
    npxCommand,
    proxySnippet,
  };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function deriveKikiHomeFromDataDir(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) return undefined;
  const resolved = path.resolve(dataDir);
  const parent = path.dirname(resolved);
  const grandParent = path.dirname(parent);
  if (path.basename(parent) === 'data' && path.basename(grandParent) === 'plugins') {
    return path.dirname(grandParent);
  }
  return resolved;
}

function formatHttpHost(host) {
  const clean = String(host ?? '127.0.0.1').trim();
  if (!clean || clean === '0.0.0.0') return '127.0.0.1';
  if (clean === '::') return '[::1]';
  if (clean.includes(':') && !clean.startsWith('[')) return `[${clean}]`;
  return clean;
}

async function discoverLiveKapOrigin(kikiHome, nowMs = Date.now()) {
  if (!kikiHome) return undefined;
  const instancesDir = path.join(kikiHome, 'server', 'instances');
  let names;
  try {
    names = await readdir(instancesDir);
  } catch {
    return undefined;
  }
  const live = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(await readFile(path.join(instancesDir, name), 'utf8'));
      if (
        Number.isInteger(parsed?.pid) &&
        Number.isInteger(parsed?.port) &&
        parsed.port > 0 &&
        typeof parsed?.heartbeat_at === 'number' &&
        nowMs - parsed.heartbeat_at <= INSTANCE_STALE_MS &&
        pidAlive(parsed.pid)
      ) {
        live.push(parsed);
      }
    } catch {
      continue;
    }
  }
  live.sort((a, b) => b.heartbeat_at - a.heartbeat_at);
  const chosen = live[0];
  if (!chosen) return undefined;
  return `http://${formatHttpHost(chosen.host)}:${chosen.port}`;
}

async function readLocalOwnerToken(kikiHome) {
  if (!kikiHome) return undefined;
  try {
    const token = (await readFile(path.join(kikiHome, 'server.local-owner'), 'utf8')).trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

export class RelayPluginService {
  constructor(options = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.startServerFn = options.startServerFn ?? startKikiRelayServer;
    this.explicitHomeDir = options.homeDir;
    this.explicitKapOrigin = options.kapOrigin;
    this.explicitOwnerToken = options.ownerToken;
    this.nowFn = options.nowFn ?? Date.now;
    this.context = null;
    this.settings = {};
    this.localServer = { state: 'stopped' };
    this.serverHandle = null;
    this.lastAuthoritative = null;
    this.lastAuthoritativeAt = 0;
  }

  resolveKikiHome() {
    return (
      this.explicitHomeDir ||
      this.context?.kikiHome ||
      deriveKikiHomeFromDataDir(this.context?.dataDir) ||
      process.env.KIKI_HOME ||
      process.env.KIMI_CODE_HOME ||
      undefined
    );
  }

  async resolveKapConnection() {
    const kikiHome = this.resolveKikiHome();
    const rawOrigin =
      this.explicitKapOrigin ||
      this.context?.serverOrigin ||
      process.env.KIKI_SERVER_URL ||
      (await discoverLiveKapOrigin(kikiHome, this.nowFn()));
    const ownerToken =
      this.explicitOwnerToken ||
      this.context?.localOwnerToken ||
      process.env.KIKI_LOCAL_OWNER_TOKEN ||
      (await readLocalOwnerToken(kikiHome));

    if (!rawOrigin || !ownerToken) {
      throw new Error(
        'Kiki server is not running; start Kiki desktop or web to manage encrypted relay nodes.',
      );
    }
    return {
      origin: String(rawOrigin).replace(/\/+$/, ''),
      ownerToken: String(ownerToken).trim(),
    };
  }

  async requestKap(method, subPath = '', body = undefined, { timeoutMs = 10_000 } = {}) {
    const { origin, ownerToken } = await this.resolveKapConnection();
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${ownerToken}`,
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const res = await this.fetchFn(`${origin}/api/remote-connections/relays${subPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    if (!res.ok || !payload || payload.code !== 0) {
      const err = new Error(payload?.msg || `Relay API error (HTTP ${res.status})`);
      err.httpStatus = res.status;
      throw err;
    }
    return payload.data;
  }

  recordAuthoritative(remoteStatus) {
    if (remoteStatus && typeof remoteStatus === 'object' && Array.isArray(remoteStatus.nodes)) {
      this.lastAuthoritative = remoteStatus;
      this.lastAuthoritativeAt = this.nowFn();
    }
    return this.withLocalServer(remoteStatus);
  }

  lastAuthoritativeSnapshot() {
    return this.lastAuthoritative ? this.withLocalServer(this.lastAuthoritative) : null;
  }

  withLocalServer(remoteStatus) {
    return {
      ...remoteStatus,
      localServer: { ...this.localServer },
    };
  }

  async peekStatus({ maxAgeMs = 5_000, timeoutMs = 2_500 } = {}) {
    const now = this.nowFn();
    if (this.lastAuthoritative !== null && now - this.lastAuthoritativeAt <= maxAgeMs) {
      return this.withLocalServer(this.lastAuthoritative);
    }
    try {
      const remote = await this.requestKap('GET', '', undefined, { timeoutMs });
      return this.recordAuthoritative(remote);
    } catch {
      // Never overwrite KAP's canonical snapshot on transient read errors.
      return this.lastAuthoritative ? this.withLocalServer(this.lastAuthoritative) : null;
    }
  }

  async tryStatus() {
    try {
      return await this.status();
    } catch {
      if (this.lastAuthoritative !== null) {
        return this.withLocalServer(this.lastAuthoritative);
      }
      return {
        schemaVersion: 1,
        inboundEnabled: false,
        standbyNodeIds: [],
        nodes: [],
        subscriptions: [],
        localServer: { ...this.localServer },
      };
    }
  }

  async activate(context = {}) {
    this.context = context;
    this.settings = { ...(context.settings ?? {}) };
    if (this.settings.localServerEnabled === true && !this.serverHandle) {
      await this.startLocalServer().catch((err) => {
        this.localServer = {
          state: 'error',
          error: err instanceof Error ? err.message : String(err),
        };
      });
    }
    return this.tryStatus();
  }

  async deactivate() {
    if (this.serverHandle) {
      const handle = this.serverHandle;
      this.serverHandle = null;
      await handle.stop().catch(() => {});
    }
    this.localServer = { state: 'stopped' };
  }

  async status() {
    const remote = await this.requestKap('GET', '');
    return this.recordAuthoritative(remote);
  }

  async probe(url) {
    const normalized = normalizeRelayBaseUrl(url);
    if (!normalized) {
      return { ok: false, url: String(url ?? ''), error: 'Invalid or insecure relay URL' };
    }
    return this.requestKap('POST', '/probe', { url: normalized });
  }

  async probeAll() {
    const current = await this.status();
    const enabled = (current.nodes ?? []).filter((n) => n.enabled);
    await Promise.allSettled(enabled.map((n) => this.probe(n.url)));
    return this.status();
  }

  async reconnectNode(id) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Relay node id is required');
    const cleanId = id.trim();
    try {
      const remote = await this.requestKap('POST', `/nodes/${encodeURIComponent(cleanId)}/reconnect`);
      return this.recordAuthoritative(remote);
    } catch (err) {
      if (err?.httpStatus === 404 || err?.httpStatus === 405) {
        const current = await this.status();
        const target = (current.nodes ?? []).find((n) => n.id === cleanId);
        if (target?.url) {
          await this.probe(target.url).catch(() => {});
        }
        return this.status();
      }
      throw err;
    }
  }

  async setPolicy(patch = {}) {
    const clean = {};
    if (patch.preferredNodeId === null || typeof patch.preferredNodeId === 'string') {
      clean.preferredNodeId = patch.preferredNodeId === '' ? null : patch.preferredNodeId;
    }
    if (typeof patch.relayTcpWssOnly === 'boolean') {
      clean.relayTcpWssOnly = patch.relayTcpWssOnly;
    }
    if (typeof patch.p2pEnabled === 'boolean') {
      clean.p2pEnabled = patch.p2pEnabled;
    }
    if (Object.keys(clean).length === 0) {
      return this.status();
    }
    const remote = await this.requestKap('PATCH', '/policy', clean);
    return this.recordAuthoritative(remote);
  }

  async addNode(input = {}) {
    if (typeof input.uri === 'string') {
      const trimmed = input.uri.trim();
      const parsed = /^kiki-relay:\/\//i.test(trimmed)
        ? parseRelayShareUri(trimmed)
        : normalizeRelayBaseUrl(trimmed);
      if (!parsed) throw new Error('Invalid or insecure relay share URI');
      const payload = {
        uri: trimmed,
        ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
      };
      return this.recordAuthoritative(await this.requestKap('POST', '/nodes', payload));
    }
    const normalized = normalizeRelayBaseUrl(input.url);
    if (!normalized) throw new Error('Invalid or insecure relay node URL');
    const payload = {
      url: normalized,
      ...(typeof input.id === 'string' && input.id.trim() ? { id: input.id.trim() } : {}),
      ...(typeof input.label === 'string' && input.label.trim() ? { label: input.label.trim() } : {}),
      ...(typeof input.token === 'string' && input.token.trim() ? { token: input.token.trim() } : {}),
      ...(input.role === 'auto' || input.role === 'backup-only' ? { role: input.role } : {}),
      ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
    };
    return this.recordAuthoritative(await this.requestKap('POST', '/nodes', payload));
  }

  async updateNode(id, patch = {}) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Relay node id is required');
    const cleanPatch = {};
    if (patch.label === null || typeof patch.label === 'string') cleanPatch.label = patch.label;
    if (typeof patch.url === 'string') {
      const normalized = normalizeRelayBaseUrl(patch.url);
      if (!normalized) throw new Error('Invalid or insecure relay URL');
      cleanPatch.url = normalized;
    }
    if (patch.token === null || typeof patch.token === 'string') cleanPatch.token = patch.token;
    if (patch.role === 'auto' || patch.role === 'backup-only') cleanPatch.role = patch.role;
    if (typeof patch.enabled === 'boolean') cleanPatch.enabled = patch.enabled;
    return this.recordAuthoritative(
      await this.requestKap('PATCH', `/nodes/${encodeURIComponent(id.trim())}`, cleanPatch),
    );
  }

  async removeNode(id) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Relay node id is required');
    return this.recordAuthoritative(
      await this.requestKap('DELETE', `/nodes/${encodeURIComponent(id.trim())}`),
    );
  }

  async addSubscription(input = {}) {
    const rawUrl = String(input.url ?? '').trim();
    if (!isValidRelaySubscriptionUrl(rawUrl)) {
      throw new Error('Relay subscription URL must use HTTPS');
    }
    const payload = {
      url: new URL(rawUrl).toString(),
      ...(typeof input.label === 'string' && input.label.trim() ? { label: input.label.trim() } : {}),
      ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
    };
    return this.recordAuthoritative(await this.requestKap('POST', '/subscriptions', payload));
  }

  async refreshSubscription(id) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Relay subscription id is required');
    return this.recordAuthoritative(
      await this.requestKap('POST', `/subscriptions/${encodeURIComponent(id.trim())}/refresh`),
    );
  }

  async removeSubscription(id) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Relay subscription id is required');
    return this.recordAuthoritative(
      await this.requestKap('DELETE', `/subscriptions/${encodeURIComponent(id.trim())}`),
    );
  }

  async configure(values = {}) {
    const patch = {};
    for (const key of ['localServerEnabled', 'localServerPort', 'localServerBasePath', 'localServerPublicUrl', 'localServerToken']) {
      if (key in values) {
        if (values[key] === null) {
          delete this.settings[key];
          patch[key] = null;
        } else if (values[key] !== undefined) {
          this.settings[key] = values[key];
          patch[key] = values[key];
        }
      }
    }
    if (Object.keys(patch).length > 0 && typeof this.context?.updateSettings === 'function') {
      await this.context.updateSettings(patch);
    }
    if (values.localServerEnabled === false && this.serverHandle) {
      await this.stopLocalServer();
    } else if (values.localServerEnabled === true && !this.serverHandle) {
      await this.startLocalServer();
    }
    return this.tryStatus();
  }

  async startLocalServer() {
    if (this.serverHandle) return this.tryStatus();
    this.localServer = { state: 'starting' };
    try {
      const port = Number.isInteger(this.settings.localServerPort) ? this.settings.localServerPort : 0;
      const basePath = typeof this.settings.localServerBasePath === 'string' ? this.settings.localServerBasePath : '';
      const publicUrl = typeof this.settings.localServerPublicUrl === 'string' ? this.settings.localServerPublicUrl : '';
      const hostToken = typeof this.settings.localServerToken === 'string' && this.settings.localServerToken.trim()
        ? this.settings.localServerToken.trim()
        : randomUUID().replaceAll('-', '');

      const stateDir = typeof this.context?.dataDir === 'string' && this.context.dataDir.trim()
        ? path.join(this.context.dataDir, 'local-relay')
        : undefined;

      const instance = await this.startServerFn({
        host: '127.0.0.1',
        port,
        basePath,
        publicUrl: publicUrl || undefined,
        hostToken,
        ...(stateDir ? { stateDir } : {}),
      });
      this.serverHandle = instance;
      this.localServer = {
        state: 'running',
        port: instance.port,
        basePath: instance.basePath,
        shareUri: instance.shareUri,
        pid: process.pid,
      };
    } catch (err) {
      this.localServer = {
        state: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
      throw err;
    }
    return this.tryStatus();
  }

  async stopLocalServer() {
    if (this.serverHandle) {
      const handle = this.serverHandle;
      this.serverHandle = null;
      await handle.stop().catch(() => {});
    }
    this.localServer = { state: 'stopped' };
    return this.tryStatus();
  }

  async panel(action, args = {}) {
    switch (action) {
      case 'status':
        return this.status();
      case 'configure':
        return this.configure(args?.values ?? {});
      case 'addNode':
        return this.addNode(args);
      case 'updateNode':
        return this.updateNode(args?.id, args?.patch ?? {});
      case 'removeNode':
        return this.removeNode(args?.id);
      case 'reconnectNode':
        return this.reconnectNode(args?.id);
      case 'setPolicy':
        return this.setPolicy(args ?? {});
      case 'addSubscription':
        return this.addSubscription(args);
      case 'refreshSubscription':
        return this.refreshSubscription(args?.id);
      case 'removeSubscription':
        return this.removeSubscription(args?.id);
      case 'probe':
        return this.probe(args?.url);
      case 'probeAll':
        return this.probeAll();
      case 'startLocalServer':
        return this.startLocalServer();
      case 'stopLocalServer':
        return this.stopLocalServer();
      case 'deployGuide':
        return generateRelayDeployGuide(args);
      default:
        throw new Error(`Unsupported kiki-relay panel action: ${String(action)}`);
    }
  }
}
