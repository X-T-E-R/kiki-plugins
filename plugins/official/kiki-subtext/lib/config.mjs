/**
 * Credential, profile/path auto-routing, redaction, and local Subtext gate state helpers.
 * Pure Node 24 stdlib — zero external dependencies, zero raw API key leakage.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const SECRET_TOKEN_PATTERN = /(?<![A-Za-z0-9])nb[ksl]_[A-Za-z0-9._-]{4,}/gu;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/giu;
const COOKIE_SESSION_PATTERN = /\bnbhub_session=[^;\s"'<>]+/giu;

export function normDir(input) {
  return String(input || '').trim().replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase();
}

export function normalizeBaseUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    return parsed.toString().replace(/\/+$/u, '');
  } catch {
    return '';
  }
}

export function maskKey(key) {
  if (!key || typeof key !== 'string') return '(none)';
  const trimmed = key.trim();
  if (!trimmed) return '(none)';
  if (trimmed.length <= 12) return `${trimmed.slice(0, 4)}…`;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

export function redactSecrets(input, knownSecrets = []) {
  let text = String(input ?? '');
  for (const secret of knownSecrets) {
    if (typeof secret === 'string' && secret.trim().length >= 6) {
      const trimmed = secret.trim();
      const replacement = trimmed.startsWith('nbk_') ? maskKey(trimmed) : '[redacted]';
      text = text.replaceAll(trimmed, replacement);
    }
  }
  text = text.replace(BEARER_PATTERN, 'Bearer [redacted]');
  text = text.replace(COOKIE_SESSION_PATTERN, 'nbhub_session=[redacted]');
  text = text.replace(SECRET_TOKEN_PATTERN, (match) => (match.startsWith('nbk_') ? maskKey(match) : '[redacted]'));
  return text;
}

export function scrubValue(value, knownSecrets = []) {
  if (typeof value === 'string') return redactSecrets(value, knownSecrets);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, knownSecrets));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[redactSecrets(k, knownSecrets)] = scrubValue(v, knownSecrets);
    }
    return out;
  }
  return value;
}

export function resolveConfigPath({ configPath, env = process.env } = {}) {
  if (typeof configPath === 'string' && configPath.trim()) return resolve(configPath.trim());
  if (typeof env?.NB_HUB_CONFIG === 'string' && env.NB_HUB_CONFIG.trim()) return resolve(env.NB_HUB_CONFIG.trim());
  return join(homedir(), '.config', 'nb-hub', 'credentials.json');
}

export function normalizeCredentialsStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { default: 'default', profiles: {}, routes: { remotes: {}, paths: {} } };
  }
  if (raw.profiles && typeof raw.profiles === 'object' && !Array.isArray(raw.profiles)) {
    const rawRoutes = raw.routes && typeof raw.routes === 'object' && !Array.isArray(raw.routes) ? raw.routes : {};
    const remotes = rawRoutes.remotes && typeof rawRoutes.remotes === 'object' ? { ...rawRoutes.remotes } : {};
    const paths = rawRoutes.paths && typeof rawRoutes.paths === 'object' ? { ...rawRoutes.paths } : {};
    return {
      default: String(raw.default || 'default'),
      profiles: { ...raw.profiles },
      routes: { remotes, paths },
      ...(raw.cwd_routes && typeof raw.cwd_routes === 'object' ? { cwd_routes: { ...raw.cwd_routes } } : {}),
    };
  }
  if (raw.url || raw.key) {
    return {
      default: 'default',
      profiles: { default: { url: raw.url, key: raw.key } },
      routes: { remotes: {}, paths: {} },
    };
  }
  return { default: 'default', profiles: {}, routes: { remotes: {}, paths: {} } };
}

export function readCredentialsStore({ configPath, env = process.env } = {}) {
  const filePath = resolveConfigPath({ configPath, env });
  if (!existsSync(filePath)) {
    return { filePath, exists: false, parseError: null, store: normalizeCredentialsStore(null) };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return { filePath, exists: true, parseError: null, store: normalizeCredentialsStore(parsed) };
  } catch (err) {
    return {
      filePath,
      exists: true,
      parseError: err instanceof Error ? err.message : String(err),
      store: normalizeCredentialsStore(null),
    };
  }
}

export function matchPathRoute(cwd, store) {
  const normCwd = normDir(cwd);
  if (!normCwd) return null;
  const candidates = [];
  for (const [prefix, profile] of Object.entries(store?.routes?.paths || {})) {
    if (prefix && profile) candidates.push({ prefix, profile: String(profile) });
  }
  for (const [prefix, profile] of Object.entries(store?.cwd_routes || {})) {
    if (prefix && profile) candidates.push({ prefix, profile: String(profile) });
  }
  let best = null;
  for (const c of candidates) {
    const np = normDir(c.prefix);
    if (!np) continue;
    const matched = normCwd === np || normCwd.startsWith(`${np}/`);
    if (matched && (!best || np.length > best.len)) {
      best = { profile: c.profile, prefix: c.prefix, len: np.length };
    }
  }
  return best;
}

export function listSafeProfiles(store) {
  const entries = [];
  const defaultName = store?.default || 'default';
  for (const [name, rawProf] of Object.entries(store?.profiles || {})) {
    if (!rawProf || typeof rawProf !== 'object') continue;
    const baseUrl = normalizeBaseUrl(rawProf.url);
    const key = typeof rawProf.key === 'string' ? rawProf.key.trim() : '';
    const secrets = key ? [key] : [];
    entries.push({
      name: redactSecrets(name, secrets),
      base_url: redactSecrets(baseUrl, secrets),
      has_key: Boolean(key),
      masked_key: maskKey(key),
      is_default: name === defaultName,
    });
  }
  entries.sort((a, b) => Number(b.is_default) - Number(a.is_default) || a.name.localeCompare(b.name));
  return entries;
}

function findKeyForUrl(store, targetUrl, envUrl, envKey, { hasRawEnvUrl = false, allowUnboundEnvKey = false } = {}) {
  const normalizedTarget = normalizeBaseUrl(targetUrl);
  if (!normalizedTarget) return '';
  for (const prof of Object.values(store?.profiles || {})) {
    if (prof && normalizeBaseUrl(prof.url) === normalizedTarget && typeof prof.key === 'string' && prof.key.trim()) {
      return prof.key.trim();
    }
  }
  // Allow NB_HUB_KEY when NB_HUB_URL matches the exact server URL, or when NB_HUB_URL is unset and
  // the caller explicitly configured settings.baseUrl. Never borrow another server's saved key.
  if (envKey) {
    if (envUrl && envUrl === normalizedTarget) return envKey;
    if (!hasRawEnvUrl && allowUnboundEnvKey) return envKey;
  }
  return '';
}

function resolveBoundKey(prof, resolvedUrl, store, envUrl, envKey, opts = {}) {
  const normalizedUrl = normalizeBaseUrl(resolvedUrl);
  if (!normalizedUrl) return '';
  const profUrl = normalizeBaseUrl(prof?.url);
  const profKey = typeof prof?.key === 'string' ? prof.key.trim() : '';
  if (profKey && profUrl && profUrl === normalizedUrl) {
    return profKey;
  }
  return findKeyForUrl(store, normalizedUrl, envUrl, envKey, opts);
}

export function resolveContextCwd(context = {}) {
  const direct =
    (typeof context?.workspaceRoot === 'string' && context.workspaceRoot.trim())
    || (typeof context?.cwd === 'string' && context.cwd.trim())
    || '';
  if (direct) return direct;
  const kikiHome = typeof context?.kikiHome === 'string' ? context.kikiHome.trim() : '';
  const workspaceId = typeof context?.workspaceId === 'string' ? context.workspaceId.trim() : '';
  if (!kikiHome || !workspaceId) return '';
  const wsFile = join(resolve(kikiHome), 'workspaces.json');
  if (!existsSync(wsFile)) return '';
  try {
    const parsed = JSON.parse(readFileSync(wsFile, 'utf8'));
    const root = parsed?.workspaces?.[workspaceId]?.root;
    return typeof root === 'string' ? root.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Resolve Subtext server connection in strict precedence order:
 * 0. Explicit `baseUrl` binding (panel snapshot lock)
 * 1. Explicit `profile` argument (or plugin setting `defaultProfile` / `NB_HUB_PROFILE`)
 * 2. Plugin setting `baseUrl` (paired with stored key for that URL or URL-matched `NB_HUB_KEY`)
 * 3. `NB_HUB_URL` + `NB_HUB_KEY`
 * 4. `routes.paths` (and legacy `cwd_routes`) matching `cwd`
 * 5. `default` profile in `credentials.json`
 */
export function resolveConnection({
  profile = undefined,
  baseUrl = undefined,
  settings = {},
  cwd = undefined,
  configPath = undefined,
  env = process.env,
} = {}) {
  const { filePath, exists, parseError, store } = readCredentialsStore({ configPath, env });
  const explicitArgProfile = typeof profile === 'string' && profile.trim() ? profile.trim() : '';
  const boundBaseUrl = normalizeBaseUrl(baseUrl);
  const settingProfile = typeof settings?.defaultProfile === 'string' && settings.defaultProfile.trim()
    ? settings.defaultProfile.trim()
    : '';
  const envProfile = typeof env?.NB_HUB_PROFILE === 'string' && env.NB_HUB_PROFILE.trim()
    ? env.NB_HUB_PROFILE.trim()
    : '';
  const selectedProfile = explicitArgProfile || settingProfile || envProfile;
  const settingBaseUrl = normalizeBaseUrl(settings?.baseUrl);
  const hasRawEnvUrl = typeof env?.NB_HUB_URL === 'string' && env.NB_HUB_URL.trim().length > 0;
  const envUrl = normalizeBaseUrl(env?.NB_HUB_URL);
  const envKey = typeof env?.NB_HUB_KEY === 'string' ? env.NB_HUB_KEY.trim() : '';

  let profileName = store.default || 'default';
  let url = '';
  let key = '';
  let source = 'unconfigured';
  let matchedPrefix = null;

  if (boundBaseUrl) {
    url = boundBaseUrl;
    const explicitProf = explicitArgProfile ? store.profiles[explicitArgProfile] : null;
    const allowUnboundEnvKey = Boolean(settingBaseUrl && boundBaseUrl === settingBaseUrl);
    if (explicitProf && normalizeBaseUrl(explicitProf.url) === boundBaseUrl) {
      profileName = explicitArgProfile;
      key = resolveBoundKey(explicitProf, boundBaseUrl, store, envUrl, envKey, { hasRawEnvUrl, allowUnboundEnvKey });
      source = `bound:${explicitArgProfile}`;
    } else {
      const matchingEntry = Object.entries(store.profiles || {}).find(
        ([, p]) => p && normalizeBaseUrl(p.url) === boundBaseUrl,
      );
      profileName = matchingEntry ? matchingEntry[0] : (explicitArgProfile || store.default || 'default');
      key = findKeyForUrl(store, boundBaseUrl, envUrl, envKey, { hasRawEnvUrl, allowUnboundEnvKey });
      source = 'bound:baseUrl';
    }
  } else if (selectedProfile) {
    profileName = selectedProfile;
    const prof = store.profiles[selectedProfile] || {};
    const profUrl = normalizeBaseUrl(prof.url);
    url = profUrl || settingBaseUrl || envUrl || '';
    const allowUnboundEnvKey = !profUrl && Boolean(settingBaseUrl && url === settingBaseUrl);
    key = resolveBoundKey(prof, url, store, envUrl, envKey, { hasRawEnvUrl, allowUnboundEnvKey });
    source = explicitArgProfile
      ? `profile:${selectedProfile}`
      : settingProfile
        ? `setting:defaultProfile:${selectedProfile}`
        : `env:NB_HUB_PROFILE:${selectedProfile}`;
  } else if (settingBaseUrl) {
    url = settingBaseUrl;
    key = findKeyForUrl(store, settingBaseUrl, envUrl, envKey, { hasRawEnvUrl, allowUnboundEnvKey: true });
    const matchingEntry = Object.entries(store.profiles || {}).find(
      ([, p]) => p && normalizeBaseUrl(p.url) === settingBaseUrl,
    );
    profileName = matchingEntry ? matchingEntry[0] : (store.default || 'default');
    source = 'setting:baseUrl';
  } else if (envUrl && envKey) {
    url = envUrl;
    key = envKey;
    source = 'env:NB_HUB_URL';
  } else {
    const pathHit = cwd ? matchPathRoute(cwd, store) : null;
    if (pathHit && store.profiles[pathHit.profile]) {
      const prof = store.profiles[pathHit.profile];
      profileName = pathHit.profile;
      url = normalizeBaseUrl(prof.url) || envUrl || '';
      key = resolveBoundKey(prof, url, store, envUrl, envKey, { hasRawEnvUrl });
      source = `path:${pathHit.profile}`;
      matchedPrefix = pathHit.prefix;
    } else {
      profileName = store.default || 'default';
      const prof = store.profiles[profileName] || {};
      url = normalizeBaseUrl(prof.url) || envUrl || '';
      key = resolveBoundKey(prof, url, store, envUrl, envKey, { hasRawEnvUrl });
      if (url && key) {
        source = prof.url ? `config:${profileName}` : 'env';
      } else if (url || key) {
        source = prof.url || prof.key ? `config:${profileName}` : 'env';
      }
    }
  }

  return {
    url,
    key,
    configured: Boolean(url && key),
    profileName,
    source,
    matchedPrefix,
    configFile: filePath,
    configExists: exists,
    configParseError: parseError,
    profiles: listSafeProfiles(store),
  };
}

export function publicConnectionInfo(conn) {
  const secrets = conn?.key ? [conn.key] : [];
  return {
    configured: Boolean(conn?.configured),
    profile: redactSecrets(conn?.profileName || 'default', secrets),
    source: redactSecrets(conn?.source || 'unconfigured', secrets),
    base_url: redactSecrets(conn?.url || '', secrets),
    masked_key: maskKey(conn?.key),
    config_file: redactSecrets(conn?.configFile || '', secrets),
    config_exists: Boolean(conn?.configExists),
    ...(conn?.configParseError ? { config_parse_error: redactSecrets(conn.configParseError, secrets) } : {}),
    ...(conn?.matchedPrefix ? { matched_prefix: redactSecrets(conn.matchedPrefix, secrets) } : {}),
  };
}

export function resolveSubtextHome({ settings = {}, env = process.env } = {}) {
  const fromSetting = typeof settings?.subtextHome === 'string' ? settings.subtextHome.trim() : '';
  if (fromSetting) return resolve(fromSetting);
  const fromEnv = typeof env?.SUBTEXT_HOME === 'string' ? env.SUBTEXT_HOME.trim() : '';
  if (fromEnv) return resolve(fromEnv);
  return join(homedir(), '.agents', 'subtext');
}

function summarizeFinding(raw) {
  if (!raw || typeof raw !== 'object') return { id: 'FINDING', file: '', line: null, message: String(raw ?? '') };
  return {
    id: String(raw.id || raw.rule || raw.lens || 'FINDING'),
    file: String(raw.file || ''),
    line: Number.isFinite(Number(raw.line)) ? Number(raw.line) : null,
    severity: raw.severity ? String(raw.severity) : undefined,
    message: String(raw.message || raw.summary || ''),
  };
}

function gateSortRank(gate) {
  if (gate.last_verdict === 'HELD_FOR_LEAD') return 0;
  if (gate.last_verdict === 'CHANGES_REQUESTED') return 1;
  if (gate.open_findings.length > 0) return 2;
  if (gate.needs_approval) return 3;
  return 4;
}

export function readLocalGates({
  subtextHome = undefined,
  settings = {},
  env = process.env,
  repo = undefined,
  branch = undefined,
  includeClosed = false,
} = {}) {
  const home = subtextHome ? resolve(subtextHome) : resolveSubtextHome({ settings, env });
  const statePath = join(home, 'state', 'branches.json');
  if (!existsSync(statePath)) {
    return { subtext_home: home, state_path: statePath, exists: false, branches: [] };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return { subtext_home: home, state_path: statePath, exists: true, branches: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { subtext_home: home, state_path: statePath, exists: true, branches: [] };
  }

  const repoFilter = repo ? normDir(repo) : '';
  const branchFilter = branch ? String(branch).trim().toLowerCase() : '';
  const entries = [];

  for (const [key, value] of Object.entries(parsed)) {
    if (!value || typeof value !== 'object') continue;
    const closed = Boolean(value.closed);
    if (!includeClosed && closed) continue;
    const repoRoot = String(value.repo_root || '');
    const repoName = repoRoot ? basename(repoRoot.replace(/[\\/]+$/u, '')) : '';
    const branchName = String(value.branch || '');
    if (repoFilter) {
      const normRoot = normDir(repoRoot);
      const normName = repoName.toLowerCase();
      if (normRoot !== repoFilter && !normRoot.endsWith(`/${repoFilter}`) && normName !== repoFilter) {
        continue;
      }
    }
    if (branchFilter && branchName.toLowerCase() !== branchFilter) continue;

    const lastSha = value.last_head_sha ? String(value.last_head_sha) : '';
    const approvedSha = value.approved_head_sha ? String(value.approved_head_sha) : '';
    const openFindings = Array.isArray(value.open_findings) ? value.open_findings.map(summarizeFinding) : [];
    const lastVerdict = String(value.last_verdict || 'PENDING');
    const exactApproved = Boolean(lastSha && approvedSha && lastSha === approvedSha);

    entries.push({
      key,
      repo_root: repoRoot,
      repo_name: repoName || '(unknown)',
      branch: branchName,
      round: Number(value.round || 0),
      gatekeeper_lane: String(value.gatekeeper_lane || 'code'),
      last_verdict: lastVerdict,
      last_head_sha: lastSha,
      short_sha: lastSha ? lastSha.slice(0, 10) : '',
      approved_head_sha: approvedSha || null,
      approved_reason: value.approved_reason ? String(value.approved_reason) : null,
      pr_url: value.pr_url ? String(value.pr_url) : null,
      open_findings: openFindings,
      closed,
      needs_approval: !closed && !exactApproved,
      updated_at: value.updated_at ? String(value.updated_at) : '',
    });
  }

  entries.sort((a, b) => gateSortRank(a) - gateSortRank(b) || b.updated_at.localeCompare(a.updated_at));
  return { subtext_home: home, state_path: statePath, exists: true, branches: entries };
}
