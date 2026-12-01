/**
 * Zero-dependency HTTP client for Subtext / nb-hub `/v1` endpoints.
 * - Uses Node 24 native `fetch`, `URL`, `crypto.randomUUID`, `AbortSignal.timeout`.
 * - Attaches `Idempotency-Key` on write requests and `X-Wake-Id` when `NB_HUB_WAKE_ID` is set.
 * - Scrubs API keys from all error payloads before surfacing.
 */

import { randomUUID } from 'node:crypto';
import { redactSecrets, scrubValue } from './config.mjs';

const DEFAULT_TIMEOUT_MS = 20_000;
const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

export class SubtextHttpError extends Error {
  constructor({ status, code, message, details = undefined, method = '', path = '' }, knownSecrets = []) {
    const cleanMessage = redactSecrets(message, knownSecrets);
    super(cleanMessage);
    this.name = 'SubtextHttpError';
    this.status = status;
    this.code = redactSecrets(String(code || 'unknown_error'), knownSecrets);
    this.details = details !== undefined ? scrubValue(details, knownSecrets) : undefined;
    this.method = method;
    this.path = path;
  }

  toJSON() {
    return {
      status: this.status,
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function buildConsoleUrl(baseUrl, itemId = null) {
  const clean = redactSecrets(String(baseUrl || '').trim().replace(/\/+$/u, ''));
  if (!clean) return '';
  if (itemId) return `${clean}/console/items?item=${encodeURIComponent(redactSecrets(String(itemId)))}`;
  return `${clean}/console/`;
}

export function buildApiUrl(baseUrl, apiPath, query = undefined) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/u, '');
  const cleanPath = String(apiPath || '').startsWith('/') ? apiPath : `/${apiPath}`;
  const url = new URL(`${cleanBase}${cleanPath}`);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, String(v));
    }
  }
  return url;
}

export function createSubtextClient(connection, {
  fetchImpl = globalThis.fetch,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal = undefined,
  authMode = 'api_key',
  sessionCookie = undefined,
  extraSecrets = [],
} = {}) {
  const effectiveMode = sessionCookie?.value ? 'cookie' : authMode;
  const knownSecrets = [
    ...(connection?.key ? [connection.key] : []),
    ...(sessionCookie?.value ? [sessionCookie.value] : []),
    ...(Array.isArray(extraSecrets) ? extraSecrets.filter((s) => typeof s === 'string' && s.trim()) : []),
  ];

  async function request(method, apiPath, { query, body, headers = {}, idempotencyKey, includeHeaders = false } = {}) {
    if (!connection?.url) {
      throw new SubtextHttpError({
        status: 0,
        code: 'unconfigured',
        message: 'Subtext server URL is not configured. Configure ~/.config/nb-hub/credentials.json, plugin settings, or NB_HUB_URL.',
        method,
        path: apiPath,
      }, knownSecrets);
    }

    const upper = String(method || 'GET').toUpperCase();
    const url = buildApiUrl(connection.url, apiPath, query);
    const reqHeaders = {
      accept: 'application/json',
      ...headers,
    };

    if (effectiveMode === 'cookie') {
      if (!sessionCookie?.value) {
        throw new SubtextHttpError({
          status: 401,
          code: 'missing_session',
          message: 'Panel human session cookie is missing.',
          method: upper,
          path: apiPath,
        }, knownSecrets);
      }
      const cookieName = sessionCookie.name || 'nbhub_session';
      reqHeaders.cookie = `${cookieName}=${encodeURIComponent(sessionCookie.value)}`;
      reqHeaders['x-nb-hub'] = '1';
      delete reqHeaders.authorization;
      delete reqHeaders.Authorization;
    } else if (effectiveMode === 'public') {
      if (WRITE_METHODS.has(upper)) {
        reqHeaders['x-nb-hub'] = reqHeaders['x-nb-hub'] || '1';
      }
      delete reqHeaders.authorization;
      delete reqHeaders.Authorization;
    } else {
      if (!connection?.key) {
        throw new SubtextHttpError({
          status: 0,
          code: 'missing_api_key',
          message: `Subtext API key is missing for profile "${connection.profileName || 'default'}".`,
          method: upper,
          path: apiPath,
        }, knownSecrets);
      }
      reqHeaders.authorization = `Bearer ${connection.key}`;
      const wakeId = typeof env?.NB_HUB_WAKE_ID === 'string' ? env.NB_HUB_WAKE_ID.trim() : '';
      if (wakeId && !reqHeaders['x-wake-id']) {
        reqHeaders['x-wake-id'] = wakeId;
      }
    }

    if (WRITE_METHODS.has(upper) && !reqHeaders['idempotency-key']) {
      reqHeaders['idempotency-key'] = idempotencyKey || `kiki_subtext_${randomUUID()}`;
    }

    let payload;
    if (body !== undefined) {
      reqHeaders['content-type'] = reqHeaders['content-type'] || 'application/json';
      payload = JSON.stringify(body);
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    let response;
    try {
      response = await fetchImpl(url, {
        method: upper,
        headers: reqHeaders,
        body: payload,
        redirect: 'manual',
        signal: combinedSignal,
      });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), knownSecrets);
      throw new SubtextHttpError({
        status: 0,
        code: err?.name === 'TimeoutError' ? 'timeout' : 'network_error',
        message: `Subtext request failed (${upper} ${url.pathname}): ${msg}`,
        method: upper,
        path: url.pathname,
      }, knownSecrets);
    }

    if (response.status >= 300 && response.status < 400) {
      throw new SubtextHttpError({
        status: response.status,
        code: 'unexpected_redirect',
        message: `Refused HTTP ${response.status} redirect on ${upper} ${url.pathname}. Configure the canonical Subtext base URL directly.`,
        method: upper,
        path: url.pathname,
      }, knownSecrets);
    }

    let rawText;
    try {
      rawText = await response.text();
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), knownSecrets);
      throw new SubtextHttpError({
        status: response.status || 0,
        code: err?.name === 'TimeoutError' ? 'timeout' : 'response_read_error',
        message: `Subtext response read failed (${upper} ${url.pathname}): ${msg}`,
        method: upper,
        path: url.pathname,
      }, knownSecrets);
    }

    let parsed = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { raw: rawText };
      }
    }

    if (!response.ok) {
      const rawCode = parsed?.error?.code || parsed?.code || `http_${response.status}`;
      const rawMsg = parsed?.error?.message || parsed?.message || rawText.slice(0, 400) || response.statusText;
      const cleanCode = redactSecrets(String(rawCode), knownSecrets);
      const cleanMessage = redactSecrets(rawMsg, knownSecrets);
      const cleanDetails = parsed?.error?.details !== undefined ? scrubValue(parsed.error.details, knownSecrets) : undefined;
      throw new SubtextHttpError({
        status: response.status,
        code: cleanCode,
        message: cleanMessage,
        details: cleanDetails,
        method: upper,
        path: url.pathname,
      }, knownSecrets);
    }

    const scrubbed = scrubValue(parsed, knownSecrets);
    if (includeHeaders) {
      return { status: response.status, data: scrubbed, headers: response.headers };
    }
    return scrubbed;
  }

  return {
    request,
    get: (apiPath, opts) => request('GET', apiPath, opts),
    post: (apiPath, body, opts = {}) => request('POST', apiPath, { ...opts, body }),
    patch: (apiPath, body, opts = {}) => request('PATCH', apiPath, { ...opts, body }),
    delete: (apiPath, opts) => request('DELETE', apiPath, opts),
  };
}
