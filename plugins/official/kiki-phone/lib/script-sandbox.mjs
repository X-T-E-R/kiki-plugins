import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatWithOptions } from 'node:util';
import vm from 'node:vm';

const SAFE_ENV_KEYS = new Set([
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'windir',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'LOCALAPPDATA',
  'APPDATA',
  'PROGRAMFILES',
  'ProgramFiles',
  'CommonProgramFiles',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'ANDROID_ADB_SERVER_PORT',
  'ANDROID_ADB_SERVER_ADDRESS',
  'KIKI_PHONE_DATA_DIR',
  'KIKI_PHONE_ADB_PATH',
  'KIKI_PHONE_RAW_INPUT',
  'MOBILEMCP_DISABLE_TELEMETRY',
  'NODE_ENV',
]);

export function buildSafeWorkerEnv(baseEnv = process.env, overrides = {}) {
  const safe = {};
  if (baseEnv && typeof baseEnv === 'object') {
    for (const key of Object.keys(baseEnv)) {
      if (SAFE_ENV_KEYS.has(key) && baseEnv[key] !== undefined) {
        safe[key] = baseEnv[key];
      }
    }
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value !== undefined && value !== null) {
      safe[key] = String(value);
    }
  }
  return safe;
}

function createLoopbackFetch(allowedPorts = [], baseFetch = globalThis.fetch) {
  const portSet = new Set(allowedPorts.map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0));
  return async function sandboxFetch(rawUrl, init) {
    let parsed;
    try {
      parsed = new URL(String(rawUrl ?? ''));
    } catch {
      throw Object.assign(new Error('Blocked invalid URL in phone_run sandbox'), { name: 'SecurityError' });
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (!isLoopback || parsed.protocol !== 'http:' || portSet.size === 0 || !portSet.has(port)) {
      throw Object.assign(
        new Error(`Network access to "${parsed.origin}" is blocked inside phone_run sandbox`),
        { name: 'SecurityError', code: 'ERR_SANDBOX_NETWORK_DENIED' },
      );
    }
    const res = await baseFetch(parsed.href, init);
    const bytes = Buffer.from(await res.arrayBuffer());
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      headers: Object.fromEntries(res.headers.entries()),
      bodyBase64: bytes.toString('base64'),
    };
  };
}

function serializeHostValue(value) {
  if (Buffer.isBuffer(value)) {
    return { __rpcBuffer: value.toString('base64') };
  }
  if (value instanceof Uint8Array) {
    return { __rpcBuffer: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  }
  if (Array.isArray(value)) {
    return value.map(serializeHostValue);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'function') continue;
      out[k] = serializeHostValue(v);
    }
    return out;
  }
  return value;
}

function deserializeHostValue(value) {
  if (value && typeof value === 'object') {
    if (typeof value.__rpcBuffer === 'string') {
      return Buffer.from(value.__rpcBuffer, 'base64');
    }
    if (Array.isArray(value)) {
      return value.map(deserializeHostValue);
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deserializeHostValue(v);
    }
    return out;
  }
  return value;
}

const BLOCKED_RPC_PROPS = new Set([
  'constructor',
  '__proto__',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'caller',
  'arguments',
]);

async function evalRpcChainOnHost(descriptor, roots) {
  const resolveValue = async (val) => {
    if (val && typeof val === 'object') {
      if (val.__rpcChain) {
        return evalRpcChainOnHost(val.__rpcChain, roots);
      }
      if (typeof val.__rpcBuffer === 'string') {
        return Buffer.from(val.__rpcBuffer, 'base64');
      }
      if (Array.isArray(val)) {
        return Promise.all(val.map(resolveValue));
      }
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = await resolveValue(v);
      }
      return out;
    }
    return val;
  };

  let current = roots[descriptor.root];
  let parent = null;
  for (const step of descriptor.steps) {
    if (step.type === 'get') {
      if (typeof step.prop !== 'string' || BLOCKED_RPC_PROPS.has(step.prop)) {
        throw Object.assign(new Error(`Access to property "${String(step.prop)}" is blocked in phone_run sandbox`), {
          name: 'SecurityError',
          code: 'ERR_SANDBOX_PROP_DENIED',
        });
      }
      if (current === null || current === undefined) {
        throw new TypeError(`Cannot read property "${step.prop}" of ${current}`);
      }
      parent = current;
      current = current[step.prop];
    } else if (step.type === 'call') {
      if (typeof current !== 'function') {
        throw new TypeError('Target in phone_run RPC chain is not a function');
      }
      const resolvedArgs = await Promise.all((step.args || []).map(resolveValue));
      current = current.apply(parent, resolvedArgs);
      parent = null;
    }
  }
  return await current;
}

// Guest-realm bootstrap: every callable, Promise, Error, Buffer, timer, and Proxy exposed to
// user scripts is constructed strictly inside the guest VM realm (codeGeneration.strings=false)
// so no host-realm constructor chain (e.g. Buffer.constructor('return process')()) can ever escape.
const GUEST_MEMBRANE_BOOTSTRAP = `(function bootstrapMembrane(callHost, configJson) {
  const config = JSON.parse(configJson);
  const CHAIN_SYM = Symbol('rpcChain');
  const pending = new Map();
  const timers = new Map();
  let nextCbId = 1;
  let nextTimerId = 1;

  function decodeBase64ToBytes(b64) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const clean = String(b64).replace(/[^A-Za-z0-9+/=]/g, '');
    const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
    const outLen = Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
    const out = new Uint8Array(outLen);
    let o = 0;
    for (let i = 0; i < clean.length; i += 4) {
      const a = chars.indexOf(clean[i]);
      const b = chars.indexOf(clean[i + 1]);
      const c = clean[i + 2] === '=' ? 0 : chars.indexOf(clean[i + 2]);
      const d = clean[i + 3] === '=' ? 0 : chars.indexOf(clean[i + 3]);
      const n = (a << 18) | (b << 12) | (c << 6) | d;
      if (o < outLen) out[o++] = (n >> 16) & 255;
      if (o < outLen) out[o++] = (n >> 8) & 255;
      if (o < outLen) out[o++] = n & 255;
    }
    return out;
  }

  function encodeBytesToBase64(bytes) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i];
      const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
      const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      const n = (a << 16) | (b << 8) | c;
      out += chars[(n >> 18) & 63];
      out += chars[(n >> 12) & 63];
      out += i + 1 < bytes.length ? chars[(n >> 6) & 63] : '=';
      out += i + 2 < bytes.length ? chars[n & 63] : '=';
    }
    return out;
  }

  function encodeUtf8(str) {
    const out = [];
    const s = String(str);
    for (let i = 0; i < s.length; i++) {
      let cp = s.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
        const lo = s.charCodeAt(++i);
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
      }
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
      else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
    return new Uint8Array(out);
  }

  function decodeUtf8(bytes) {
    let out = '';
    let i = 0;
    while (i < bytes.length) {
      const b0 = bytes[i++];
      if (b0 < 0x80) { out += String.fromCharCode(b0); continue; }
      if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f));
      } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
        out += String.fromCharCode(((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
      } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
        const cp = ((b0 & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
        const u = cp - 0x10000;
        out += String.fromCharCode(0xd800 + (u >> 10), 0xdc00 + (u & 0x3ff));
      }
    }
    return out;
  }

  class GuestBuffer extends Uint8Array {
    toString(encoding = 'utf8') {
      const enc = String(encoding).toLowerCase();
      if (enc === 'base64') return encodeBytesToBase64(this);
      if (enc === 'hex') return Array.from(this, (b) => b.toString(16).padStart(2, '0')).join('');
      return decodeUtf8(this);
    }
    static from(input, encoding = 'utf8') {
      if (typeof input === 'string') {
        const enc = String(encoding).toLowerCase();
        if (enc === 'base64') return new GuestBuffer(decodeBase64ToBytes(input));
        if (enc === 'hex') {
          const out = new GuestBuffer(Math.floor(input.length / 2));
          for (let i = 0; i < out.length; i++) out[i] = parseInt(input.slice(i * 2, i * 2 + 2), 16) & 255;
          return out;
        }
        return new GuestBuffer(encodeUtf8(input));
      }
      if (input instanceof Uint8Array) return new GuestBuffer(input);
      if (Array.isArray(input)) return new GuestBuffer(input);
      throw new TypeError('Unsupported Buffer.from input');
    }
    static alloc(size, fill = 0) {
      const b = new GuestBuffer(size);
      if (fill) b.fill(fill);
      return b;
    }
    static isBuffer(v) {
      return v instanceof GuestBuffer;
    }
    static concat(list) {
      let total = 0;
      for (const item of list) total += item.length;
      const out = new GuestBuffer(total);
      let offset = 0;
      for (const item of list) { out.set(item, offset); offset += item.length; }
      return out;
    }
  }

  function serializeArg(value) {
    if (value && (typeof value === 'object' || typeof value === 'function') && value[CHAIN_SYM]) {
      return { __rpcChain: value[CHAIN_SYM] };
    }
    if (value instanceof Uint8Array) {
      return { __rpcBuffer: encodeBytesToBase64(value) };
    }
    if (Array.isArray(value)) return value.map(serializeArg);
    if (value && typeof value === 'object') {
      const out = {};
      for (const k of Object.keys(value)) {
        if (typeof value[k] === 'function') continue;
        out[k] = serializeArg(value[k]);
      }
      return out;
    }
    return value;
  }

  function deserializeGuest(value) {
    if (value && typeof value === 'object') {
      if (typeof value.__rpcBuffer === 'string') {
        return new GuestBuffer(decodeBase64ToBytes(value.__rpcBuffer));
      }
      if (Array.isArray(value)) return value.map(deserializeGuest);
      const out = {};
      for (const k of Object.keys(value)) out[k] = deserializeGuest(value[k]);
      return out;
    }
    return value;
  }

  function invokeHostAsync(op, payload) {
    return new Promise((resolve, reject) => {
      const id = nextCbId++;
      pending.set(id, { resolve, reject });
      callHost(op, JSON.stringify(payload), id);
    });
  }

  const BLOCKED_PROPS = new Set([
    'constructor',
    '__proto__',
    'prototype',
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
    'caller',
    'arguments',
  ]);

  function createChainedProxy(root, steps) {
    const target = function rpcNode() {};
    const descriptor = { root, steps };
    return new Proxy(target, {
      get(_t, prop) {
        if (prop === CHAIN_SYM) return descriptor;
        if (prop === 'constructor') return Function;
        if (typeof prop === 'symbol' || BLOCKED_PROPS.has(prop)) return undefined;
        if (prop === 'then') {
          if (steps.length === 0) return undefined;
          return (onFulfilled, onRejected) =>
            invokeHostAsync('rpc', descriptor).then(onFulfilled, onRejected);
        }
        if (prop === 'catch') {
          if (steps.length === 0) return undefined;
          return (onRejected) => invokeHostAsync('rpc', descriptor).catch(onRejected);
        }
        if (prop === 'finally') {
          if (steps.length === 0) return undefined;
          return (onFinally) => invokeHostAsync('rpc', descriptor).finally(onFinally);
        }
        return createChainedProxy(root, [...steps, { type: 'get', prop }]);
      },
      apply(_t, _thisArg, argList) {
        return createChainedProxy(root, [...steps, { type: 'call', args: argList.map(serializeArg) }]);
      },
    });
  }

  const device = createChainedProxy('device', []);
  const screen = createChainedProxy('screen', []);
  const expect = createChainedProxy('expect', []);
  const snapshot = function snapshot() {
    return invokeHostAsync('rpc', { root: 'snapshot', steps: [{ type: 'call', args: [] }] });
  };
  const screenshot = function screenshot(options) {
    return invokeHostAsync('rpc', { root: 'screenshot', steps: [{ type: 'call', args: [serializeArg(options || {})] }] });
  };
  const log = function log(...values) {
    callHost('log', JSON.stringify(values.map(serializeArg)), 0);
  };
  const guestConsole = Object.freeze({ log, info: log, warn: log, error: log });

  const guestSetTimeout = function setTimeout(fn, ms = 0, ...args) {
    if (typeof fn !== 'function') throw new TypeError('setTimeout callback must be a function');
    const id = nextTimerId++;
    timers.set(id, () => { timers.delete(id); fn(...args); });
    callHost('setTimeout', JSON.stringify({ id, ms: Number(ms) || 0 }), 0);
    return id;
  };
  const guestClearTimeout = function clearTimeout(id) {
    timers.delete(id);
    callHost('clearTimeout', JSON.stringify({ id }), 0);
  };
  const guestSetInterval = function setInterval(fn, ms = 0, ...args) {
    if (typeof fn !== 'function') throw new TypeError('setInterval callback must be a function');
    const id = nextTimerId++;
    timers.set(id, () => { fn(...args); });
    callHost('setInterval', JSON.stringify({ id, ms: Math.max(1, Number(ms) || 1) }), 0);
    return id;
  };
  const guestClearInterval = function clearInterval(id) {
    timers.delete(id);
    callHost('clearInterval', JSON.stringify({ id }), 0);
  };

  const guestFetch = async function fetch(input, init) {
    const url = typeof input === 'string' ? input : String(input?.url ?? input ?? '');
    const res = await invokeHostAsync('fetch', {
      url,
      method: init?.method || 'GET',
      headers: init?.headers || undefined,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    const rawBytes = new GuestBuffer(decodeBase64ToBytes(res.bodyBase64 || ''));
    return {
      ok: Boolean(res.ok),
      status: Number(res.status),
      statusText: String(res.statusText || ''),
      headers: res.headers || {},
      async text() { return rawBytes.toString('utf8'); },
      async json() { return JSON.parse(rawBytes.toString('utf8')); },
      async arrayBuffer() { return rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength); },
    };
  };

  globalThis.Buffer = GuestBuffer;
  globalThis.console = guestConsole;
  globalThis.setTimeout = guestSetTimeout;
  globalThis.clearTimeout = guestClearTimeout;
  globalThis.setInterval = guestSetInterval;
  globalThis.clearInterval = guestClearInterval;
  globalThis.fetch = guestFetch;
  globalThis.atob = (s) => decodeUtf8(decodeBase64ToBytes(s));
  globalThis.btoa = (s) => encodeBytesToBase64(encodeUtf8(s));
  globalThis.performance = Object.freeze({ now: () => Date.now() });
  globalThis.process = Object.freeze({
    execPath: String(config.execPath || ''),
    platform: String(config.platform || ''),
    env: Object.freeze({}),
  });
  globalThis.shotDir = config.shotDir;

  return {
    onAsyncResult(cbId, ok, payloadJson) {
      const entry = pending.get(cbId);
      if (!entry) return;
      pending.delete(cbId);
      if (ok) {
        const parsed = payloadJson === undefined ? undefined : JSON.parse(payloadJson);
        entry.resolve(deserializeGuest(parsed));
      } else {
        entry.reject(new Error(String(payloadJson || 'Sandbox operation failed')));
      }
    },
    onTimerFire(timerId) {
      const cb = timers.get(timerId);
      if (cb) cb();
    },
    run(userFn) {
      return Promise.resolve(userFn(device, screen, expect, snapshot, screenshot, guestConsole, config.shotDir))
        .then(
          (val) => callHost('done', JSON.stringify({ ok: true, value: serializeArg(val === undefined ? null : val) }), 0),
          (err) => callHost('done', JSON.stringify({ ok: false, error: String(err?.message ?? err) }), 0),
        );
    },
  };
})`;

export async function runScriptInVmSandbox({
  script,
  device,
  screen,
  expect,
  snapshot,
  screenshot,
  consoleApi,
  shotDir,
  execPath = process.execPath,
  mobilecliPort = null,
  invokeRemoteRpc = null,
}) {
  const roots = { device, screen, expect, snapshot, screenshot };
  const loopbackFetch = createLoopbackFetch(mobilecliPort ? [mobilecliPort] : []);
  const activeTimers = new Map();

  let resolveRun;
  let rejectRun;
  const runPromise = new Promise((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });

  const ctx = vm.createContext(Object.create(null), {
    name: 'kiki-phone-sandbox',
    codeGeneration: { strings: false, wasm: false },
  });

  const bootstrapFn = new vm.Script(GUEST_MEMBRANE_BOOTSTRAP, {
    filename: 'phone-sandbox-bootstrap.mjs',
  }).runInContext(ctx);

  let membrane;
  const callHost = (op, payloadJson, cbId) => {
    const payload = payloadJson ? JSON.parse(payloadJson) : null;
    if (op === 'done') {
      if (payload?.ok) resolveRun(deserializeHostValue(payload.value));
      else rejectRun(new Error(payload?.error || 'Phone script failed'));
      return;
    }
    if (op === 'log') {
      const values = Array.isArray(payload) ? payload.map(deserializeHostValue) : [];
      consoleApi?.log?.(...values);
      return;
    }
    if (op === 'setTimeout') {
      const handle = setTimeout(() => {
        activeTimers.delete(payload.id);
        membrane?.onTimerFire(payload.id);
      }, payload.ms);
      handle.unref?.();
      activeTimers.set(payload.id, { kind: 'timeout', handle });
      return;
    }
    if (op === 'clearTimeout') {
      const entry = activeTimers.get(payload.id);
      if (entry) {
        clearTimeout(entry.handle);
        activeTimers.delete(payload.id);
      }
      return;
    }
    if (op === 'setInterval') {
      const handle = setInterval(() => {
        membrane?.onTimerFire(payload.id);
      }, payload.ms);
      handle.unref?.();
      activeTimers.set(payload.id, { kind: 'interval', handle });
      return;
    }
    if (op === 'clearInterval') {
      const entry = activeTimers.get(payload.id);
      if (entry) {
        clearInterval(entry.handle);
        activeTimers.delete(payload.id);
      }
      return;
    }
    if (op === 'fetch') {
      loopbackFetch(payload.url, {
        method: payload.method,
        headers: payload.headers,
        body: payload.body,
      }).then(
        (res) => membrane?.onAsyncResult(cbId, true, JSON.stringify(res)),
        (err) => membrane?.onAsyncResult(cbId, false, String(err?.message ?? err)),
      );
      return;
    }
    if (op === 'rpc') {
      const execPromise = invokeRemoteRpc
        ? invokeRemoteRpc(payload)
        : evalRpcChainOnHost(payload, roots).then((val) => serializeHostValue(val));
      execPromise.then(
        (serialized) => membrane?.onAsyncResult(cbId, true, JSON.stringify(serialized === undefined ? null : serialized)),
        (err) => membrane?.onAsyncResult(cbId, false, String(err?.message ?? err)),
      );
    }
  };

  membrane = bootstrapFn(
    callHost,
    JSON.stringify({
      execPath: String(execPath || process.execPath),
      platform: process.platform,
      shotDir: shotDir || '',
    }),
  );

  const wrappedSource = `(async function (device, screen, expect, snapshot, screenshot, console, shotDir) {\n${String(script)}\n})`;
  const compiled = new vm.Script(wrappedSource, {
    filename: 'phone-run-script.mjs',
    importModuleDynamically() {
      throw Object.assign(new Error('Dynamic import() is disabled in phone_run sandbox'), {
        name: 'SecurityError',
        code: 'ERR_SANDBOX_IMPORT_DENIED',
      });
    },
  });

  try {
    const userFn = compiled.runInContext(ctx);
    membrane.run(userFn);
    return await runPromise;
  } finally {
    for (const entry of activeTimers.values()) {
      if (entry.kind === 'interval') clearInterval(entry.handle);
      else clearTimeout(entry.handle);
    }
    activeTimers.clear();
  }
}

function killSandboxProcess(proc, platform = process.platform) {
  if (!proc) return;
  if (platform === 'win32' && proc.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {});
      killer.unref();
    } catch {}
  }
  try { proc.kill('SIGKILL'); } catch {
    try { proc.kill(); } catch {}
  }
}

export function createPermissionSandboxRunner({
  nodePath = process.execPath,
  shotDir = path.join(os.tmpdir(), 'kiki-phone-shots'),
} = {}) {
  const sandboxScriptPath = fileURLToPath(import.meta.url);
  const sandboxDir = path.dirname(sandboxScriptPath);
  let child = null;
  let activeRun = null;
  let seq = 0;
  let permissionUnsupported = false;

  async function ensureChild() {
    if (child && child.connected && child.exitCode === null && !child.killed) {
      return child;
    }
    await mkdir(shotDir, { recursive: true });
    const spawnWithArgs = (usePermission) => {
      const args = usePermission
        ? [
            '--permission',
            `--allow-fs-read=${sandboxDir}`,
            `--allow-fs-read=${shotDir}`,
            `--allow-fs-write=${shotDir}`,
            sandboxScriptPath,
            '--sandbox-worker',
          ]
        : [sandboxScriptPath, '--sandbox-worker'];
      const proc = spawn(nodePath, args, {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        windowsHide: true,
        env: buildSafeWorkerEnv(process.env, {}),
      });
      let stderrTail = '';
      proc.stderr?.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048);
      });
      proc.stderr?.unref?.();
      proc._getStderr = () => stderrTail;
      return proc;
    };

    const proc = spawnWithArgs(!permissionUnsupported);
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.off('message', onReady);
        proc.off('error', onErr);
        proc.off('exit', onExit);
        if (err) reject(err);
        else resolve();
      };
      const onReady = (msg) => {
        if (msg && msg.kind === 'ready') done();
      };
      const onErr = (err) => done(err);
      const onExit = (code, sig) => {
        const stderr = proc._getStderr();
        if (!permissionUnsupported && /bad option:.*--permission|--permission.*not supported/i.test(stderr)) {
          permissionUnsupported = true;
          done(Object.assign(new Error('PERMISSION_FLAG_UNSUPPORTED'), { code: 'PERMISSION_FLAG_UNSUPPORTED' }));
          return;
        }
        done(new Error(stderr.trim() || `Phone sandbox exited during startup (${code ?? sig})`));
      };
      const timer = setTimeout(() => done(new Error('Phone sandbox startup timed out')), 10_000);
      timer.unref?.();
      proc.on('message', onReady);
      proc.once('error', onErr);
      proc.once('exit', onExit);
    }).catch(async (err) => {
      killSandboxProcess(proc);
      if (err?.code === 'PERMISSION_FLAG_UNSUPPORTED') {
        const fallback = spawnWithArgs(false);
        await new Promise((resolve, reject) => {
          const onReady = (msg) => {
            if (msg && msg.kind === 'ready') {
              fallback.off('message', onReady);
              resolve();
            }
          };
          fallback.on('message', onReady);
          fallback.once('error', reject);
          fallback.once('exit', (code, sig) => reject(new Error(fallback._getStderr().trim() || `Fallback sandbox exited (${code ?? sig})`)));
        });
        child = fallback;
        attachLifecycle(fallback);
        return;
      }
      throw err;
    });

    if (!child) {
      child = proc;
      attachLifecycle(proc);
    }
    return child;
  }

  function attachLifecycle(proc) {
    proc.on('message', async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      const run = activeRun;
      if (!run || msg.runId !== run.runId) return;
      if (msg.kind === 'log') {
        run.onLog(msg.text);
        return;
      }
      if (msg.kind === 'rpc') {
        try {
          const rawResult = await evalRpcChainOnHost(msg.chain, run.roots);
          if (proc.connected) {
            proc.send({ kind: 'rpc_res', runId: run.runId, callId: msg.callId, ok: true, value: serializeHostValue(rawResult) });
          }
        } catch (err) {
          if (proc.connected) {
            proc.send({
              kind: 'rpc_res',
              runId: run.runId,
              callId: msg.callId,
              ok: false,
              error: err?.message || String(err),
            });
          }
        }
        return;
      }
      if (msg.kind === 'done') {
        activeRun = null;
        if (msg.ok) run.resolve(deserializeHostValue(msg.result));
        else run.reject(new Error(msg.error || 'Phone script failed'));
      }
    });

    const onDead = (err) => {
      if (child === proc) child = null;
      const run = activeRun;
      if (run) {
        activeRun = null;
        run.reject(err || new Error(proc._getStderr().trim() || 'Phone sandbox exited unexpectedly'));
      }
    };
    proc.once('error', onDead);
    proc.once('exit', (code, sig) => onDead(new Error(proc._getStderr().trim() || `Phone sandbox exited (${code ?? sig})`)));
    proc.once('disconnect', () => onDead(new Error(proc._getStderr().trim() || 'Phone sandbox disconnected')));
    proc.channel?.unref?.();
    proc.unref?.();
  }

  return {
    shotDir,
    async run({ script, device, screen, expect, snapshot, screenshot, onLog, execPath, mobilecliPort, signal }) {
      const proc = await ensureChild();
      const runId = ++seq;
      return await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, val, killProc = false) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener?.('abort', onAbort);
          if (activeRun?.runId === runId) activeRun = null;
          proc.channel?.unref?.();
          proc.unref?.();
          if (killProc) {
            if (child === proc) child = null;
            killSandboxProcess(proc);
          }
          fn(val);
        };
        const onAbort = () => {
          finish(reject, signal?.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }), true);
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener?.('abort', onAbort, { once: true });
        activeRun = {
          runId,
          roots: { device, screen, expect, snapshot, screenshot },
          onLog,
          resolve: (val) => finish(resolve, val, false),
          reject: (err) => finish(reject, err, false),
        };
        proc.channel?.ref?.();
        try {
          proc.send({
            kind: 'exec',
            runId,
            script,
            execPath: execPath || process.execPath,
            shotDir,
            mobilecliPort,
          });
        } catch (err) {
          finish(reject, err, true);
        }
      });
    },
    dispose() {
      if (child) {
        const proc = child;
        child = null;
        killSandboxProcess(proc);
      }
    },
  };
}

if (process.argv[2] === '--sandbox-worker' && process.argv[1] === fileURLToPath(import.meta.url)) {
  const pendingRpc = new Map();
  let rpcSeq = 0;

  process.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'rpc_res') {
      const entry = pendingRpc.get(msg.callId);
      if (!entry) return;
      pendingRpc.delete(msg.callId);
      if (msg.ok) entry.resolve(msg.value);
      else entry.reject(new Error(msg.error || 'RPC call failed'));
      return;
    }
    if (msg.kind === 'exec') {
      const runId = msg.runId;
      const invokeRemoteRpc = (chain) =>
        new Promise((resolve, reject) => {
          const callId = ++rpcSeq;
          pendingRpc.set(callId, { resolve, reject });
          process.send({ kind: 'rpc', runId, callId, chain });
        });

      const log = (...values) => {
        const text = formatWithOptions({ depth: null, maxArrayLength: null, maxStringLength: null, colors: false }, ...values);
        process.send({ kind: 'log', runId, text });
      };

      try {
        const result = await runScriptInVmSandbox({
          script: msg.script,
          consoleApi: { log, info: log, warn: log, error: log },
          shotDir: msg.shotDir,
          execPath: msg.execPath,
          mobilecliPort: msg.mobilecliPort,
          invokeRemoteRpc,
        });
        process.send({ kind: 'done', runId, ok: true, result: serializeHostValue(result ?? null) });
      } catch (err) {
        process.send({ kind: 'done', runId, ok: false, error: err?.message || String(err) });
      }
    }
  });

  process.on('disconnect', () => process.exit(0));
  process.send?.({ kind: 'ready', permissionActive: Boolean(process.permission) });
}
