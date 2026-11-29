import { readFile, writeFile, mkdir, rename, stat, rm, open, realpath } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookupDefault } from 'node:dns/promises';
import os from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const REQUEST_TIMEOUT_MS = 120_000;
const STREAM_TIMEOUT_MS = 300_000;
const ERROR_BODY_MAX_BYTES = 8 * 1024;
const ERROR_BODY_TIMEOUT_MS = 350;
export const MAX_INPUT_BYTES = 64 * 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = {
  image: 128 * 1024 * 1024,
  audio: 512 * 1024 * 1024,
  video: 2 * 1024 * 1024 * 1024,
  file: 256 * 1024 * 1024,
};

const PRIVATE_BLOCKLIST = new BlockList();
PRIVATE_BLOCKLIST.addSubnet('0.0.0.0', 8, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('192.0.0.0', 24, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('192.0.2.0', 24, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('198.18.0.0', 15, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('198.51.100.0', 24, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('203.0.113.0', 24, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('224.0.0.0', 4, 'ipv4');
PRIVATE_BLOCKLIST.addSubnet('240.0.0.0', 4, 'ipv4');
PRIVATE_BLOCKLIST.addAddress('::', 'ipv6');
PRIVATE_BLOCKLIST.addAddress('::1', 'ipv6');
PRIVATE_BLOCKLIST.addSubnet('100::', 64, 'ipv6');
PRIVATE_BLOCKLIST.addSubnet('2001:db8::', 32, 'ipv6');
PRIVATE_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6');
PRIVATE_BLOCKLIST.addSubnet('ff00::', 8, 'ipv6');

function extractEmbeddedIpv4(ip) {
  const lower = ip.toLowerCase();
  const dotted = /^(?:::ffff:|64:ff9b::)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted && isIP(dotted[1]) === 4) return dotted[1];
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return undefined;
}

export function isBlockedIp(rawIp) {
  const cleaned = String(rawIp ?? '').trim().replace(/^\[|\]$/g, '').split('%')[0];
  const version = isIP(cleaned);
  if (version === 4) return PRIVATE_BLOCKLIST.check(cleaned, 'ipv4');
  if (version === 6) {
    if (PRIVATE_BLOCKLIST.check(cleaned, 'ipv6')) return true;
    const embedded = extractEmbeddedIpv4(cleaned);
    if (embedded) return PRIVATE_BLOCKLIST.check(embedded, 'ipv4');
    return false;
  }
  return false;
}

function isBlockedHostname(host) {
  const lower = host.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata.goog'
  );
}

async function assertPublicUrl(rawUrl, { allowOrigin, allowPrivateNetwork, dnsLookup, resolveDns, submission }) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw Object.assign(new Error('Invalid HTTP(S) URL'), { code: 'invalid_request', submission });
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw Object.assign(new Error('Only credential-free HTTP(S) URLs are allowed'), { code: 'ssrf_blocked', submission });
  }
  if (allowPrivateNetwork) return { parsed, pinnedRecord: null };
  if (allowOrigin && parsed.origin === allowOrigin) return { parsed, pinnedRecord: null };
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || isBlockedHostname(host)) {
    throw Object.assign(new Error('Blocked private or loopback media URL'), { code: 'ssrf_blocked', submission });
  }
  const ipVersion = isIP(host);
  if (ipVersion) {
    if (isBlockedIp(host)) {
      throw Object.assign(new Error('Blocked private or loopback IP address'), { code: 'ssrf_blocked', submission });
    }
    return { parsed, pinnedRecord: { address: host, family: ipVersion } };
  }
  if (resolveDns) {
    let records;
    try {
      records = await dnsLookup(host, { all: true, verbatim: true });
    } catch {
      throw Object.assign(new Error('Failed to resolve media URL host'), { code: 'transport_error', submission });
    }
    if (!Array.isArray(records) || records.length === 0 || records.some((entry) => isBlockedIp(entry.address))) {
      throw Object.assign(new Error('Blocked media URL resolving to a private or loopback address'), {
        code: 'ssrf_blocked',
        submission,
      });
    }
    const primary = records[0];
    const family = primary.family === 4 || primary.family === 6 ? primary.family : isIP(primary.address);
    return { parsed, pinnedRecord: { address: primary.address, family } };
  }
  return { parsed, pinnedRecord: null };
}

export async function pinnedHttpFetch(
  parsedUrl,
  { method = 'GET', headers = {}, body, signal, pinnedRecord, submission = 'accepted', allowPrivateConnect = false } = {}
) {
  const urlObj = parsedUrl instanceof URL ? parsedUrl : new URL(String(parsedUrl));
  const transport = urlObj.protocol === 'https:' ? https : http;
  const reqHeaders = { ...headers };
  const hasHostHeader = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'host');
  if (!hasHostHeader) reqHeaders.host = urlObj.host;

  let bodyBuf;
  if (body instanceof FormData) {
    const tmpReq = new Request('http://placeholder.invalid', { method: 'POST', body });
    const ct = tmpReq.headers.get('content-type');
    if (ct) reqHeaders['content-type'] = ct;
    bodyBuf = Buffer.from(await tmpReq.arrayBuffer());
  } else if (body !== undefined) {
    bodyBuf = Buffer.isBuffer(body)
      ? body
      : typeof body === 'string'
      ? Buffer.from(body)
      : Buffer.from(JSON.stringify(body));
  }
  if (bodyBuf !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    reqHeaders['content-length'] = String(bodyBuf.byteLength);
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const reqOptions = {
      protocol: urlObj.protocol,
      hostname: urlObj.hostname,
      port: urlObj.port ? Number(urlObj.port) : urlObj.protocol === 'https:' ? 443 : 80,
      path: `${urlObj.pathname}${urlObj.search}`,
      method,
      headers: reqHeaders,
      signal,
      ...(pinnedRecord
        ? {
            lookup(_hostname, opts, cb) {
              const callback = typeof opts === 'function' ? opts : cb;
              if (opts && typeof opts === 'object' && opts.all) {
                callback(null, [{ address: pinnedRecord.address, family: pinnedRecord.family }]);
              } else {
                callback(null, pinnedRecord.address, pinnedRecord.family);
              }
            },
          }
        : {}),
      ...(urlObj.protocol === 'https:' ? { servername: urlObj.hostname } : {}),
    };

    const req = transport.request(reqOptions, (res) => {
      if (!allowPrivateConnect && res.socket?.remoteAddress && isBlockedIp(res.socket.remoteAddress)) {
        res.destroy();
        settle(
          reject,
          Object.assign(new Error('Blocked private or loopback socket target'), {
            code: 'ssrf_blocked',
            submission,
          })
        );
        return;
      }
      const status = res.statusCode ?? 500;
      const webHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) webHeaders.append(k, item);
        } else if (v !== undefined) {
          webHeaders.set(k, String(v));
        }
      }
      const hasBody = ![101, 204, 205, 304].includes(status) && method.toUpperCase() !== 'HEAD';
      const webBody = hasBody ? Readable.toWeb(res) : null;
      settle(resolve, new Response(webBody, { status, statusText: res.statusMessage || '', headers: webHeaders }));
    });

    req.on('socket', (socket) => {
      const checkRemote = () => {
        if (!allowPrivateConnect && socket.remoteAddress && isBlockedIp(socket.remoteAddress)) {
          req.destroy(
            Object.assign(new Error('Blocked private or loopback socket target'), {
              code: 'ssrf_blocked',
              submission,
            })
          );
        }
      };
      if (socket.remoteAddress) checkRemote();
      else socket.once('connect', checkRemote);
    });

    req.on('error', (err) => settle(reject, err));

    if (bodyBuf !== undefined) req.end(bodyBuf);
    else req.end();
  });
}

const within = (file, root) => {
  const relative = path.relative(root, file);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

async function resolveAllowedInputPath(rawPath, context) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || /^[A-Za-z]:[^\\/]/.test(rawPath)) {
    throw Object.assign(new Error('Input path must be a nonempty, unambiguous file path'), {
      code: 'invalid_request',
      submission: 'not_sent',
    });
  }
  const candidateRoots = [];
  if (typeof context.workspaceRoot === 'string' && path.isAbsolute(context.workspaceRoot)) {
    candidateRoots.push(context.workspaceRoot);
  } else {
    const cwd = process.cwd();
    const home = os.homedir();
    if (path.dirname(cwd) !== cwd && path.resolve(cwd) !== path.resolve(home)) {
      candidateRoots.push(cwd);
    }
  }
  if (typeof context.stagingDir === 'string' && path.isAbsolute(context.stagingDir)) {
    candidateRoots.push(context.stagingDir);
  }
  for (const approved of context.approvedPaths ?? []) {
    if (typeof approved === 'string' && path.isAbsolute(approved)) candidateRoots.push(approved);
  }
  const allowedRealRoots = [];
  for (const root of candidateRoots) {
    const resolvedRoot = await realpath(root).catch(() => undefined);
    if (resolvedRoot) allowedRealRoots.push(resolvedRoot);
  }
  if (allowedRealRoots.length === 0) {
    throw Object.assign(new Error('No approved workspace or staging root is available for local file input'), {
      code: 'path_outside_workspace',
      submission: 'not_sent',
    });
  }
  const baseRoot = allowedRealRoots[0];
  const candidate = path.resolve(baseRoot, rawPath);
  const info = await stat(candidate).catch(() => undefined);
  if (!info || !info.isFile()) {
    throw Object.assign(new Error('Input file does not exist or is not a regular file'), {
      code: 'invalid_request',
      submission: 'not_sent',
    });
  }
  const resolved = await realpath(candidate);
  if (!allowedRealRoots.some((root) => within(resolved, root))) {
    throw Object.assign(new Error('Input file path is outside the approved workspace or staging directory'), {
      code: 'path_outside_workspace',
      submission: 'not_sent',
    });
  }
  if (info.size > MAX_INPUT_BYTES) {
    throw Object.assign(new Error(`Input file exceeds the ${Math.round(MAX_INPUT_BYTES / (1024 * 1024))} MiB limit`), {
      code: 'payload_too_large',
      submission: 'not_sent',
    });
  }
  return resolved;
}

export function errorCode(error, fallback = 'provider_error') {
  if (error?.name === 'AbortError') return 'local_stopped';
  if (error?.name === 'TimeoutError') return 'timeout';
  if (typeof error?.code === 'string' && error.code.length > 0) return error.code;
  return fallback;
}

export function isTransientError(error) {
  const status = error?.httpStatus;
  if (status === 408 || status === 429 || (typeof status === 'number' && status >= 500)) return true;
  const code = errorCode(error, '');
  return (
    ['transport_error', 'timeout', 'rate_limited', 'upstream_error', 'truncated_media', 'empty_media'].includes(code) ||
    /^http_(?:408|429|5\d\d)$/.test(code)
  );
}

export function isPermanentDownloadError(error) {
  const status = error?.httpStatus;
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) return true;
  const code = errorCode(error, '');
  return [
    'invalid_media',
    'ssrf_blocked',
    'payload_too_large',
    'redirect_failed',
    'auth',
    'quota_exhausted',
    'content_policy',
    'invalid_model',
    'invalid_request',
  ].includes(code);
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (typeof headerValue !== 'string') return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(3_600_000, Math.round(seconds * 1000));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.min(3_600_000, Math.max(0, timestamp - nowMs));
}

function scrubSecrets(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [redacted]')
    .replace(/\b(x-goog-api-key|x-api-key|api[_-]?key)\s*[:=]\s*[^\s,;'"`]+/gi, '$1=[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '[redacted]');
  return out;
}

async function readBoundedErrorBody(response, timeoutMs = ERROR_BODY_TIMEOUT_MS) {
  if (!response?.body) return '';
  let reader;
  try {
    reader = response.body.getReader();
  } catch {
    await response.body.cancel().catch(() => {});
    return '';
  }
  const chunks = [];
  let total = 0;
  let timer;
  let timedOut = false;
  const timeoutPromise = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          void reader.cancel().catch(() => {});
          resolve({ value: undefined, done: true });
        }, timeoutMs);
      })
    : null;
  try {
    while (total < ERROR_BODY_MAX_BYTES && !timedOut) {
      const next = timeoutPromise
        ? await Promise.race([reader.read(), timeoutPromise])
        : await reader.read();
      if (next.done || !next.value || timedOut) break;
      const slice = total + next.value.byteLength > ERROR_BODY_MAX_BYTES
        ? next.value.subarray(0, ERROR_BODY_MAX_BYTES - total)
        : next.value;
      chunks.push(Buffer.from(slice));
      total += slice.byteLength;
      if (total >= ERROR_BODY_MAX_BYTES) break;
    }
  } catch {
    // Ignore read errors on error bodies; we still return whatever was collected.
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
  return total > 0 ? Buffer.concat(chunks, total).toString('utf8') : '';
}

function classifyHttpError(status, bodyText, url, secrets) {
  let rawCode = '';
  let rawType = '';
  let rawMessage = '';
  const trimmed = bodyText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      const errObj = parsed && typeof parsed.error === 'object' && parsed.error ? parsed.error : undefined;
      const baseResp = parsed && typeof parsed.base_resp === 'object' && parsed.base_resp ? parsed.base_resp : undefined;
      rawCode = String(errObj?.code ?? parsed?.code ?? baseResp?.status_code ?? '');
      rawType = String(errObj?.type ?? errObj?.status ?? parsed?.type ?? '');
      rawMessage = String(
        errObj?.message ??
          (typeof parsed?.error === 'string' ? parsed.error : undefined) ??
          parsed?.message ??
          parsed?.detail ??
          baseResp?.status_msg ??
          ''
      );
    } catch {
      rawMessage = trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    }
  }
  const combined = `${rawCode} ${rawType} ${rawMessage}`.toLowerCase();
  let code;
  if (
    /(?:content_policy|moderation|safety|policy_violation|prohibited|sensitive|nsfw|blocked_by_safety|harmful)/.test(
      combined
    )
  ) {
    code = 'content_policy';
  } else if (
    status === 402 ||
    /(?:insufficient_quota|quota_exceeded|exceeded your current quota|billing|insufficient_balance|insufficient_credit|payment_required|out of credits)/.test(
      combined
    )
  ) {
    code = 'quota_exhausted';
  } else if (
    status === 401 ||
    (status === 403 &&
      !/(?:expired|not found)/.test(combined) &&
      (!combined.trim() || /(?:auth|api[_ ]?key|unauthorized|forbidden|permission_denied|invalid_key|token)/.test(combined)))
  ) {
    code = 'auth';
  } else if (status === 429 || /(?:rate_limit|too_many_requests|throttl)/.test(combined)) {
    code = 'rate_limited';
  } else if (
    /(?:model_not_found|invalid_model|unsupported_model|unknown_model|does not exist.*model|model.*not found)/.test(
      combined
    ) ||
    (status === 404 && /\/models\//.test(String(url ?? '')))
  ) {
    code = 'invalid_model';
  } else if (status === 408) {
    code = 'timeout';
  } else if (status >= 500) {
    code = 'upstream_error';
  } else {
    code = 'invalid_request';
  }

  const cleanDetail = scrubSecrets(rawMessage, secrets).replace(/\s+/g, ' ').trim().slice(0, 300);
  const cleanCode = scrubSecrets(rawCode || rawType, secrets).replace(/\s+/g, ' ').trim().slice(0, 64);
  const suffix = cleanCode && cleanDetail ? ` (${cleanCode}): ${cleanDetail}` : cleanDetail ? `: ${cleanDetail}` : cleanCode ? ` (${cleanCode})` : '';
  return { code, message: `Provider HTTP ${status}${suffix}` };
}

async function* streamWithIdleAndLimit(body, { signal, idleTimeoutMs, maxBytes, timeoutMessage, sizeMessage }) {
  let reader;
  try {
    reader = body.getReader();
  } catch {
    throw Object.assign(new Error('Response body is not readable'), { code: 'transport_error', submission: 'accepted' });
  }
  let total = 0;
  let timedOut = false;
  let timer;
  const arm = () => {
    clearTimeout(timer);
    if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void reader.cancel().catch(() => {});
      }, idleTimeoutMs);
      timer.unref?.();
    }
  };
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  arm();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (signal?.aborted) {
        throw Object.assign(new Error('Local reception stopped; remote generation may continue and incur charges'), {
          code: 'local_stopped',
          submission: 'accepted',
        });
      }
      if (timedOut) {
        throw Object.assign(new Error(timeoutMessage ?? 'Media stream timed out'), {
          code: 'timeout',
          submission: 'accepted',
        });
      }
      if (done) break;
      arm();
      const buf = Buffer.from(value);
      total += buf.byteLength;
      if (Number.isFinite(maxBytes) && total > maxBytes) {
        throw Object.assign(new Error(sizeMessage ?? `Media response exceeded ${maxBytes} bytes limit`), {
          code: 'payload_too_large',
          submission: 'accepted',
        });
      }
      yield buf;
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => {});
  }
}

export const mimeFor = (format) =>
  ({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    mp3: 'audio/mpeg',
    aac: 'audio/aac',
    wav: 'audio/wav',
    flac: 'audio/flac',
    opus: 'audio/ogg',
    pcm: 'audio/pcm',
    pcmu_raw: 'audio/basic',
    pcmu_wav: 'audio/wav',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    gif: 'image/gif',
    json: 'application/json',
    srt: 'application/x-subrip',
  }[format.toLowerCase()] ?? 'application/octet-stream');

export function check(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { submission: 'not_sent', code: 'invalid_request' });
}
export function options(request, allowed) {
  const value = request.options ?? {};
  check(
    Object.keys(value).every((key) => allowed.includes(key)),
    `Unsupported options: ${Object.keys(value)
      .filter((key) => !allowed.includes(key))
      .join(', ')}`
  );
  return value;
}
export function fields(request, forbidden) {
  for (const key of forbidden) check(request[key] === undefined, `${key} is not supported by this adapter`);
}
export function oneOf(value, allowed, name) {
  if (value !== undefined) check(allowed.includes(value), `${name} must be one of ${allowed.join(', ')}`);
}
export function range(value, min, max, name, integer = false) {
  if (value !== undefined)
    check(
      typeof value === 'number' && value >= min && value <= max && (!integer || Number.isInteger(value)),
      `${name} must be ${integer ? 'an integer ' : ''}between ${min} and ${max}`
    );
}
export function decode(value, encoding = 'base64') {
  const valid =
    encoding === 'hex' ? /^(?:[0-9a-fA-F]{2})+$/ : /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  if (typeof value !== 'string' || value.length === 0 || !valid.test(value))
    throw Object.assign(new Error(`Invalid or empty ${encoding} output`), {
      submission: 'accepted',
      code: 'invalid_media',
    });
  return Buffer.from(value, encoding);
}
export function failed(error, submission = 'accepted', artifacts = []) {
  const errOut = {
    code: errorCode(error, 'provider_error'),
    message: String(error?.message ?? error),
    submission: error?.submission ?? submission,
  };
  if (typeof error?.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0) {
    errOut.retryAfterMs = error.retryAfterMs;
  }
  if (Array.isArray(error?.items) && error.items.length > 0) {
    errOut.items = error.items.map((item) => ({
      item: String(item.item),
      code: errorCode(item, 'provider_error'),
      message: String(item.message ?? ''),
    }));
  }
  return {
    state: 'failed',
    artifacts,
    error: errOut,
  };
}
export function pending(data, phase = 'generation', artifacts = [], retryAfterMs = 3000) {
  return { state: 'pending', handle: { version: 1, data }, phase, retryAfterMs, artifacts };
}
export async function guarded(action, submission) {
  try {
    return await action();
  } catch (error) {
    return failed(error, submission);
  }
}
function imageFormat(data) {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'jpeg';
  if (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') return 'webp';
  return undefined;
}
export async function runtime(context, fetchImpl = globalThis.fetch, minimaxApiRoot = false, runtimeOptions = {}) {
  let connection;
  if (context.settings.connectionId) {
    check(typeof context.connection === 'function', 'Selected Kiki connection helper is unavailable');
    try { connection = await context.connection(); }
    catch { throw Object.assign(new Error('Selected Kiki connection could not be resolved; no fallback credentials were used'), { code: 'connection_unavailable', submission: 'not_sent' }); }
    check(connection, 'Selected Kiki connection is unavailable; no fallback credentials were used');
  }
  let base = String((connection ? connection.baseUrl : context.settings.baseUrl) ?? '').replace(/\/+$/, '');
  if (connection && minimaxApiRoot) base = base.replace(/\/v[12]$/, '');
  check(/^https?:\/\//.test(base), 'Configure an HTTP(S) baseUrl');
  const baseOrigin = new URL(base).origin;
  const auth = connection ? { ...connection.headers } : context.settings.apiKey ? { Authorization: `Bearer ${context.settings.apiKey}` } : {};
  const secretValues = [];
  if (typeof context.settings.apiKey === 'string' && context.settings.apiKey) secretValues.push(context.settings.apiKey);
  for (const val of Object.values(auth)) {
    if (typeof val === 'string' && val) {
      secretValues.push(val);
      if (val.startsWith('Bearer ')) secretValues.push(val.slice(7));
    }
  }
  const allowPrivateNetwork = runtimeOptions?.allowPrivateNetwork === true;
  const dnsLookup = typeof runtimeOptions?.dnsLookup === 'function' ? runtimeOptions.dnsLookup : dnsLookupDefault;
  const isNativeFetch = (fn) =>
    typeof fn === 'function' &&
    fn === globalThis.fetch &&
    /^(?:async\s+)?function\s+fetch\s*\(/.test(Function.prototype.toString.call(fn));
  const resolveDns =
    typeof runtimeOptions?.resolveDns === 'boolean'
      ? runtimeOptions.resolveDns
      : isNativeFetch(fetchImpl) || typeof runtimeOptions?.dnsLookup === 'function';
  const defaultStreamIdleMs =
    typeof runtimeOptions?.streamIdleTimeoutMs === 'number' && runtimeOptions.streamIdleTimeoutMs > 0
      ? runtimeOptions.streamIdleTimeoutMs
      : STREAM_TIMEOUT_MS;
  const defaultRequestTimeoutMs =
    typeof runtimeOptions?.requestTimeoutMs === 'number' && runtimeOptions.requestTimeoutMs > 0
      ? runtimeOptions.requestTimeoutMs
      : REQUEST_TIMEOUT_MS;

  const endpoint = (suffix) => `${base}/${suffix.replace(/^\/+/, '')}`;
  const send = async (
    url,
    { method = 'GET', body, headers = {}, authenticate = true, followDownloadRedirects = false, timeoutMs = defaultRequestTimeoutMs } = {}
  ) => {
    let parsedInitial;
    try {
      parsedInitial = new URL(url);
    } catch {
      throw Object.assign(new Error('Invalid request URL'), {
        submission: method === 'POST' ? 'not_sent' : 'accepted',
        code: 'invalid_request',
      });
    }
    let requestHeaders = new Headers(headers);
    if (authenticate && parsedInitial.origin === baseOrigin) {
      if (connection) {
        for (const name of ['authorization', 'x-api-key', 'x-goog-api-key']) requestHeaders.delete(name);
        for (const [name, value] of Object.entries(auth)) requestHeaders.set(name, value);
      } else {
        for (const [name, value] of Object.entries(auth)) if (!requestHeaders.has(name)) requestHeaders.set(name, value);
      }
    }
    let currentUrl = url;
    let stayedOnBaseOrigin = authenticate && parsedInitial.origin === baseOrigin;
    for (let redirects = 0; ; redirects++) {
      if (context.signal.aborted)
        throw Object.assign(new Error('Stopped before sending the HTTP request'), {
          submission: method === 'POST' ? 'not_sent' : 'accepted',
          code: 'local_stopped',
        });
      const ssrfSubmission = method === 'POST' && redirects === 0 ? 'not_sent' : 'accepted';
      const { parsed: validatedUrl, pinnedRecord } = await assertPublicUrl(currentUrl, {
        allowOrigin: stayedOnBaseOrigin ? baseOrigin : undefined,
        allowPrivateNetwork,
        dnsLookup,
        resolveDns,
        submission: ssrfSubmission,
      });

      // Header-only timeout: cleared as soon as response headers arrive so long healthy
      // streaming downloads/TTS transfers are governed by chunk-resetting idle timers.
      const headerController = new AbortController();
      let headerTimedOut = false;
      let headerTimer;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        headerTimer = setTimeout(() => {
          headerTimedOut = true;
          headerController.abort(new DOMException('Provider request timed out', 'TimeoutError'));
        }, timeoutMs);
        headerTimer.unref?.();
      }
      const requestSignal = context.signal
        ? AbortSignal.any([context.signal, headerController.signal])
        : headerController.signal;
      let response;
      try {
        const usePinnedTransport =
          Boolean(pinnedRecord) && !allowPrivateNetwork && !stayedOnBaseOrigin && isNativeFetch(fetchImpl);
        if (usePinnedTransport) {
          response = await pinnedHttpFetch(validatedUrl, {
            method,
            headers: Object.fromEntries(requestHeaders),
            body,
            signal: requestSignal,
            pinnedRecord,
            submission: ssrfSubmission,
          });
        } else {
          response = await fetchImpl(currentUrl, {
            method,
            headers: Object.fromEntries(requestHeaders),
            body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
            signal: requestSignal,
            // Native fetch strips Authorization but not arbitrary API-key/identity
            // headers on redirects. Handle only media/input GET redirects below.
            redirect: 'manual',
          });
        }
      } catch (err) {
        if (err?.code === 'ssrf_blocked') throw err;
        const timedOut = !context.signal.aborted && (headerTimedOut || Boolean(requestSignal?.aborted));
        throw Object.assign(
          new Error(
            context.signal.aborted
              ? 'Local reception stopped; remote generation may continue and incur charges'
              : timedOut
              ? 'Provider request timed out; do not resubmit automatically'
              : 'Network response lost; do not resubmit automatically'
          ),
          {
            submission: method === 'POST' ? 'unknown' : 'accepted',
            code: context.signal.aborted ? 'local_stopped' : timedOut ? 'timeout' : 'transport_error',
          }
        );
      } finally {
        clearTimeout(headerTimer);
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel().catch(() => {});
        if (!followDownloadRedirects || method !== 'GET')
          throw Object.assign(new Error('API endpoint redirected; configure its direct URL. The request was not forwarded.'), {
            code: 'http_redirect', submission: method === 'POST' ? 'unknown' : 'accepted',
          });
        let next;
        try {
          const location = response.headers.get('location');
          if (!location || redirects >= 20) throw new Error();
          next = new URL(location, currentUrl);
          if (!['http:', 'https:'].includes(next.protocol) || next.username || next.password) throw new Error();
        } catch {
          throw Object.assign(new Error('Media redirect is invalid or exceeds 20 hops'), { code: 'redirect_failed', submission: 'accepted' });
        }
        const crossedOrigin = next.origin !== new URL(currentUrl).origin;
        // Preserve the complete header set only within the current origin.
        // Unknown provider-specific fields may be credentials, so clear all on
        // a cross-origin hop and never reattach them later in the redirect chain.
        if (crossedOrigin) {
          requestHeaders = new Headers();
          stayedOnBaseOrigin = false;
        }
        currentUrl = next.href;
        continue;
      }
      if (!response.ok) {
        const errorBody = await readBoundedErrorBody(response);
        const classified = classifyHttpError(response.status, errorBody, currentUrl, secretValues);
        const retryAfterMs =
          response.status === 429 || response.status === 503
            ? parseRetryAfterMs(response.headers.get('retry-after'))
            : undefined;
        const err = Object.assign(new Error(classified.message), {
          code: classified.code,
          httpStatus: response.status,
          submission:
            method === 'POST' && response.status < 500 && response.status !== 408 && response.status !== 429
              ? 'rejected'
              : method === 'POST'
              ? 'unknown'
              : 'accepted',
        });
        if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
        throw err;
      }
      return response;
    }
  };
  const json = async (url, body, headers, method = body === undefined ? 'GET' : 'POST') => {
    const response = await send(url, {
      method,
      body,
      headers: body instanceof FormData ? headers : { 'Content-Type': 'application/json', ...headers },
    });
    let value;
    try {
      value = await response.json();
    } catch {
      throw Object.assign(new Error('Malformed provider JSON response'), {
        submission: method === 'POST' ? 'unknown' : 'accepted',
        code: 'invalid_response',
      });
    }
    if (value.error || (value.base_resp && value.base_resp.status_code !== 0)) {
      const msg = scrubSecrets(value.error?.message ?? value.base_resp?.status_msg ?? 'Provider rejected request', secretValues);
      const rawCode = value.error?.code ?? value.base_resp?.status_code;
      const codeStr = typeof rawCode === 'string' && rawCode ? rawCode : rawCode !== undefined && rawCode !== null ? String(rawCode) : 'provider_error';
      throw Object.assign(new Error(msg), {
        submission: method === 'POST' ? 'rejected' : 'accepted',
        code: codeStr,
      });
    }
    return value;
  };
  const write = async (
    bytes,
    name,
    kind,
    mime = mimeFor(path.extname(name).slice(1)),
    complete = true,
    role = 'original',
    metadata
  ) => {
    context.signal.throwIfAborted();
    await mkdir(context.stagingDir, { recursive: true });
    const dest = path.join(context.stagingDir, name);
    const temporary = `${dest}.part-${randomUUID()}`;
    try {
      await writeFile(temporary, bytes, { flag: 'wx' });
      await rename(temporary, dest);
    } finally {
      await rm(temporary, { force: true });
    }
    return { path: dest, name, mime, kind, role, complete, metadata };
  };
  const download = async (url, name, kind, headers = {}, mime, dlOptions = {}) => {
    const maxBytes = dlOptions.maxBytes ?? MAX_DOWNLOAD_BYTES[kind] ?? MAX_DOWNLOAD_BYTES.file;
    const idleTimeoutMs = dlOptions.idleTimeoutMs ?? defaultStreamIdleMs;
    const response = await send(url, { headers, followDownloadRedirects: true, timeoutMs: defaultRequestTimeoutMs });
    if (!response.body)
      throw Object.assign(new Error('Empty download body'), { submission: 'accepted', code: 'empty_media' });
    const type = response.headers.get('content-type')?.split(';')[0];
    if (type && /(?:json|text\/html)/.test(type)) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error('Download returned an error document, not media'), {
        code: 'invalid_media',
        submission: 'accepted',
      });
    }
    const declaredLength = response.headers.get('content-length');
    if (declaredLength !== null && Number.isFinite(Number(declaredLength)) && Number(declaredLength) > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`Media download exceeds the ${maxBytes} bytes limit`), {
        code: 'payload_too_large',
        submission: 'accepted',
      });
    }
    await mkdir(context.stagingDir, { recursive: true });
    let dest = path.join(context.stagingDir, name);
    const temporary = `${dest}.part-${randomUUID()}`;
    try {
      await pipeline(
        streamWithIdleAndLimit(response.body, {
          signal: context.signal,
          idleTimeoutMs,
          maxBytes,
          timeoutMessage: 'Media download stream timed out',
          sizeMessage: `Media download exceeds the ${maxBytes} bytes limit`,
        }),
        createWriteStream(temporary, { flags: 'wx' }),
        { signal: context.signal }
      );
      const size = (await stat(temporary)).size;
      if (
        !size ||
        (declaredLength &&
          !response.headers.has('content-encoding') &&
          size !== Number(declaredLength))
      )
        throw Object.assign(new Error('Empty or truncated media download'), {
          code: 'truncated_media',
          submission: 'accepted',
        });
      if (kind === 'image') {
        const handle = await open(temporary, 'r');
        const header = Buffer.alloc(16);
        try {
          await handle.read(header, 0, 16, 0);
        } finally {
          await handle.close();
        }
        const format = imageFormat(header);
        if (format) {
          name = `${path.parse(name).name}.${format}`;
          dest = path.join(context.stagingDir, name);
          mime = mimeFor(format);
        }
      }
      await rename(temporary, dest);
      return {
        path: dest,
        name,
        kind,
        mime: mime ?? type ?? mimeFor(path.extname(name).slice(1)),
        role: 'original',
        complete: true,
      };
    } catch (error) {
      if (context.signal.aborted) {
        throw Object.assign(new Error('Local reception stopped; remote generation may continue and incur charges'), {
          code: 'local_stopped',
          submission: 'accepted',
        });
      }
      throw Object.assign(new Error(error?.message ?? 'Media download failed'), {
        code: errorCode(error, 'download_failed'),
        submission: error?.submission ?? 'accepted',
        httpStatus: error?.httpStatus,
      });
    } finally {
      await rm(temporary, { force: true });
    }
  };
  const bytes = async (ref, { maxBytes = MAX_INPUT_BYTES, idleTimeoutMs = defaultStreamIdleMs } = {}) => {
    check(!ref.file_id, 'Host must resolve file_id before provider execution');
    if (ref.path) {
      const safePath = await resolveAllowedInputPath(ref.path, context);
      return {
        data: await readFile(safePath),
        mime: mimeFor(path.extname(safePath).slice(1)),
        name: path.basename(safePath),
      };
    }
    check(ref.url, 'Missing input reference');
    const match = /^data:([^;,]+);base64,(.+)$/s.exec(ref.url);
    if (match) {
      const approxBytes = Math.floor((match[2].length * 3) / 4);
      if (approxBytes > maxBytes) {
        throw Object.assign(new Error(`Inline media data URL exceeds the ${maxBytes} bytes limit`), {
          code: 'payload_too_large',
          submission: 'not_sent',
        });
      }
      const decoded = decode(match[2]);
      if (decoded.byteLength > maxBytes) {
        throw Object.assign(new Error(`Inline media data URL exceeds the ${maxBytes} bytes limit`), {
          code: 'payload_too_large',
          submission: 'not_sent',
        });
      }
      return { data: decoded, mime: match[1], name: 'input' };
    }
    const response = await send(ref.url, { authenticate: false, followDownloadRedirects: true, timeoutMs: defaultRequestTimeoutMs });
    if (!response.body) {
      throw Object.assign(new Error('Empty input response body'), { code: 'empty_media', submission: 'not_sent' });
    }
    const declaredLength = response.headers.get('content-length');
    if (declaredLength !== null && Number.isFinite(Number(declaredLength)) && Number(declaredLength) > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`Input media exceeds the ${maxBytes} bytes limit`), {
        code: 'payload_too_large',
        submission: 'not_sent',
      });
    }
    const chunks = [];
    let total = 0;
    try {
      for await (const chunk of streamWithIdleAndLimit(response.body, {
        signal: context.signal,
        idleTimeoutMs,
        maxBytes,
        timeoutMessage: 'Input media download timed out',
        sizeMessage: `Input media exceeds the ${maxBytes} bytes limit`,
      })) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
    } catch (error) {
      throw Object.assign(new Error(error?.message ?? 'Failed to read input media'), {
        code: errorCode(error, 'download_failed'),
        submission: 'not_sent',
      });
    }
    return {
      data: Buffer.concat(chunks, total),
      mime: response.headers.get('content-type')?.split(';')[0] ?? 'application/octet-stream',
      name: 'input',
    };
  };
  const mediaUrl = async (ref, publicOnly = false) => {
    check(!ref.file_id, 'Host must resolve file_id before provider execution');
    if (ref.url && /^https?:\/\//.test(ref.url)) {
      await assertPublicUrl(ref.url, {
        allowOrigin: undefined,
        allowPrivateNetwork,
        dnsLookup,
        resolveDns,
        submission: 'not_sent',
      });
      return ref.url;
    }
    check(!publicOnly, 'This endpoint requires a public media URL; no implicit upload is performed');
    const file = await bytes(ref);
    return `data:${file.mime};base64,${file.data.toString('base64')}`;
  };
  const authHeaders = (fallback) => (connection ? { ...auth } : fallback);
  return { endpoint, send, json, write, download, bytes, mediaUrl, authHeaders, baseUrl: base };
}
export async function* events(response, signal, idleTimeoutMs = STREAM_TIMEOUT_MS) {
  if (!response.body) throw new Error('Missing SSE stream');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let completed = false;
  let timedOut = false;
  let timer;
  const arm = () => {
    clearTimeout(timer);
    if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void response.body.cancel().catch(() => {});
      }, idleTimeoutMs);
      timer.unref?.();
    }
  };
  arm();
  try {
    for await (const chunk of response.body) {
      arm();
      signal.throwIfAborted();
      buffer += decoder.decode(chunk, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (data) yield data;
      }
    }
    if (timedOut)
      throw Object.assign(new Error('SSE stream timed out'), { code: 'timeout', submission: 'accepted' });
    buffer += decoder.decode();
    if (buffer.trim())
      throw Object.assign(new Error('Truncated SSE event at EOF'), { code: 'incomplete_stream', submission: 'accepted' });
    completed = true;
  } finally {
    clearTimeout(timer);
    if (!completed) await response.body.cancel().catch(() => {});
  }
}
export async function imageResults(values, rt, format = 'png', usage) {
  if (!Array.isArray(values) || values.length === 0)
    return failed({ code: 'missing_output', message: 'Provider returned no images' });
  const artifacts = [];
  const errors = [];
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    try {
      if (value.url) artifacts.push(await rt.download(value.url, `image-${index + 1}.${format}`, 'image'));
      else {
        const data = decode(value.b64_json);
        const actual = imageFormat(data) ?? format;
        artifacts.push(await rt.write(data, `image-${index + 1}.${actual}`, 'image', mimeFor(actual)));
      }
    } catch (error) {
      errors.push({ item: String(index), code: errorCode(error, 'download_failed'), message: String(error?.message ?? error) });
    }
  }
  return errors.length > 0
    ? {
        state: 'failed',
        artifacts,
        error: {
          code: 'partial_images',
          message: 'Some image outputs could not be delivered',
          submission: 'accepted',
          items: errors,
        },
        usage,
      }
    : { state: 'complete', artifacts, usage };
}
export async function videoDownload(handle, rt, url, headers = {}, effective, usage) {
  if (!url) return failed({ code: 'missing_output', message: 'Completed task returned no video URL' });
  try {
    return { state: 'complete', artifacts: [await rt.download(url, 'video.mp4', 'video', headers)], effective, usage };
  } catch (error) {
    if (errorCode(error, '') === 'local_stopped') throw error;
    if (isPermanentDownloadError(error)) {
      return failed({
        code: 'download_failed',
        message: String(error?.message ?? 'Video download failed permanently'),
        submission: 'accepted',
      });
    }
    const attempts = (Number(handle.data?.downloadRetries) || 0) + 1;
    const backoffMs = Math.min(60_000, Math.max(error?.retryAfterMs ?? 0, 3000 * 2 ** Math.min(attempts - 1, 5)));
    return {
      ...pending({ ...handle.data, downloadRetries: attempts }, 'download', [], backoffMs),
      warnings: ['Generation accepted; download failed. Resume re-queries/downloads only.'],
    };
  }
}

export async function receiveAudio(
  response,
  context,
  name,
  mime,
  metadata,
  idleTimeoutMs = STREAM_TIMEOUT_MS,
  maxBytes = MAX_DOWNLOAD_BYTES.audio
) {
  const type = response.headers.get('content-type') ?? '';
  if (!response.body || /(?:json|text\/html|text\/event-stream)/.test(type)) {
    await response.body?.cancel().catch(() => {});
    return failed({ code: 'invalid_media', message: 'Expected a binary audio response' });
  }
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null && Number.isFinite(Number(declaredLength)) && Number(declaredLength) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return failed({ code: 'payload_too_large', message: `Audio response exceeds the ${maxBytes} bytes limit` });
  }
  await mkdir(context.stagingDir, { recursive: true });
  const destination = path.join(context.stagingDir, name);
  const temporary = `${destination}.part-${randomUUID()}`;
  const file = await open(temporary, 'wx');
  let size = 0;
  let receptionError;
  let timedOut = false;
  let timer;
  const arm = () => {
    clearTimeout(timer);
    if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void response.body.cancel().catch(() => {});
      }, idleTimeoutMs);
      timer.unref?.();
    }
  };
  arm();
  try {
    for await (const chunk of response.body) {
      arm();
      context.signal.throwIfAborted();
      const chunkBytes = Buffer.from(chunk);
      if (Number.isFinite(maxBytes) && size + chunkBytes.length > maxBytes) {
        throw Object.assign(new Error(`Audio response exceeds the ${maxBytes} bytes limit`), {
          code: 'payload_too_large',
          submission: 'accepted',
        });
      }
      await file.write(chunkBytes);
      size += chunkBytes.length;
    }
    if (timedOut)
      throw Object.assign(new Error('Audio stream timed out'), { code: 'timeout' });
    if (!size || (declaredLength !== null && !response.headers.has('content-encoding') && size !== Number(declaredLength)))
      throw Object.assign(new Error('Audio is empty or truncated'), { code: 'truncated_media' });
  } catch (error) {
    receptionError = Object.assign(
      new Error(
        context.signal.aborted
          ? 'Local audio reception stopped; remote synthesis may continue and incur charges'
          : timedOut
          ? 'Audio stream timed out'
          : String(error?.message ?? error)
      ),
      {
        code: context.signal.aborted ? 'local_stopped' : timedOut ? 'timeout' : errorCode(error, 'incomplete_audio'),
        submission: 'accepted',
      }
    );
  } finally {
    clearTimeout(timer);
    if (receptionError) await response.body.cancel().catch(() => {});
    await file.close();
  }
  const artifacts = [];
  if (size) {
    await rename(temporary, destination);
    artifacts.push({ path: destination, name, kind: 'audio', mime, role: 'original', complete: !receptionError, metadata });
  } else await rm(temporary, { force: true });
  return receptionError ? failed(receptionError, 'accepted', artifacts) : { state: 'complete', artifacts };
}
