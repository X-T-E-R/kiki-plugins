/**
 * Panel-only human Console session management (`POST /v1/session` / `DELETE /v1/session`).
 *
 * Hard security boundary (nb-hub Invariant #10):
 * - Imported ONLY by `handlePanelRequest` in `entry.mjs`.
 * - NEVER imported or called by AI agent tools (`subtext_queue_decision`, `subtext_inbox`,
 *   `subtext_decide`, `subtext_gate`).
 * - Stores cookies strictly under `<kikiHome>/plugin-data/kiki-subtext/panel-sessions.json`
 *   with mode `0600` and NEVER returns raw session cookies or tokens to `panel.html`.
 */

import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildConsoleUrl, createSubtextClient, SubtextHttpError } from './client.mjs';
import { normalizeBaseUrl, redactSecrets, resolveConnection, resolveContextCwd, scrubValue } from './config.mjs';
import { executeDecisionWithClient, makeInputError } from './tools.mjs';

export const SESSION_COOKIE_NAME = 'nbhub_session';

export const HUMAN_ONLY_DECISION_ACTIONS = new Set([
  'plan_approve',
  'plan_revise',
  'plan_reject',
  'pr_approve',
  'pr_select_variant',
  'pr_merge',
  'alert_handle',
]);

function trimStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function resolvePanelSessionsPath(context = {}, deps = {}) {
  if (typeof deps?.panelSessionPath === 'string' && deps.panelSessionPath.trim()) {
    return resolve(deps.panelSessionPath.trim());
  }
  const env = deps?.env !== undefined ? deps.env : process.env;
  const kikiHome =
    trimStr(deps?.kikiHome)
    || trimStr(context?.kikiHome)
    || trimStr(env?.KIKI_HOME)
    || trimStr(env?.KIMI_CODE_HOME);
  if (!kikiHome) return null;
  return join(resolve(kikiHome), 'plugin-data', 'kiki-subtext', 'panel-sessions.json');
}

function readPanelSessionsStore(filePath) {
  if (!filePath || !existsSync(filePath)) {
    return { version: 1, sessions: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { version: 1, sessions: {} };
    }
    const sessions = raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)
      ? { ...raw.sessions }
      : {};
    return { version: 1, sessions };
  } catch {
    return { version: 1, sessions: {} };
  }
}

function writePanelSessionsStore(filePath, store) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const content = `${JSON.stringify({ version: 1, sessions: store.sessions || {} }, null, 2)}\n`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {}
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {}
}

function getSavedSession(filePath, baseUrl) {
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  if (!filePath || !normalizedUrl) return null;
  const store = readPanelSessionsStore(filePath);
  const entry = store.sessions[normalizedUrl];
  if (!entry || typeof entry !== 'object' || !trimStr(entry.token)) return null;
  return {
    cookie_name: trimStr(entry.cookie_name) || SESSION_COOKIE_NAME,
    token: trimStr(entry.token),
    user: entry.user && typeof entry.user === 'object' ? entry.user : null,
    signed_in_at: trimStr(entry.signed_in_at),
  };
}

function deleteSavedSession(filePath, baseUrl, expectedToken = undefined) {
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  if (!filePath || !normalizedUrl || !existsSync(filePath)) return false;
  const store = readPanelSessionsStore(filePath);
  if (!Object.prototype.hasOwnProperty.call(store.sessions, normalizedUrl)) return false;
  if (expectedToken !== undefined && trimStr(store.sessions[normalizedUrl]?.token) !== expectedToken) {
    return false;
  }
  delete store.sessions[normalizedUrl];
  writePanelSessionsStore(filePath, store);
  return true;
}

export function extractSessionCookie(headers, cookieName = SESSION_COOKIE_NAME) {
  if (!headers) return '';
  let lines = [];
  if (typeof headers.getSetCookie === 'function') {
    lines = headers.getSetCookie();
  } else if (typeof headers.get === 'function') {
    const single = headers.get('set-cookie');
    if (single) lines = [single];
  } else if (Array.isArray(headers['set-cookie'])) {
    lines = headers['set-cookie'];
  } else if (typeof headers['set-cookie'] === 'string') {
    lines = [headers['set-cookie']];
  }

  let matched = '';
  for (const rawLine of lines) {
    if (typeof rawLine !== 'string') continue;
    const segments = rawLine.split(';').map((s) => s.trim());
    const pair = segments[0] || '';
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx).trim();
    if (name !== cookieName) continue;
    const cleared = segments.slice(1).some((attr) => /^max-age\s*=\s*0$/iu.test(attr));
    if (cleared) {
      matched = '';
      continue;
    }
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (!rawVal) {
      matched = '';
      continue;
    }
    try {
      matched = decodeURIComponent(rawVal).trim();
    } catch {
      matched = rawVal;
    }
  }
  return matched;
}

function extractLoginToken(rawInput) {
  const trimmed = trimStr(rawInput);
  if (!trimmed) return '';
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const fromHash = parsed.hash ? new URLSearchParams(parsed.hash.replace(/^#/u, '')).get('token') : null;
      if (fromHash && fromHash.trim()) return fromHash.trim();
      const fromQuery = parsed.searchParams.get('token');
      if (fromQuery && fromQuery.trim()) return fromQuery.trim();
    } catch {}
  }
  return trimmed;
}

export function toPublicHumanSession(baseUrl, entry) {
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  if (!entry || !trimStr(entry.token)) {
    return {
      signed_in: false,
      base_url: redactSecrets(normalizedUrl),
      user: null,
    };
  }
  const secrets = [entry.token];
  const user = entry.user && typeof entry.user === 'object' ? entry.user : {};
  const userId = redactSecrets(trimStr(user.user_id), secrets);
  const email = redactSecrets(trimStr(user.email), secrets);
  const name = redactSecrets(trimStr(user.name), secrets) || email || userId;
  const role = redactSecrets(trimStr(user.role), secrets);
  return {
    signed_in: true,
    base_url: redactSecrets(normalizedUrl, secrets),
    user: {
      user_id: userId,
      name,
      email,
      role,
    },
    signed_in_at: redactSecrets(trimStr(entry.signed_in_at), secrets),
  };
}

export function getPublicPanelSession(baseUrl, context = {}, deps = {}) {
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  const filePath = resolvePanelSessionsPath(context, deps);
  const entry = getSavedSession(filePath, normalizedUrl);
  return toPublicHumanSession(normalizedUrl, entry);
}

function resolveTargetBaseUrl(args, context, deps) {
  const explicit = normalizeBaseUrl(args?.baseUrl || args?.base_url);
  if (explicit) return explicit;
  const conn = resolveConnection({
    profile: args?.profile,
    settings: context?.settings,
    cwd: resolveContextCwd(context),
    configPath: deps?.configPath,
    env: deps?.env,
  });
  return conn.url;
}

export async function panelSignIn(args = {}, context = {}, deps = {}) {
  const baseUrl = resolveTargetBaseUrl(args, context, deps);
  if (!baseUrl) {
    throw makeInputError('missing_base_url', 'Subtext server baseUrl is required to sign in.');
  }

  const filePath = resolvePanelSessionsPath(context, deps);
  if (!filePath) {
    throw new SubtextHttpError({
      status: 400,
      code: 'kiki_home_missing',
      message: 'Host did not provide context.kikiHome to persist panel human session.',
    });
  }

  const rawToken = trimStr(args.token);
  const email = trimStr(args.email);
  const password = typeof args.password === 'string' ? args.password : '';
  const totp = trimStr(args.totp);

  let loginBody;
  let extraSecrets;
  if (rawToken) {
    const token = extractLoginToken(rawToken);
    loginBody = { token };
    extraSecrets = [rawToken, token];
  } else if (email && password.length > 0) {
    loginBody = {
      email,
      password,
      ...(totp ? { totp } : {}),
    };
    extraSecrets = [password, ...(totp ? [totp] : [])];
  } else {
    throw makeInputError(
      'invalid_credentials_input',
      'Provide either email + password (with optional totp) or a one-time login token.',
    );
  }

  const publicClient = createSubtextClient({ url: baseUrl }, {
    fetchImpl: deps.fetchImpl,
    env: deps.env,
    signal: context.signal,
    authMode: 'public',
    extraSecrets,
  });

  const loginRes = await publicClient.post('/v1/session', loginBody, { includeHeaders: true });
  const sessionToken = extractSessionCookie(loginRes.headers, SESSION_COOKIE_NAME);
  if (!sessionToken) {
    throw new SubtextHttpError({
      status: 502,
      code: 'missing_session_cookie',
      message: `Subtext server did not return an ${SESSION_COOKIE_NAME} session cookie.`,
    }, extraSecrets);
  }

  const allSecrets = [...extraSecrets, sessionToken];
  const cookieClient = createSubtextClient({ url: baseUrl }, {
    fetchImpl: deps.fetchImpl,
    env: deps.env,
    signal: context.signal,
    sessionCookie: { name: SESSION_COOKIE_NAME, value: sessionToken },
    extraSecrets,
  });

  const me = await cookieClient.get('/v1/me');
  const verifiedUserId = trimStr(me?.user?.user_id);
  if (!verifiedUserId || me?.user?.kind !== 'human') {
    throw new SubtextHttpError({
      status: 403,
      code: 'human_account_required',
      message: 'Panel sign-in requires a verified human Console account from GET /v1/me.',
    }, allSecrets);
  }
  if (me?.key?.kind !== 'login') {
    throw new SubtextHttpError({
      status: 403,
      code: 'login_session_required',
      message: 'Panel sign-in did not yield a verified login session from GET /v1/me.',
    }, allSecrets);
  }

  const savedEntry = {
    cookie_name: SESSION_COOKIE_NAME,
    token: sessionToken,
    user: {
      user_id: verifiedUserId,
      name: trimStr(me?.user?.name || me?.user?.email || email || verifiedUserId),
      email: trimStr(me?.user?.email || email),
      role: trimStr(me?.user?.role),
    },
    signed_in_at: new Date().toISOString(),
  };

  const store = readPanelSessionsStore(filePath);
  store.sessions[baseUrl] = savedEntry;
  writePanelSessionsStore(filePath, store);

  return scrubValue({
    ok: true,
    base_url: baseUrl,
    human_session: toPublicHumanSession(baseUrl, savedEntry),
    ...(loginRes.data?.must_set_password ? { must_set_password: true } : {}),
  }, allSecrets);
}

export async function panelSignOut(args = {}, context = {}, deps = {}) {
  const baseUrl = resolveTargetBaseUrl(args, context, deps);
  if (!baseUrl) {
    throw makeInputError('missing_base_url', 'Subtext server baseUrl is required to sign out.');
  }

  const filePath = resolvePanelSessionsPath(context, deps);
  const existing = getSavedSession(filePath, baseUrl);
  let remoteRevoked = false;

  if (existing?.token) {
    const cookieClient = createSubtextClient({ url: baseUrl }, {
      fetchImpl: deps.fetchImpl,
      env: deps.env,
      signal: context.signal,
      sessionCookie: { name: existing.cookie_name, value: existing.token },
    });
    try {
      await cookieClient.delete('/v1/session');
      remoteRevoked = true;
    } catch {
      remoteRevoked = false;
    }
    deleteSavedSession(filePath, baseUrl, existing.token);
  }

  const remaining = getSavedSession(filePath, baseUrl);
  return {
    ok: true,
    base_url: redactSecrets(baseUrl),
    remote_revoked: remoteRevoked,
    human_session: toPublicHumanSession(baseUrl, remaining),
  };
}

export async function executePanelDecision(args = {}, context = {}, deps = {}) {
  const action = trimStr(args.action);
  const conn = resolveConnection({
    profile: args.profile,
    baseUrl: args.baseUrl || args.base_url,
    settings: context.settings,
    cwd: resolveContextCwd(context),
    configPath: deps.configPath,
    env: deps.env,
  });

  const filePath = resolvePanelSessionsPath(context, deps);
  const saved = conn.url ? getSavedSession(filePath, conn.url) : null;
  const targetConsoleUrl = buildConsoleUrl(conn.url, trimStr(args.item_id) || null);
  const isHumanOnly = HUMAN_ONLY_DECISION_ACTIONS.has(action);

  if (saved && (isHumanOnly || !conn.configured)) {
    const cookieClient = createSubtextClient(conn, {
      fetchImpl: deps.fetchImpl,
      env: deps.env,
      signal: context.signal,
      sessionCookie: { name: saved.cookie_name, value: saved.token },
    });
    try {
      const res = await executeDecisionWithClient(args, conn, cookieClient);
      return {
        ...res,
        auth_via: 'panel_session',
        human_session: toPublicHumanSession(conn.url, saved),
      };
    } catch (err) {
      if (err instanceof SubtextHttpError && err.status === 401) {
        const cleared = deleteSavedSession(filePath, conn.url, saved.token);
        throw new SubtextHttpError({
          status: 401,
          code: 'session_expired',
          message: 'Human Console session expired or was revoked. Sign in again to decide here, or open in Console.',
          details: {
            sign_in_required: true,
            session_cleared: cleared,
            base_url: conn.url,
            console_url: targetConsoleUrl,
            upstream_code: err.code,
          },
          method: err.method,
          path: err.path,
        }, [saved.token]);
      }
      throw err;
    }
  }

  // Fail closed for human-only remote decisions when no saved human Console session exists:
  // never fall back to an agent API key (e.g. pr_merge on an already-approved head SHA).
  if (isHumanOnly) {
    throw new SubtextHttpError({
      status: 401,
      code: 'sign_in_required',
      message: 'Sign in with your nb-hub Console account to execute human-only decisions, or open in Console.',
      details: {
        sign_in_required: true,
        base_url: conn.url,
        console_url: targetConsoleUrl,
      },
    });
  }

  const apiClient = createSubtextClient(conn, {
    fetchImpl: deps.fetchImpl,
    env: deps.env,
    signal: context.signal,
  });
  return executeDecisionWithClient(args, conn, apiClient);
}
