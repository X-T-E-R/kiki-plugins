import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertCoordinateMode,
  resolveActionsGeometry,
  resolveZoomCropBounds,
  targetPixelsToNormalized1000,
} from './coordinates.mjs';
import { normalizeCuaSettings } from './definitions.mjs';
import { applyGridOverlayToPng, parsePngDimensions } from './png-utils.mjs';
import {
  actProviderTarget,
  discoverCuaProviders,
  fetchProviderTargets,
  observeProviderTarget,
  resolveCuaProviderBusDir,
  setProviderTakeover,
} from './provider-bus.mjs';
import { createUnixDriver } from './unix-driver.mjs';
import { createWin32Bridge } from './win32-bridge.mjs';

export const STREAM_FRAME_MAGIC = 0x4b;
export const STREAM_PNG_KIND = 0x02;
export const STREAM_JPEG_KIND = 0x03;
export const STREAM_HEADER_BYTES = 16;
const DEFAULT_FAST_TARGETS_CACHE_TTL_MS = 5_000;
const DEFAULT_STALE_TARGETS_CACHE_TTL_MS = 60_000;
const FAST_PROVIDER_TARGETS_TIMEOUT_MS = 1_200;
const DEFAULT_STREAM_META_HEARTBEAT_MS = 2_000;

function normalizeStreamEpoch(raw) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) return null;
  return num >>> 0;
}

export function packStreamFrame({
  kind = STREAM_PNG_KIND,
  width,
  height,
  seq = 0,
  epoch = undefined,
  headerFormat = undefined,
  timestampMs = Date.now(),
  bytes,
}) {
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const out = Buffer.allocUnsafe(STREAM_HEADER_BYTES + payload.length);
  out[0] = STREAM_FRAME_MAGIC;
  out[1] = kind & 0xff;
  out.writeUInt16BE(Math.min(65535, Math.max(0, Math.round(width) || 0)), 2);
  out.writeUInt16BE(Math.min(65535, Math.max(0, Math.round(height) || 0)), 4);
  out.writeUInt16BE(seq & 0xffff, 6);
  const useEpochHeader = headerFormat === 'epoch-u32-v2'
    || (headerFormat !== 'v1' && epoch !== undefined && epoch !== null);
  if (useEpochHeader) {
    out.writeUInt32BE(Math.max(0, Math.trunc(Number(epoch) || 0)) >>> 0, 8);
    out.writeUInt32BE(Math.trunc(Number(timestampMs) || 0) >>> 0, 12);
  } else {
    out.writeDoubleBE(Number(timestampMs) || 0, 8);
  }
  payload.copy(out, STREAM_HEADER_BYTES);
  return out;
}

export function unpackStreamFrameHeader(buf, { headerFormat = 'epoch-u32-v2' } = {}) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < STREAM_HEADER_BYTES || b[0] !== STREAM_FRAME_MAGIC) return null;
  if (headerFormat === 'v1') {
    return {
      magic: b[0],
      kind: b[1],
      width: b.readUInt16BE(2),
      height: b.readUInt16BE(4),
      seq: b.readUInt16BE(6),
      timestampMs: b.readDoubleBE(8),
      headerBytes: STREAM_HEADER_BYTES,
    };
  }
  return {
    magic: b[0],
    kind: b[1],
    width: b.readUInt16BE(2),
    height: b.readUInt16BE(4),
    seq: b.readUInt16BE(6),
    epoch: b.readUInt32BE(8),
    timestampMsLow: b.readUInt32BE(12),
    headerBytes: STREAM_HEADER_BYTES,
  };
}

export function packPngStreamFrame({ width, height, seq = 0, epoch = undefined, headerFormat = undefined, timestampMs = Date.now(), pngBytes }) {
  return packStreamFrame({ kind: STREAM_PNG_KIND, width, height, seq, epoch, headerFormat, timestampMs, bytes: pngBytes });
}

function sleepMs(ms, signal) {
  const delay = Math.max(0, Math.round(Number(ms) || 0));
  if (delay === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('Aborted during wait'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, delay);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(signal.reason || new Error('Aborted'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function createCuaService({
  platform = process.platform,
  localDriver: injectedDriver = null,
  env = process.env,
  dataDir: initialDataDir = null,
  fastTargetsCacheTtlMs = DEFAULT_FAST_TARGETS_CACHE_TTL_MS,
  staleTargetsCacheTtlMs = DEFAULT_STALE_TARGETS_CACHE_TTL_MS,
  streamMetaHeartbeatMs = DEFAULT_STREAM_META_HEARTBEAT_MS,
} = {}) {
  const fastCacheTtlMs = Number.isFinite(fastTargetsCacheTtlMs) && fastTargetsCacheTtlMs >= 0
    ? fastTargetsCacheTtlMs
    : DEFAULT_FAST_TARGETS_CACHE_TTL_MS;
  const staleCacheTtlMs = Number.isFinite(staleTargetsCacheTtlMs) && staleTargetsCacheTtlMs >= fastCacheTtlMs
    ? staleTargetsCacheTtlMs
    : Math.max(fastCacheTtlMs, DEFAULT_STALE_TARGETS_CACHE_TTL_MS);
  const streamHeartbeatMs = Number.isFinite(streamMetaHeartbeatMs) && streamMetaHeartbeatMs >= 0
    ? streamMetaHeartbeatMs
    : DEFAULT_STREAM_META_HEARTBEAT_MS;

  let driver = injectedDriver;
  let activeDataDir = initialDataDir;
  let activeSettings = normalizeCuaSettings({});
  let selectedTargetId = null;
  let selectionLoadedFromDisk = false;

  const pinnedWindows = new Map();
  const targetLedger = new Map();
  const liveStreamSubscribers = new Set();

  let fastSummaryCache = { at: 0, gen: 0, value: null };
  let targetRefreshFlight = null;

  function emptyTargetsSnapshot(context = null) {
    return {
      selectedTargetId: selectedTargetId || 'local:primary',
      primaryMonitorId: 'local:monitor-0',
      virtualScreen: { x: 0, y: 0, width: 0, height: 0 },
      cursor: { x: 0, y: 0 },
      targets: [],
      providers: [],
      rejectedLeases: [],
      busDir: resolveCuaProviderBusDir({ env, context, dataDir: activeDataDir }),
    };
  }

  function overlayLiveLedger(snapshot) {
    if (!snapshot) return snapshot;
    const primaryId = snapshot.primaryMonitorId || 'local:monitor-0';
    const nextTargets = snapshot.targets.map((t) => {
      const ledger = targetLedger.get(canonicalLedgerKey(t.id, primaryId));
      if (!ledger) return t;
      return {
        ...t,
        takeoverActive: ledger.takeoverActive,
        controlledBy: ledger.controlledBy,
        takeoverReason: ledger.takeoverReason,
      };
    });
    const activeSel = selectedTargetId && nextTargets.some((t) => t.id === selectedTargetId)
      ? selectedTargetId
      : snapshot.selectedTargetId;
    return {
      ...snapshot,
      selectedTargetId: activeSel,
      targets: nextTargets,
    };
  }

  function raceTimeout(promise, ms, message) {
    let timer;
    const timeoutError = Object.assign(new Error(message), { code: 'PEEK_WAIT_BUDGET_ELAPSED' });
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(timeoutError), ms);
      timer.unref?.();
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
  }

  function triggerBackgroundTargetRefresh(context = null) {
    if (!targetRefreshFlight) {
      targetRefreshFlight = collectAllTargets({
        context,
        fast: false,
        providerTimeoutMs: FAST_PROVIDER_TARGETS_TIMEOUT_MS,
      })
        .then((inv) => {
          broadcastStreamEvent({
            type: 'targetsUpdated',
            selectedTargetId: inv.selectedTargetId,
            targets: inv.targets.map(stripInternalTargetFields),
          });
          return inv;
        })
        .finally(() => {
          targetRefreshFlight = null;
        });
      targetRefreshFlight.catch(() => {});
    }
    return targetRefreshFlight;
  }

  async function peekTargets({ context = null, maxAgeMs = 15_000, waitBudgetMs = 200, throwOnError = false } = {}) {
    await ensureSelectionLoaded(context);
    const hasCached = fastSummaryCache.value !== null;
    if (hasCached && Date.now() - fastSummaryCache.at < maxAgeMs) {
      return overlayLiveLedger(fastSummaryCache.value);
    }
    const flight = triggerBackgroundTargetRefresh(context);
    if (hasCached || waitBudgetMs <= 0) {
      return hasCached ? overlayLiveLedger(fastSummaryCache.value) : emptyTargetsSnapshot(context);
    }
    try {
      const fresh = await raceTimeout(flight, waitBudgetMs, 'cua peekTargets wait budget elapsed');
      return overlayLiveLedger(fresh);
    } catch (error) {
      if (fastSummaryCache.value) {
        return overlayLiveLedger(fastSummaryCache.value);
      }
      if (throwOnError && error?.code !== 'PEEK_WAIT_BUDGET_ELAPSED') {
        throw error;
      }
      return emptyTargetsSnapshot(context);
    }
  }

  function getDriver() {
    if (!driver) {
      driver = platform === 'win32'
        ? createWin32Bridge()
        : createUnixDriver({ platform });
    }
    return driver;
  }

  function resolveStateDir(context = null) {
    if (activeDataDir) return path.resolve(activeDataDir);
    const home = context?.kikiHome || env?.KIKI_HOME || env?.KIMI_CODE_HOME;
    if (home) return path.join(path.resolve(home), 'plugins', 'data', 'kiki-cua');
    return path.join(os.homedir(), '.kiki', 'plugins', 'data', 'kiki-cua');
  }

  async function ensureSelectionLoaded(context = null) {
    if (selectionLoadedFromDisk || selectedTargetId) return;
    selectionLoadedFromDisk = true;
    try {
      const stateFile = path.join(resolveStateDir(context), 'selected-target.json');
      const parsed = JSON.parse(await readFile(stateFile, 'utf8'));
      if (typeof parsed?.selectedTargetId === 'string' && parsed.selectedTargetId.trim()) {
        selectedTargetId = parsed.selectedTargetId.trim();
      }
    } catch {}
  }

  async function persistSelectedTarget(targetId, context = null) {
    selectedTargetId = targetId;
    selectionLoadedFromDisk = true;
    try {
      const dir = resolveStateDir(context);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'selected-target.json'),
        JSON.stringify({ selectedTargetId: targetId, updatedAtMs: Date.now() }, null, 2) + '\n',
        'utf8',
      );
    } catch {}
  }

  function canonicalLedgerKey(targetId, primaryMonitorId = 'local:monitor-0') {
    if (!targetId || targetId === 'local:primary') return primaryMonitorId;
    return targetId;
  }

  function getLedgerEntry(key) {
    let entry = targetLedger.get(key);
    if (!entry) {
      entry = {
        key,
        takeoverActive: false,
        controlledBy: 'agent',
        takeoverReason: null,
        takeoverUpdatedAtMs: 0,
        lastObservation: null,
        lastSyntheticCursor: null,
        lastAction: null,
      };
      targetLedger.set(key, entry);
    }
    return entry;
  }

  function broadcastStreamEvent(eventPayload) {
    for (const sub of liveStreamSubscribers) {
      try {
        sub.sendMeta(eventPayload);
      } catch {}
    }
  }

  async function collectAllTargets({ context = null, signal = null, fast = false, providerTimeoutMs = null } = {}) {
    await ensureSelectionLoaded(context);
    if (fast && fastSummaryCache.value) {
      const ageMs = Date.now() - fastSummaryCache.at;
      if (ageMs < fastCacheTtlMs) {
        return overlayLiveLedger(fastSummaryCache.value);
      }
      if (ageMs < staleCacheTtlMs) {
        triggerBackgroundTargetRefresh(context);
        return overlayLiveLedger(fastSummaryCache.value);
      }
    }

    const drv = getDriver();
    const monitorData = await drv.listMonitors({ signal });
    const monitors = Array.isArray(monitorData?.monitors) ? monitorData.monitors : [];
    const primaryMon = monitors.find((m) => m.primary) || monitors[0] || {
      id: 'local:monitor-0',
      index: 0,
      deviceName: 'Primary',
      primary: true,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      dpiX: 96,
      scaleFactor: 1,
    };
    const primaryId = primaryMon.id || 'local:monitor-0';

    const localTargets = [];
    const primaryLedger = getLedgerEntry(primaryId);

    localTargets.push({
      id: 'local:primary',
      aliasFor: primaryId,
      providerId: 'local',
      kind: 'local-display',
      label: `Primary Display (${primaryMon.bounds.width}×${primaryMon.bounds.height} @ ${Math.round((primaryMon.scaleFactor || 1) * 100)}%)`,
      platform,
      online: true,
      primary: true,
      takeoverActive: primaryLedger.takeoverActive,
      controlledBy: primaryLedger.controlledBy,
      takeoverReason: primaryLedger.takeoverReason,
      bounds: primaryMon.bounds,
      dimensions: {
        width: primaryMon.bounds.width,
        height: primaryMon.bounds.height,
        scaleFactor: primaryMon.scaleFactor || 1,
        dpi: primaryMon.dpiX || 96,
      },
      capabilities: ['screenshot', 'zoom', 'grid', 'som', 'click', 'move', 'drag', 'scroll', 'type', 'key', 'clipboard', 'takeover', 'windows'],
    });

    for (const mon of monitors) {
      const ledger = getLedgerEntry(mon.id);
      localTargets.push({
        id: mon.id,
        providerId: 'local',
        kind: 'local-display',
        label: `Display ${mon.index}${mon.primary ? ' · Primary' : ''} (${mon.bounds.width}×${mon.bounds.height} @ ${Math.round((mon.scaleFactor || 1) * 100)}%)`,
        platform,
        online: true,
        primary: Boolean(mon.primary),
        takeoverActive: ledger.takeoverActive,
        controlledBy: ledger.controlledBy,
        takeoverReason: ledger.takeoverReason,
        bounds: mon.bounds,
        dimensions: {
          width: mon.bounds.width,
          height: mon.bounds.height,
          scaleFactor: mon.scaleFactor || 1,
          dpi: mon.dpiX || 96,
        },
        capabilities: ['screenshot', 'zoom', 'grid', 'som', 'click', 'move', 'drag', 'scroll', 'type', 'key', 'clipboard', 'takeover', 'windows'],
      });
    }

    for (const [winTargetId, winMeta] of pinnedWindows) {
      const ledger = getLedgerEntry(winTargetId);
      localTargets.push({
        id: winTargetId,
        providerId: 'local',
        kind: 'local-window',
        hwnd: winMeta.hwnd,
        label: `Window: ${winMeta.title || winMeta.hwnd}`,
        platform,
        online: true,
        takeoverActive: ledger.takeoverActive,
        controlledBy: ledger.controlledBy,
        takeoverReason: ledger.takeoverReason,
        bounds: winMeta.bounds || { x: 0, y: 0, width: 1280, height: 800 },
        dimensions: {
          width: winMeta.bounds?.width || 1280,
          height: winMeta.bounds?.height || 800,
          scaleFactor: winMeta.scaleFactor || 1,
          dpi: winMeta.dpi || 96,
        },
        capabilities: ['screenshot', 'zoom', 'grid', 'som', 'click', 'move', 'drag', 'scroll', 'type', 'key', 'clipboard', 'takeover'],
      });
    }

    const busDir = resolveCuaProviderBusDir({ env, context, dataDir: activeDataDir });
    const discovery = await discoverCuaProviders({ busDir });
    const effectiveProviderTimeoutMs = Number.isFinite(providerTimeoutMs) && providerTimeoutMs > 0
      ? providerTimeoutMs
      : (fast ? FAST_PROVIDER_TARGETS_TIMEOUT_MS : undefined);
    const remoteTargetBatches = await Promise.all(
      discovery.providers.map(async (provider) => {
        try {
          const items = await fetchProviderTargets(provider, {
            signal,
            ...(effectiveProviderTimeoutMs ? { timeoutMs: effectiveProviderTimeoutMs } : {}),
          });
          return items.map((t) => {
            const ledger = getLedgerEntry(t.id);
            const takeoverActive = Boolean(t.takeoverActive || ledger.takeoverActive);
            if (t.takeoverActive !== undefined) {
              ledger.takeoverActive = Boolean(t.takeoverActive);
              ledger.controlledBy = t.takeoverActive ? 'human' : (t.controlledBy || 'agent');
            }
            return {
              ...t,
              takeoverActive,
              controlledBy: takeoverActive ? 'human' : (t.controlledBy || ledger.controlledBy || 'agent'),
              _provider: provider,
            };
          });
        } catch {
          return [];
        }
      }),
    );

    const remoteTargets = remoteTargetBatches.flat();
    const allTargets = [...localTargets, ...remoteTargets];

    if (!selectedTargetId || !allTargets.some((t) => t.id === selectedTargetId)) {
      if (selectedTargetId && selectedTargetId.startsWith('local:window:')) {
        const hwnd = selectedTargetId.slice('local:window:'.length);
        pinnedWindows.set(selectedTargetId, { hwnd, title: hwnd, bounds: { x: 0, y: 0, width: 1280, height: 800 } });
      } else {
        selectedTargetId = 'local:primary';
      }
    }

    const result = {
      selectedTargetId: selectedTargetId || 'local:primary',
      primaryMonitorId: primaryId,
      virtualScreen: monitorData?.virtualScreen || { x: 0, y: 0, width: primaryMon.bounds.width, height: primaryMon.bounds.height },
      cursor: monitorData?.cursor || { x: 0, y: 0 },
      targets: allTargets,
      providers: discovery.providers.map((p) => ({
        providerId: p.providerId,
        displayName: p.displayName,
        endpoint: p.endpoint,
        pid: p.pid,
        updatedAtMs: p.updatedAtMs,
        capabilities: p.capabilities,
      })),
      rejectedLeases: discovery.rejected,
      busDir,
    };

    fastSummaryCache = { at: Date.now(), gen: fastSummaryCache.gen + 1, value: result };
    return result;
  }

  async function resolveActiveTarget(requestedTargetId, { context = null, signal = null, fast = false } = {}) {
    const cacheGenBefore = fastSummaryCache.gen;
    let inventory = await collectAllTargets({ context, signal, fast });
    const servedFromCache = Boolean(fast && cacheGenBefore > 0 && fastSummaryCache.gen === cacheGenBefore);
    let wantedId = (typeof requestedTargetId === 'string' && requestedTargetId.trim())
      ? requestedTargetId.trim()
      : (inventory.selectedTargetId || 'local:primary');

    let target = inventory.targets.find((t) => t.id === wantedId);
    if (!target && servedFromCache) {
      fastSummaryCache.at = 0;
      inventory = await collectAllTargets({ context, signal, fast: false });
      wantedId = (typeof requestedTargetId === 'string' && requestedTargetId.trim())
        ? requestedTargetId.trim()
        : (inventory.selectedTargetId || 'local:primary');
      target = inventory.targets.find((t) => t.id === wantedId);
    }
    if (!target && wantedId.startsWith('local:window:')) {
      const hwnd = wantedId.slice('local:window:'.length);
      const winRes = await getDriver().listWindows('', { signal });
      const matched = (winRes?.windows || []).find((w) => String(w.hwnd).toLowerCase() === hwnd.toLowerCase());
      const meta = {
        hwnd: matched?.hwnd || hwnd,
        title: matched?.title || hwnd,
        bounds: matched?.bounds || { x: 0, y: 0, width: 1280, height: 800 },
        scaleFactor: matched?.scaleFactor || 1,
        dpi: matched?.dpi || 96,
      };
      pinnedWindows.set(wantedId, meta);
      fastSummaryCache.at = 0;
      inventory = await collectAllTargets({ context, signal, fast: false });
      target = inventory.targets.find((t) => t.id === wantedId);
    }

    if (!target) {
      throw new Error(`Unknown or offline CUA target "${wantedId}". Run cua_targets({ action: "list" }) to inspect available local displays and active remote providers.`);
    }

    const ledgerKey = canonicalLedgerKey(target.id, inventory.primaryMonitorId);
    const ledger = getLedgerEntry(ledgerKey);
    return { target, ledger, inventory };
  }

  function stripInternalTargetFields(t) {
    const { _provider, ...publicTarget } = t;
    return publicTarget;
  }

  async function applyTakeoverAction(args = {}, context = {}, { fromHumanPanel = false } = {}) {
    const signal = context?.signal;
    const { target, ledger } = await resolveActiveTarget(args?.targetId, { context, signal });
    const active = args?.takeoverActive !== undefined ? Boolean(args.takeoverActive) : true;
    const reason = typeof args?.reason === 'string' && args.reason.trim() ? args.reason.trim() : null;

    const currentlyHumanLocked = Boolean(
      (ledger.takeoverActive && ledger.controlledBy === 'human') ||
      (target.takeoverActive && (target.controlledBy || 'human') === 'human'),
    );

    if (!fromHumanPanel && !active && currentlyHumanLocked) {
      return {
        isError: true,
        output: JSON.stringify({
          ok: false,
          code: 'human_takeover_active',
          targetId: target.id,
          takeoverActive: true,
          controlledBy: 'human',
          reason: ledger.takeoverReason || 'Human Takeover is active on this target.',
          message: `Cannot release Human Takeover on "${target.id}" from an agent tool while held by the user. Ask the user to hand back control from the Preview Panel.`,
        }, null, 2),
      };
    }

    if (target._provider) {
      let remoteRes;
      try {
        remoteRes = await setProviderTakeover(target._provider, {
          targetId: target.id,
          active,
          holder: active ? 'human' : 'agent',
          reason: reason || undefined,
        }, { signal, fromHumanPanel: Boolean(fromHumanPanel) });
      } catch (err) {
        return {
          isError: true,
          output: JSON.stringify({
            ok: false,
            code: err?.code || 'provider_takeover_failed',
            message: err?.message || 'Remote provider takeover update failed.',
            targetId: target.id,
            takeoverActive: ledger.takeoverActive,
            controlledBy: ledger.controlledBy,
          }, null, 2),
        };
      }
      if (remoteRes?.ok === false && remoteRes?.code === 'human_takeover_active') {
        ledger.takeoverActive = true;
        ledger.controlledBy = 'human';
        return { isError: true, output: JSON.stringify(remoteRes, null, 2) };
      }
      if (!remoteRes || remoteRes.ok === false) {
        return {
          isError: true,
          output: JSON.stringify({
            ...(remoteRes && typeof remoteRes === 'object' ? remoteRes : {}),
            ok: false,
            code: remoteRes?.code || 'provider_takeover_failed',
            message: remoteRes?.message || remoteRes?.error || 'Remote provider takeover update failed.',
            targetId: target.id,
            takeoverActive: ledger.takeoverActive,
            controlledBy: ledger.controlledBy,
          }, null, 2),
        };
      }
      ledger.takeoverActive = Boolean(remoteRes?.takeoverActive ?? active);
      ledger.controlledBy = remoteRes?.controlledBy || (ledger.takeoverActive ? 'human' : 'agent');
    } else {
      ledger.takeoverActive = active;
      ledger.controlledBy = active ? 'human' : 'agent';
      if (active) {
        await getDriver().releaseAllInputs({ signal });
      } else {
        ledger.lastSyntheticCursor = null;
      }
    }
    ledger.takeoverReason = active ? reason : null;
    ledger.takeoverUpdatedAtMs = Date.now();

    broadcastStreamEvent({
      type: 'takeover',
      targetId: target.id,
      takeoverActive: ledger.takeoverActive,
      controlledBy: ledger.controlledBy,
      reason: ledger.takeoverReason,
    });

    return {
      output: JSON.stringify({
        ok: true,
        targetId: target.id,
        takeoverActive: ledger.takeoverActive,
        controlledBy: ledger.controlledBy,
        reason: ledger.takeoverReason,
      }, null, 2),
    };
  }

  async function executeTargetsTool(args = {}, context = {}) {
    const action = args?.action || 'list';
    const signal = context?.signal;

    if (action === 'list') {
      fastSummaryCache.at = 0;
      const inv = await collectAllTargets({ context, signal });
      return {
        output: JSON.stringify({
          ok: true,
          selectedTargetId: inv.selectedTargetId,
          virtualScreen: inv.virtualScreen,
          targets: inv.targets.map(stripInternalTargetFields),
          providers: inv.providers,
        }, null, 2),
      };
    }

    if (action === 'select') {
      const targetId = typeof args?.targetId === 'string' ? args.targetId.trim() : '';
      if (!targetId) {
        return { isError: true, output: JSON.stringify({ ok: false, code: 'missing_target_id', message: 'select requires targetId' }) };
      }
      const fastSelect = Boolean(args?.fast);
      const { target } = await resolveActiveTarget(targetId, { context, signal, fast: fastSelect });
      selectedTargetId = target.id;
      selectionLoadedFromDisk = true;
      if (fastSummaryCache.value) {
        fastSummaryCache.value = { ...fastSummaryCache.value, selectedTargetId: target.id };
      }
      if (fastSelect) {
        void persistSelectedTarget(target.id, context);
      } else {
        await persistSelectedTarget(target.id, context);
      }
      broadcastStreamEvent({ type: 'selected', selectedTargetId: target.id });
      return {
        output: JSON.stringify({
          ok: true,
          selectedTargetId: target.id,
          target: stripInternalTargetFields(target),
        }, null, 2),
      };
    }

    if (action === 'takeover') {
      return applyTakeoverAction(args, context, { fromHumanPanel: false });
    }

    return { isError: true, output: JSON.stringify({ ok: false, message: `Unsupported cua_targets action: ${String(action)}` }) };
  }

  async function captureTargetObservation({
    targetId,
    maxWidth,
    maxHeight,
    zoom = null,
    coordinateMode = 'normalized_1000',
    overlay = 'none',
    includeAccessibility = false,
    format = 'png',
    quality = 80,
    context = null,
    signal = null,
    localSignal = undefined,
    recordObservation = true,
    fastTargetLookup = false,
  } = {}) {
    const settings = normalizeCuaSettings(context?.settings ?? activeSettings);
    const mode = assertCoordinateMode(coordinateMode);
    const mw = Math.min(3840, Math.max(240, Math.round(Number(maxWidth) || settings.defaultMaxWidth || 1280)));
    const mh = Math.min(3840, Math.max(240, Math.round(Number(maxHeight) || 900)));
    const normalizedFormat = format === 'jpeg' || format === 'jpg' ? 'jpeg' : 'png';
    const clampedQuality = Math.min(95, Math.max(30, Math.round(Number(quality) || 80)));

    const { target, ledger } = await resolveActiveTarget(targetId, {
      context,
      signal,
      fast: Boolean(fastTargetLookup),
    });

    if (target._provider) {
      const obs = await observeProviderTarget(target._provider, {
        targetId: target.id,
        maxWidth: mw,
        maxHeight: mh,
        zoom: zoom || undefined,
        coordinateMode: mode,
        includeAccessibility: Boolean(includeAccessibility),
        ...(overlay !== 'grid' && normalizedFormat === 'jpeg'
          ? { format: 'jpeg', quality: clampedQuality }
          : {}),
      }, { signal });

      let imageBase64 = obs.imageBase64;
      let imageSize = obs.imageSize;
      const mimeType = obs.mimeType || 'image/png';
      if (overlay === 'grid' && imageBase64 && mimeType === 'image/png') {
        const gridded = applyGridOverlayToPng(Buffer.from(imageBase64, 'base64'));
        imageBase64 = gridded.toString('base64');
        const dim = parsePngDimensions(gridded);
        imageSize = { width: dim.width, height: dim.height };
      } else if (!imageSize && imageBase64 && mimeType === 'image/png') {
        const dim = parsePngDimensions(Buffer.from(imageBase64, 'base64'));
        imageSize = { width: dim.width, height: dim.height };
      }

      const logicalSize = obs.logicalSize || { width: target.dimensions.width, height: target.dimensions.height };
      const cropBounds = obs.cropBounds || null;
      if (obs.takeoverActive !== undefined) {
        ledger.takeoverActive = Boolean(obs.takeoverActive);
        ledger.controlledBy = ledger.takeoverActive ? 'human' : (obs.controlledBy || 'agent');
      }

      const capturedAtMs = obs.capturedAtMs || Date.now();
      if (recordObservation) {
        ledger.lastObservation = {
          capturedAtMs,
          imageBase64: imageBase64 || null,
          imageSize,
          logicalSize,
          targetOrigin: { x: 0, y: 0 },
          cropBounds,
          coordinateMode: mode,
        };
      }

      return {
        ok: true,
        targetId: target.id,
        providerId: target.providerId,
        capturedAtMs,
        mimeType,
        pixelHash: obs.pixelHash || undefined,
        imageBase64,
        imageSize,
        logicalSize,
        targetOrigin: { x: 0, y: 0 },
        cropBounds,
        cursor: obs.cursor || null,
        foregroundWindow: obs.foregroundWindow || null,
        takeoverActive: ledger.takeoverActive,
        controlledBy: ledger.controlledBy,
        coordinateMode: mode,
        overlay,
        accessibility: Array.isArray(obs.accessibility) ? obs.accessibility : [],
      };
    }

    const logicalSize = {
      width: target.dimensions.width,
      height: target.dimensions.height,
    };
    const cropBounds = zoom
      ? resolveZoomCropBounds(zoom, {
          coordinateMode: mode,
          logicalSize,
          lastObservation: ledger.lastObservation,
        })
      : null;

    const rawShot = await getDriver().capture({
      hwnd: target.kind === 'local-window' ? target.hwnd : '',
      originX: target.bounds.x,
      originY: target.bounds.y,
      targetW: logicalSize.width,
      targetH: logicalSize.height,
      hasCrop: Boolean(cropBounds),
      cropX: cropBounds?.x || 0,
      cropY: cropBounds?.y || 0,
      cropW: cropBounds?.width || logicalSize.width,
      cropH: cropBounds?.height || logicalSize.height,
      maxWidth: mw,
      maxHeight: mh,
      overlay,
      includeAccessibility: Boolean(includeAccessibility),
      format: normalizedFormat,
      quality: clampedQuality,
    }, { signal: localSignal !== undefined ? localSignal : signal });

    const capturedAtMs = Date.now();
    const actualMimeType = rawShot.mimeType || 'image/png';
    if (recordObservation) {
      ledger.lastObservation = {
        capturedAtMs,
        imageBase64: rawShot.imageBase64 || null,
        imageSize: rawShot.imageSize,
        logicalSize: rawShot.logicalSize,
        targetOrigin: rawShot.targetOrigin,
        cropBounds: rawShot.cropBounds || null,
        coordinateMode: mode,
      };
    }

    return {
      ok: true,
      targetId: target.id,
      providerId: 'local',
      capturedAtMs,
      mimeType: actualMimeType,
      pixelHash: rawShot.pixelHash || null,
      imageBase64: rawShot.imageBase64,
      imageSize: rawShot.imageSize,
      logicalSize: rawShot.logicalSize,
      targetOrigin: rawShot.targetOrigin,
      cropBounds: rawShot.cropBounds || null,
      cursor: rawShot.cursor,
      foregroundWindow: rawShot.foregroundWindow || null,
      takeoverActive: ledger.takeoverActive,
      controlledBy: ledger.controlledBy,
      coordinateMode: mode,
      overlay,
      accessibility: includeAccessibility || overlay === 'som' ? (rawShot.accessibility || []) : [],
    };
  }

  function formatObservationToolOutput(obs, extraFields = {}, imageIn = true) {
    const { imageBase64, ...summary } = obs;
    const textPayload = JSON.stringify({ ...extraFields, ...summary }, null, 2);
    if (imageIn === false || !imageBase64) {
      return { output: [{ type: 'text', text: textPayload }] };
    }
    return {
      output: [
        { type: 'text', text: textPayload },
        { type: 'image_url', imageUrl: { url: `data:image/png;base64,${imageBase64}` } },
      ],
    };
  }

  async function executeObserveTool(args = {}, context = {}) {
    const obs = await captureTargetObservation({
      targetId: args?.targetId,
      maxWidth: args?.maxWidth,
      maxHeight: args?.maxHeight,
      zoom: args?.zoom || null,
      coordinateMode: args?.coordinateMode || 'normalized_1000',
      overlay: args?.overlay || 'none',
      includeAccessibility: Boolean(args?.includeAccessibility),
      context,
      signal: context?.signal,
      recordObservation: true,
    });
    return formatObservationToolOutput(obs, {}, context?.imageIn !== false);
  }

  async function maybeRefineWithGrounding(action, { target, settings, ledger, context, signal }) {
    if (!settings.groundingEndpoint || !action.label) return action;
    try {
      if (!ledger.lastObservation?.imageBase64 && target?.id) {
        await captureTargetObservation({
          targetId: target.id,
          context,
          signal,
          recordObservation: true,
        });
      }
      const frameBase64 = ledger.lastObservation?.imageBase64;
      if (!frameBase64) return action;

      const base = settings.groundingEndpoint.replace(/\/+$/, '');
      const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: settings.groundingModel || 'grounding-default',
          temperature: 0,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: `Return JSON {"x": <0..1000>, "y": <0..1000>} in normalized_1000 image coordinates for UI target: ${action.label}`,
                },
                {
                  type: 'image_url',
                  image_url: { url: `data:image/png;base64,${frameBase64}` },
                },
              ],
            },
          ],
        }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6_000)]) : AbortSignal.timeout(6_000),
      });
      if (!res.ok) return action;
      const body = await res.json();
      const content = body?.choices?.[0]?.message?.content || '';
      const match = /\{[\s\S]*?"x"\s*:\s*(\d+(?:\.\d+)?)[\s\S]*?"y"\s*:\s*(\d+(?:\.\d+)?)[\s\S]*?\}/.exec(content);
      if (!match) return action;
      return {
        ...action,
        x: Number(match[1]),
        y: Number(match[2]),
        _groundingRefined: true,
        _coordinateModeOverride: 'normalized_1000',
        _zoomRelativeOverride: Boolean(ledger.lastObservation?.cropBounds),
      };
    } catch {
      return action;
    }
  }

  async function checkLocalTakeoverGuard({ target, ledger, settings, executedCount, signal }) {
    if (ledger.takeoverActive) {
      await getDriver().releaseAllInputs({ signal });
      return {
        tripped: true,
        payload: {
          ok: false,
          code: 'human_takeover_active',
          targetId: target.id,
          takeoverActive: true,
          controlledBy: 'human',
          reason: ledger.takeoverReason || 'Manual Human Takeover lock is active.',
          executed: executedCount,
          message: `Action aborted: target "${target.id}" is currently under Human Takeover control. Wait for the user or ask before passing overrideHumanTakeover=true.`,
        },
      };
    }

    if (ledger.lastSyntheticCursor && settings.takeoverThresholdPx > 0) {
      const cur = await getDriver().getCursorPos({ signal });
      const dist = Math.hypot(cur.x - ledger.lastSyntheticCursor.screenX, cur.y - ledger.lastSyntheticCursor.screenY);
      if (dist > settings.takeoverThresholdPx) {
        ledger.takeoverActive = true;
        ledger.controlledBy = 'human';
        ledger.takeoverReason = `Physical mouse moved ${Math.round(dist)}px (> ${settings.takeoverThresholdPx}px threshold)`;
        ledger.takeoverUpdatedAtMs = Date.now();
        fastSummaryCache.at = 0;
        await getDriver().releaseAllInputs({ signal });

        broadcastStreamEvent({
          type: 'takeover',
          targetId: target.id,
          takeoverActive: true,
          controlledBy: 'human',
          reason: ledger.takeoverReason,
        });

        return {
          tripped: true,
          payload: {
            ok: false,
            code: 'human_takeover_active',
            targetId: target.id,
            takeoverActive: true,
            controlledBy: 'human',
            displacementPx: Math.round(dist),
            thresholdPx: settings.takeoverThresholdPx,
            cursor: cur,
            lastSyntheticCursor: {
              x: ledger.lastSyntheticCursor.screenX,
              y: ledger.lastSyntheticCursor.screenY,
            },
            executed: executedCount,
            message: `Human Takeover automatically engaged: physical cursor moved ${Math.round(dist)}px away from the last agent cursor position (threshold ${settings.takeoverThresholdPx}px). Remaining actions were aborted.`,
          },
        };
      }
    }

    return { tripped: false };
  }

  async function executeActTool(args = {}, context = {}) {
    const signal = context?.signal;
    const settings = normalizeCuaSettings(context?.settings ?? activeSettings);
    const rawActions = Array.isArray(args?.actions) ? args.actions : [];
    if (rawActions.length === 0 || rawActions.length > 16) {
      return {
        isError: true,
        output: JSON.stringify({ ok: false, code: 'invalid_actions', message: 'cua_act requires 1..16 actions.' }),
      };
    }

    const coordinateMode = assertCoordinateMode(args?.coordinateMode || 'normalized_1000');
    const zoomRelative = Boolean(args?.zoomRelative);
    const observeAfter = args?.observeAfter !== undefined ? Boolean(args.observeAfter) : true;
    const settleMs = args?.settleMs !== undefined ? Math.min(5000, Math.max(0, Math.round(Number(args.settleMs)))) : 180;
    // Agent tool calls may never silently bypass or clear a human-held takeover lock.
    const overrideHumanTakeover = false;

    const { target, ledger } = await resolveActiveTarget(args?.targetId, { context, signal });

    if (ledger.takeoverActive) {
      return {
        isError: true,
        output: JSON.stringify({
          ok: false,
          code: 'human_takeover_active',
          targetId: target.id,
          takeoverActive: true,
          controlledBy: 'human',
          reason: ledger.takeoverReason || 'Human Takeover is active on this target.',
          executed: 0,
          message: `Action blocked: target "${target.id}" is locked under Human Takeover. Wait for the user to release takeover in the Preview Panel.`,
        }, null, 2),
      };
    }

    const logicalSize = ledger.lastObservation?.logicalSize || {
      width: target.dimensions.width,
      height: target.dimensions.height,
    };
    const targetOrigin = target._provider
      ? { x: 0, y: 0 }
      : (ledger.lastObservation?.targetOrigin || { x: target.bounds.x, y: target.bounds.y });

    const refinedActions = [];
    for (const item of rawActions) {
      refinedActions.push(await maybeRefineWithGrounding(item, { target, settings, ledger, context, signal }));
    }

    const anyGroundingRefined = refinedActions.some((a) => a._groundingRefined);
    const { actions: resolvedActions, lastPoint } = resolveActionsGeometry(refinedActions, {
      coordinateMode,
      zoomRelative,
      logicalSize,
      targetOrigin,
      lastObservation: ledger.lastObservation,
    });

    if (target._provider) {
      const remapToTargetPx = zoomRelative || coordinateMode === 'image_pixels' || anyGroundingRefined;
      const wireActions = resolvedActions.map((act) => {
        const { resolvedPoint, resolvedStart, resolvedEnd, _groundingRefined, _coordinateModeOverride, _zoomRelativeOverride, key, keys, ...rest } = act;
        const normalizedKeys = keys !== undefined ? keys : key;
        const out = { ...rest };
        if (act.kind === 'key') out.keys = normalizedKeys;
        if (act.kind === 'hold_key') out.key = typeof key === 'string' ? key : (Array.isArray(keys) ? keys[0] : '');
        if (remapToTargetPx) {
          if (resolvedPoint) {
            out.x = resolvedPoint.targetX;
            out.y = resolvedPoint.targetY;
          }
          if (resolvedStart && resolvedEnd) {
            out.startX = resolvedStart.targetX;
            out.startY = resolvedStart.targetY;
            out.endX = resolvedEnd.targetX;
            out.endY = resolvedEnd.targetY;
          }
        }
        return out;
      });

      const remoteActRes = await actProviderTarget(target._provider, {
        targetId: target.id,
        coordinateMode: remapToTargetPx ? 'target_pixels' : coordinateMode,
        actions: wireActions,
        overrideHumanTakeover,
      }, { signal, fromHumanPanel: false });

      if (!remoteActRes?.ok && remoteActRes?.code === 'human_takeover_active') {
        ledger.takeoverActive = true;
        ledger.controlledBy = 'human';
        fastSummaryCache.at = 0;
        broadcastStreamEvent({
          type: 'takeover',
          targetId: target.id,
          takeoverActive: true,
          controlledBy: 'human',
        });
        return { isError: true, output: JSON.stringify(remoteActRes, null, 2) };
      }

      const failedRemoteStep = Array.isArray(remoteActRes?.results)
        ? remoteActRes.results.find((r) => r?.ok === false)
        : null;
      if (!remoteActRes || remoteActRes.ok === false || failedRemoteStep) {
        return {
          isError: true,
          output: JSON.stringify({
            ...(remoteActRes && typeof remoteActRes === 'object' ? remoteActRes : {}),
            ok: false,
            code: remoteActRes?.code || failedRemoteStep?.code || 'provider_action_failed',
            message: remoteActRes?.message || remoteActRes?.error || failedRemoteStep?.message || failedRemoteStep?.error || 'Remote provider action failed.',
            targetId: target.id,
          }, null, 2),
        };
      }

      if (lastPoint) {
        ledger.lastAction = {
          kind: resolvedActions.at(-1)?.kind || 'act',
          normX: lastPoint.normX,
          normY: lastPoint.normY,
          startNormX: lastPoint.startNormX,
          startNormY: lastPoint.startNormY,
          atMs: Date.now(),
        };
        broadcastStreamEvent({ type: 'action', targetId: target.id, lastAction: ledger.lastAction });
      }

      if (!observeAfter) {
        return { output: JSON.stringify(remoteActRes, null, 2) };
      }

      await sleepMs(settleMs, signal);
      const postObs = await captureTargetObservation({
        targetId: target.id,
        maxWidth: settings.defaultMaxWidth,
        context,
        signal,
        recordObservation: true,
      });
      return formatObservationToolOutput(postObs, {
        actionResult: {
          executed: remoteActRes.executed ?? wireActions.length,
          results: remoteActRes.results ?? [],
          lastPoint: remoteActRes.lastPoint ?? lastPoint,
        },
      }, context?.imageIn !== false);
    }

    const drv = getDriver();
    const results = [];
    let executed = 0;

    for (const act of resolvedActions) {
      signal?.throwIfAborted?.();
      if (!overrideHumanTakeover) {
        const guard = await checkLocalTakeoverGuard({
          target,
          ledger,
          settings,
          executedCount: executed,
          signal,
        });
        if (guard.tripped) {
          return { isError: true, output: JSON.stringify(guard.payload, null, 2) };
        }
      }

      let stepRes = null;
      switch (act.kind) {
        case 'click': {
          const pt = act.resolvedPoint;
          stepRes = await drv.mouseClick({
            screenX: pt.screenX,
            screenY: pt.screenY,
            button: act.button || 'left',
            count: act.count || 1,
            modifiers: act.modifiers || [],
          }, { signal });
          break;
        }
        case 'move': {
          const pt = act.resolvedPoint;
          const cursor = await drv.mouseMove(pt.screenX, pt.screenY, { signal });
          stepRes = { blocked: false, cursor };
          break;
        }
        case 'mouse_down': {
          const pt = act.resolvedPoint;
          stepRes = await drv.mouseDown({
            hasCoords: Boolean(pt),
            screenX: pt?.screenX || 0,
            screenY: pt?.screenY || 0,
            button: act.button || 'left',
          }, { signal });
          break;
        }
        case 'mouse_up': {
          const pt = act.resolvedPoint;
          stepRes = await drv.mouseUp({
            hasCoords: Boolean(pt),
            screenX: pt?.screenX || 0,
            screenY: pt?.screenY || 0,
            button: act.button || 'left',
          }, { signal });
          break;
        }
        case 'drag': {
          stepRes = await drv.mouseDrag({
            startX: act.resolvedStart.screenX,
            startY: act.resolvedStart.screenY,
            endX: act.resolvedEnd.screenX,
            endY: act.resolvedEnd.screenY,
            button: act.button || 'left',
            durationMs: act.durationMs || 220,
          }, { signal });
          break;
        }
        case 'scroll': {
          const pt = act.resolvedPoint;
          stepRes = await drv.mouseScroll({
            screenX: pt.screenX,
            screenY: pt.screenY,
            deltaX: Number(act.deltaX) || 0,
            deltaY: Number(act.deltaY) || 0,
          }, { signal });
          break;
        }
        case 'type': {
          stepRes = await drv.typeText({
            text: act.text ?? '',
            mode: act.mode || 'auto',
            submit: Boolean(act.submit),
          }, { signal });
          break;
        }
        case 'key': {
          const chordInput = act.keys !== undefined ? act.keys : act.key;
          stepRes = await drv.keyChord(chordInput, { signal });
          break;
        }
        case 'hold_key': {
          const holdInput = act.key || (Array.isArray(act.keys) ? act.keys[0] : '');
          stepRes = await drv.holdKey(holdInput, act.durationMs || 250, { signal });
          break;
        }
        case 'wait': {
          const waitDur = Math.min(10000, Math.max(0, Number(act.durationMs) || 250));
          await sleepMs(waitDur, signal);
          stepRes = { blocked: false, waitedMs: waitDur };
          break;
        }
        case 'clipboard_get': {
          const clip = await drv.clipboardGet({ signal });
          stepRes = { blocked: false, text: clip?.text ?? '' };
          break;
        }
        case 'clipboard_set': {
          await drv.clipboardSet(act.text ?? '', { signal });
          stepRes = { blocked: false, length: String(act.text ?? '').length };
          break;
        }
        default:
          throw new Error(`Unsupported action kind: ${String(act.kind)}`);
      }

      if (stepRes?.blocked && stepRes?.code === 'uipi_elevated_window') {
        await drv.releaseAllInputs({ signal });
        return {
          isError: true,
          output: JSON.stringify({
            ok: false,
            code: 'uipi_elevated_window',
            targetId: target.id,
            executed,
            window: {
              hwnd: stepRes.hwnd,
              title: stepRes.title,
              processName: stepRes.processName,
              pid: stepRes.pid,
            },
            message: `${stepRes.message} Ask the user to complete this step in the elevated window, relaunch the target app without elevation, or switch focus via cua_windows.`,
          }, null, 2),
        };
      }

      if (stepRes?.cursor && Number.isFinite(stepRes.cursor.x) && Number.isFinite(stepRes.cursor.y)) {
        ledger.lastSyntheticCursor = {
          screenX: stepRes.cursor.x,
          screenY: stepRes.cursor.y,
          atMs: Date.now(),
        };
      }

      executed += 1;
      results.push({
        kind: act.kind,
        ...(act.resolvedPoint ? { point: { x: act.resolvedPoint.targetX, y: act.resolvedPoint.targetY, screenX: act.resolvedPoint.screenX, screenY: act.resolvedPoint.screenY } } : {}),
        ...(act.kind === 'clipboard_get' ? { text: stepRes.text } : {}),
        ...(act.kind === 'type' ? { mode: stepRes.mode, length: stepRes.length } : {}),
      });
    }

    if (lastPoint) {
      ledger.lastAction = {
        kind: resolvedActions.at(-1)?.kind || 'act',
        normX: lastPoint.normX,
        normY: lastPoint.normY,
        startNormX: lastPoint.startNormX,
        startNormY: lastPoint.startNormY,
        atMs: Date.now(),
      };
      broadcastStreamEvent({ type: 'action', targetId: target.id, lastAction: ledger.lastAction });
    }

    const actSummary = {
      ok: true,
      targetId: target.id,
      executed,
      results,
      lastPoint,
      takeoverActive: ledger.takeoverActive,
    };

    if (!observeAfter) {
      return { output: JSON.stringify(actSummary, null, 2) };
    }

    await sleepMs(settleMs, signal);
    const postObs = await captureTargetObservation({
      targetId: target.id,
      maxWidth: settings.defaultMaxWidth,
      context,
      signal,
      recordObservation: true,
    });
    return formatObservationToolOutput(postObs, { actionResult: actSummary }, context?.imageIn !== false);
  }

  async function executeWindowsTool(args = {}, context = {}) {
    const action = args?.action || 'list';
    const signal = context?.signal;
    const drv = getDriver();

    if (action === 'list') {
      const res = await drv.listWindows(args?.query || '', { signal });
      return {
        output: JSON.stringify({
          ok: true,
          count: res.windows.length,
          windows: res.windows,
        }, null, 2),
      };
    }

    const rawHandle = args?.hwnd || args?.windowId;
    if (!rawHandle || typeof rawHandle !== 'string' || !rawHandle.trim()) {
      return {
        isError: true,
        output: JSON.stringify({ ok: false, code: 'missing_hwnd', message: `${action} requires hwnd or windowId.` }),
      };
    }

    const win = action === 'focus'
      ? await drv.focusWindow(rawHandle.trim(), { signal })
      : await drv.restoreWindow(rawHandle.trim(), { signal });

    let pinnedTargetId = null;
    if (args?.pinTarget && win?.hwnd) {
      pinnedTargetId = `local:window:${win.hwnd}`;
      pinnedWindows.set(pinnedTargetId, {
        hwnd: win.hwnd,
        title: win.title || win.hwnd,
        bounds: win.bounds,
        scaleFactor: win.scaleFactor || 1,
        dpi: win.dpi || 96,
      });
      fastSummaryCache.at = 0;
    }

    return {
      output: JSON.stringify({
        ok: true,
        action,
        window: win,
        ...(pinnedTargetId ? { pinnedTargetId } : {}),
      }, null, 2),
    };
  }

  async function performPanelHumanAction(body = {}, context = {}, { fromHumanPanel = false } = {}) {
    const trustedHumanPanel = fromHumanPanel === true;
    const { target, ledger } = await resolveActiveTarget(body.targetId, { context });

    const kind = body.kind || 'click';
    let actions = [];
    if (kind === 'click') {
      actions = [{
        kind: 'click',
        x: Number(body.normX ?? body.x) || 0,
        y: Number(body.normY ?? body.y) || 0,
        button: body.button || 'left',
        count: body.count || 1,
        ...(Array.isArray(body.modifiers) && body.modifiers.length > 0 ? { modifiers: body.modifiers } : {}),
      }];
    } else if (kind === 'drag') {
      actions = [{
        kind: 'drag',
        startX: Number(body.startNormX ?? body.startX) || 0,
        startY: Number(body.startNormY ?? body.startY) || 0,
        endX: Number(body.endNormX ?? body.endX) || 0,
        endY: Number(body.endNormY ?? body.endY) || 0,
        button: body.button || 'left',
        durationMs: body.durationMs || 180,
      }];
    } else if (kind === 'scroll') {
      actions = [{
        kind: 'scroll',
        x: Number(body.normX ?? body.x ?? 500),
        y: Number(body.normY ?? body.y ?? 500),
        deltaX: Number(body.deltaX) || 0,
        deltaY: Number(body.deltaY) || 0,
      }];
    } else if (kind === 'key') {
      actions = [{
        kind: 'key',
        ...(body.keys !== undefined ? { keys: body.keys } : { key: String(body.key || '') }),
      }];
    } else if (kind === 'paste') {
      actions = [{
        kind: 'type',
        text: String(body.text || ''),
        mode: 'clipboard',
        submit: Boolean(body.submit),
      }];
    } else if (kind === 'type') {
      actions = [{
        kind: 'type',
        text: String(body.text || ''),
        mode: body.mode || 'auto',
        submit: Boolean(body.submit),
      }];
    } else {
      return {
        ok: false,
        code: 'invalid_action',
        message: `Unsupported panel action kind: ${String(kind)}`,
        targetId: target.id,
        takeoverActive: ledger.takeoverActive,
        controlledBy: ledger.controlledBy,
      };
    }

    if (!ledger.takeoverActive) {
      const takeoverRes = await applyTakeoverAction({
        targetId: target.id,
        takeoverActive: true,
        reason: 'Interactive input from Computer Preview',
      }, context, { fromHumanPanel: trustedHumanPanel });
      if (takeoverRes.isError) {
        const parsed = JSON.parse(takeoverRes.output);
        return {
          ...parsed,
          ok: false,
          targetId: target.id,
          takeoverActive: ledger.takeoverActive,
          controlledBy: ledger.controlledBy,
        };
      }
    }

    const logicalSize = { width: target.dimensions.width, height: target.dimensions.height };
    const targetOrigin = target._provider ? { x: 0, y: 0 } : { x: target.bounds.x, y: target.bounds.y };
    const { actions: resolved, lastPoint } = resolveActionsGeometry(actions, {
      coordinateMode: 'normalized_1000',
      zoomRelative: false,
      logicalSize,
      targetOrigin,
    });

    if (target._provider) {
      let remoteRes;
      try {
        remoteRes = await actProviderTarget(target._provider, {
          targetId: target.id,
          coordinateMode: 'normalized_1000',
          actions,
          overrideHumanTakeover: trustedHumanPanel,
        }, { fromHumanPanel: trustedHumanPanel });
      } catch (err) {
        return {
          ok: false,
          code: err?.code || 'provider_action_failed',
          message: err?.message || 'Remote provider action failed.',
          ...(Number.isInteger(err?.status) ? { httpStatus: err.status } : {}),
          targetId: target.id,
          takeoverActive: ledger.takeoverActive,
          controlledBy: ledger.controlledBy,
        };
      }
      const failedStep = Array.isArray(remoteRes?.results)
        ? remoteRes.results.find((r) => r?.ok === false)
        : null;
      if (!remoteRes || remoteRes.ok === false || failedStep) {
        return {
          ok: false,
          code: remoteRes?.code || failedStep?.code || 'provider_action_failed',
          message: remoteRes?.message || remoteRes?.error || failedStep?.message || failedStep?.error || 'Remote provider action failed.',
          ...(Number.isInteger(remoteRes?.httpStatus) ? { httpStatus: remoteRes.httpStatus } : {}),
          targetId: target.id,
          takeoverActive: ledger.takeoverActive,
          controlledBy: ledger.controlledBy,
          ...(remoteRes?.executed !== undefined ? { executed: remoteRes.executed } : {}),
          ...(Array.isArray(remoteRes?.results) ? { results: remoteRes.results } : {}),
        };
      }
    } else {
      const drv = getDriver();
      for (const act of resolved) {
        let stepRes = null;
        if (act.kind === 'click') {
          stepRes = await drv.mouseClick({
            screenX: act.resolvedPoint.screenX,
            screenY: act.resolvedPoint.screenY,
            button: act.button,
            count: act.count,
            modifiers: act.modifiers || [],
          });
        } else if (act.kind === 'drag') {
          stepRes = await drv.mouseDrag({
            startX: act.resolvedStart.screenX,
            startY: act.resolvedStart.screenY,
            endX: act.resolvedEnd.screenX,
            endY: act.resolvedEnd.screenY,
            button: act.button,
            durationMs: act.durationMs,
          });
        } else if (act.kind === 'scroll') {
          stepRes = await drv.mouseScroll({
            screenX: act.resolvedPoint.screenX,
            screenY: act.resolvedPoint.screenY,
            deltaX: act.deltaX,
            deltaY: act.deltaY,
          });
        } else if (act.kind === 'key') {
          stepRes = await drv.keyChord(act.keys !== undefined ? act.keys : act.key);
        } else if (act.kind === 'type') {
          stepRes = await drv.typeText({ text: act.text, mode: act.mode || 'auto', submit: act.submit });
        }
        if (stepRes?.blocked || stepRes?.ok === false) {
          if (stepRes.blocked && stepRes.code === 'uipi_elevated_window') {
            await drv.releaseAllInputs();
          }
          return {
            ok: false,
            code: stepRes.code || 'action_blocked',
            message: stepRes.message || stepRes.error || 'Local action failed.',
            targetId: target.id,
            takeoverActive: ledger.takeoverActive,
            controlledBy: ledger.controlledBy,
          };
        }
      }
    }

    if (lastPoint) {
      ledger.lastAction = {
        kind,
        normX: lastPoint.normX,
        normY: lastPoint.normY,
        startNormX: lastPoint.startNormX,
        startNormY: lastPoint.startNormY,
        atMs: Date.now(),
      };
      broadcastStreamEvent({ type: 'action', targetId: target.id, lastAction: ledger.lastAction });
    }
    for (const sub of liveStreamSubscribers) {
      try {
        sub.nudgeFrame?.(target.id);
      } catch {}
    }

    return {
      ok: true,
      targetId: target.id,
      takeoverActive: ledger.takeoverActive,
      controlledBy: ledger.controlledBy,
      lastAction: ledger.lastAction,
    };
  }

  async function handlePanelRequest(action, args = {}, context = {}, options = {}) {
    const body = args && typeof args === 'object' ? args : {};
    const fromHumanPanel = options?.fromHumanPanel === true;
    if (context?.settings) {
      activeSettings = normalizeCuaSettings(context.settings);
    }

    if (action === 'state') {
      const inv = await collectAllTargets({
        context,
        fast: Boolean(body.fast),
        providerTimeoutMs: FAST_PROVIDER_TARGETS_TIMEOUT_MS,
      });
      const activeTarget = inv.targets.find((t) => t.id === inv.selectedTargetId) || inv.targets[0];
      const ledger = activeTarget ? getLedgerEntry(canonicalLedgerKey(activeTarget.id, inv.primaryMonitorId)) : null;
      return {
        ok: true,
        selectedTargetId: inv.selectedTargetId,
        targets: inv.targets.map(stripInternalTargetFields),
        providers: inv.providers,
        virtualScreen: inv.virtualScreen,
        takeoverActive: Boolean(ledger?.takeoverActive),
        controlledBy: ledger?.controlledBy || 'agent',
        takeoverReason: ledger?.takeoverReason || null,
        lastAction: ledger?.lastAction || null,
      };
    }

    if (action === 'select') {
      const res = await executeTargetsTool({
        action: 'select',
        targetId: body.targetId,
        fast: body.fast !== false,
      }, context);
      return JSON.parse(res.output);
    }

    if (action === 'takeover') {
      const nextActive = Boolean(body.active ?? body.takeoverActive);
      const res = await applyTakeoverAction({
        targetId: body.targetId,
        takeoverActive: nextActive,
        reason: body.reason || (nextActive ? 'Locked from Computer Preview' : null),
      }, context, { fromHumanPanel });
      return JSON.parse(res.output);
    }

    if (action === 'frame') {
      const obs = await captureTargetObservation({
        targetId: body.targetId,
        maxWidth: body.maxWidth || 1280,
        maxHeight: body.maxHeight || 900,
        overlay: 'none',
        context,
        recordObservation: false,
        fastTargetLookup: true,
      });
      const cursorNorm = obs.cursor && obs.logicalSize
        ? targetPixelsToNormalized1000(
            obs.cursor.x - (obs.targetOrigin?.x || 0),
            obs.cursor.y - (obs.targetOrigin?.y || 0),
            obs.logicalSize,
          )
        : null;
      const inv = fastSummaryCache.value || await collectAllTargets({ context, fast: true });
      const ledger = getLedgerEntry(canonicalLedgerKey(obs.targetId, inv.primaryMonitorId));
      return {
        ok: true,
        targetId: obs.targetId,
        dataUrl: `data:image/png;base64,${obs.imageBase64}`,
        imageSize: obs.imageSize,
        logicalSize: obs.logicalSize,
        cursorNorm,
        foregroundWindow: obs.foregroundWindow,
        takeoverActive: ledger.takeoverActive,
        controlledBy: ledger.controlledBy,
        lastAction: ledger.lastAction,
        capturedAtMs: obs.capturedAtMs,
      };
    }

    if (action === 'action') {
      return performPanelHumanAction(body, context, { fromHumanPanel });
    }

    if (action === 'windows') {
      const res = await executeWindowsTool(body, context);
      return JSON.parse(res.output);
    }

    return { ok: false, error: `Unsupported CUA panel action: ${String(action)}` };
  }

  async function openPanelStream(stream, args = {}, session, context = {}) {
    if (stream !== 'screen') {
      throw new Error(`Unsupported CUA panel stream: ${String(stream)}`);
    }
    const body = args && typeof args === 'object' ? args : {};
    let currentTargetId = body.targetId || selectedTargetId || 'local:primary';
    const maxWidth = Math.min(2560, Math.max(480, Math.round(Number(body.maxWidth) || 1280)));
    const intervalMs = Math.min(2000, Math.max(50, Math.round(1000 / (Number(body.fps) || 16))));

    const { target, ledger } = await resolveActiveTarget(currentTargetId, {
      context,
      signal: session.signal,
      fast: true,
    });
    currentTargetId = target.id;

    let closed = false;
    let paused = false;
    let seq = 0;
    let inFlight = false;
    let loopTimer = null;
    let loopScheduledAtMs = 0;
    let lastSentFrameHash = null;
    let lastSentTargetId = null;
    let lastSentImageSize = null;
    let lastSentLogicalSize = null;
    let lastSentTakeoverActive = null;
    let lastSentControlledBy = null;
    let lastMetaSentAtMs = 0;
    let forceFrame = true;
    const useEpochHeader = body.headerFormat === 'epoch-u32-v2'
      || body.epoch !== undefined
      || body.switchEpoch !== undefined;
    let targetEpoch = normalizeStreamEpoch(body.epoch ?? body.switchEpoch) ?? 0;
    let pendingNudgeSeq = 0;
    let satisfiedNudgeSeq = 0;
    let activeCaptureAbort = null;

    function scheduleNextFrame(delayMs) {
      if (closed || paused || session.signal?.aborted) return;
      if (loopTimer) {
        clearTimeout(loopTimer);
        loopTimer = null;
        loopScheduledAtMs = 0;
      }
      const clampedDelay = Math.max(0, Math.round(delayMs));
      loopScheduledAtMs = Date.now() + clampedDelay;
      loopTimer = setTimeout(() => {
        loopTimer = null;
        loopScheduledAtMs = 0;
        void pushFrameOnce();
      }, clampedDelay);
      loopTimer.unref?.();
    }

    const subscriber = {
      sendMeta(meta) {
        if (closed) return;
        session.sendText(meta);
      },
      nudgeFrame(targetId) {
        if (closed || (targetId && targetId !== currentTargetId)) return;
        pendingNudgeSeq += 1;
        if (!inFlight && !paused) {
          if (!loopTimer || loopScheduledAtMs > Date.now() + 16) {
            scheduleNextFrame(16);
          }
        }
      },
    };
    liveStreamSubscribers.add(subscriber);

    async function pushFrameOnce() {
      if (closed || paused || inFlight || session.signal?.aborted) return;
      if (typeof session.bufferedAmount === 'function' && session.bufferedAmount() > 1.5 * 1024 * 1024) {
        scheduleNextFrame(intervalMs * 2);
        return;
      }
      inFlight = true;
      const frameTargetId = currentTargetId;
      const epochAtStart = targetEpoch;
      const nudgeSeqAtStart = pendingNudgeSeq;
      const forceAtStart = forceFrame || nudgeSeqAtStart > satisfiedNudgeSeq;
      let captureSucceeded = false;
      const captureAbort = new AbortController();
      activeCaptureAbort = captureAbort;
      const captureSignal = session.signal
        ? AbortSignal.any([session.signal, captureAbort.signal])
        : captureAbort.signal;

      try {
        const obs = await captureTargetObservation({
          targetId: frameTargetId,
          maxWidth,
          maxHeight: 1080,
          overlay: 'none',
          format: 'jpeg',
          quality: 82,
          context,
          signal: captureSignal,
          localSignal: session.signal,
          recordObservation: false,
          fastTargetLookup: true,
        });
        if (closed || session.signal?.aborted || captureAbort.signal.aborted) return;
        if (frameTargetId !== currentTargetId || targetEpoch !== epochAtStart) return;
        captureSucceeded = true;

        const frameBytes = Buffer.from(obs.imageBase64, 'base64');
        const isJpeg = obs.mimeType === 'image/jpeg'
          || (frameBytes.length >= 2 && frameBytes[0] === 0xff && frameBytes[1] === 0xd8);
        const frameKind = isJpeg ? STREAM_JPEG_KIND : STREAM_PNG_KIND;
        const frameHash = createHash('sha256').update(frameBytes).digest('hex');
        const takeoverActive = Boolean(obs.takeoverActive);
        const controlledBy = obs.controlledBy || (takeoverActive ? 'human' : 'agent');

        const targetChanged = obs.targetId !== lastSentTargetId;
        const sizeChanged = !lastSentImageSize
          || lastSentImageSize.width !== obs.imageSize?.width
          || lastSentImageSize.height !== obs.imageSize?.height
          || !lastSentLogicalSize
          || lastSentLogicalSize.width !== obs.logicalSize?.width
          || lastSentLogicalSize.height !== obs.logicalSize?.height;
        const takeoverChanged = lastSentTakeoverActive !== takeoverActive
          || lastSentControlledBy !== controlledBy;
        const shouldSendBinary = forceAtStart || targetChanged || sizeChanged || takeoverChanged || frameHash !== lastSentFrameHash;

        const cursorNorm = obs.cursor && obs.logicalSize
          ? targetPixelsToNormalized1000(
              obs.cursor.x - (obs.targetOrigin?.x || 0),
              obs.cursor.y - (obs.targetOrigin?.y || 0),
              obs.logicalSize,
            )
          : null;

        const frameMeta = {
          type: 'frameMeta',
          targetId: obs.targetId,
          epoch: epochAtStart,
          mimeType: isJpeg ? 'image/jpeg' : 'image/png',
          logicalSize: obs.logicalSize,
          imageSize: obs.imageSize,
          cursorNorm,
          foregroundWindow: obs.foregroundWindow ? { title: obs.foregroundWindow.title, processName: obs.foregroundWindow.processName } : null,
          takeoverActive,
          controlledBy,
        };

        const nowMs = Date.now();
        if (shouldSendBinary) {
          const frameSeq = ++seq;
          const packet = packStreamFrame({
            kind: frameKind,
            width: obs.imageSize.width,
            height: obs.imageSize.height,
            seq: frameSeq,
            ...(useEpochHeader ? { headerFormat: 'epoch-u32-v2', epoch: epochAtStart } : { headerFormat: 'v1' }),
            timestampMs: obs.capturedAtMs,
            bytes: frameBytes,
          });
          session.sendBinary(packet);
          session.sendText({ ...frameMeta, seq: frameSeq });
          lastMetaSentAtMs = nowMs;
          lastSentFrameHash = frameHash;
          lastSentTargetId = obs.targetId;
          lastSentImageSize = obs.imageSize ? { width: obs.imageSize.width, height: obs.imageSize.height } : null;
          lastSentLogicalSize = obs.logicalSize ? { width: obs.logicalSize.width, height: obs.logicalSize.height } : null;
          lastSentTakeoverActive = takeoverActive;
          lastSentControlledBy = controlledBy;
          if (pendingNudgeSeq === nudgeSeqAtStart) {
            satisfiedNudgeSeq = nudgeSeqAtStart;
            forceFrame = false;
          } else {
            satisfiedNudgeSeq = Math.max(satisfiedNudgeSeq, nudgeSeqAtStart);
            forceFrame = true;
          }
        } else if (nowMs - lastMetaSentAtMs >= streamHeartbeatMs) {
          session.sendText({ ...frameMeta, unchanged: true });
          lastMetaSentAtMs = nowMs;
        }
      } catch {
        if (!captureAbort.signal.aborted && !session.signal?.aborted) {
          fastSummaryCache.at = 0;
        }
      } finally {
        if (activeCaptureAbort === captureAbort) {
          activeCaptureAbort = null;
        }
        if (targetEpoch === epochAtStart) {
          inFlight = false;
          if (!closed && !paused && !session.signal?.aborted) {
            const hasPendingNudge = pendingNudgeSeq > satisfiedNudgeSeq;
            const nextDelay = captureSucceeded && hasPendingNudge ? 16 : intervalMs;
            scheduleNextFrame(nextDelay);
          }
        }
      }
    }

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (activeCaptureAbort) {
        try { activeCaptureAbort.abort(new Error('Stream closed')); } catch {}
        activeCaptureAbort = null;
      }
      if (loopTimer) {
        clearTimeout(loopTimer);
        loopTimer = null;
      }
      liveStreamSubscribers.delete(subscriber);
    };

    session.signal?.addEventListener?.('abort', cleanup, { once: true });

    scheduleNextFrame(0);

    return {
      result: {
        protocol: 'kiki-cua-png-stream-v1',
        ...(useEpochHeader ? { headerFormat: 'epoch-u32-v2' } : {}),
        targetId: currentTargetId,
        epoch: targetEpoch,
        width: target.dimensions.width,
        height: target.dimensions.height,
        scaleFactor: target.dimensions.scaleFactor || 1,
        takeoverActive: ledger.takeoverActive,
        controlledBy: ledger.controlledBy,
      },
      onText(rawText) {
        try {
          const msg = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
          if (msg?.type === 'selectTarget' && typeof msg.targetId === 'string' && msg.targetId.trim()) {
            const nextId = msg.targetId.trim();
            const requestedEpoch = normalizeStreamEpoch(msg.epoch ?? msg.switchEpoch);
            const nextEpoch = requestedEpoch !== null && requestedEpoch > targetEpoch
              ? requestedEpoch
              : ((targetEpoch + 1) >>> 0);
            currentTargetId = nextId;
            selectedTargetId = nextId;
            selectionLoadedFromDisk = true;
            if (fastSummaryCache.value) {
              fastSummaryCache.value = { ...fastSummaryCache.value, selectedTargetId: nextId };
            }
            void persistSelectedTarget(nextId, context);
            targetEpoch = nextEpoch;
            satisfiedNudgeSeq = pendingNudgeSeq;
            lastSentFrameHash = null;
            forceFrame = true;
            if (activeCaptureAbort) {
              try { activeCaptureAbort.abort(new Error('Target switched')); } catch {}
              activeCaptureAbort = null;
            }
            inFlight = false;
            if (!closed && !paused) {
              scheduleNextFrame(0);
            }
          } else if (msg?.type === 'setPaused') {
            const nextPaused = Boolean(msg.paused);
            if (paused !== nextPaused) {
              paused = nextPaused;
              if (paused) {
                if (loopTimer) {
                  clearTimeout(loopTimer);
                  loopTimer = null;
                }
              } else if (!closed) {
                forceFrame = true;
                scheduleNextFrame(0);
              }
            }
          } else if (msg?.type === 'nudgeFrame') {
            subscriber.nudgeFrame(currentTargetId);
          } else if (msg?.type === 'humanAction') {
            const { fromHumanPanel: _ignoredFlag, overrideHumanTakeover: _ignoredOverride, ...actionPayload } = msg;
            const actionEpoch = targetEpoch;
            const actionTargetId = currentTargetId;
            const actionKind = actionPayload.kind || 'click';
            void performPanelHumanAction({ ...actionPayload, targetId: actionTargetId }, context, { fromHumanPanel: true })
              .then((res) => {
                if (closed) return;
                if (res && res.ok === false) {
                  session.sendText({
                    type: 'actionError',
                    ok: false,
                    targetId: res.targetId || actionTargetId,
                    epoch: actionEpoch,
                    kind: actionKind,
                    code: res.code || 'action_failed',
                    message: res.message || res.error || 'Input failed',
                    ...(res.executed !== undefined ? { executed: res.executed } : {}),
                    ...(Array.isArray(res.results) ? { results: res.results } : {}),
                    ...(Number.isInteger(res.httpStatus) ? { httpStatus: res.httpStatus } : {}),
                  });
                } else if (res && res.ok === true) {
                  session.sendText({
                    type: 'actionResult',
                    ok: true,
                    targetId: res.targetId || actionTargetId,
                    epoch: actionEpoch,
                    kind: actionKind,
                    ...(actionKind === 'paste' ? { length: String(actionPayload.text || '').length } : {}),
                  });
                }
              })
              .catch((err) => {
                if (!closed) {
                  session.sendText({
                    type: 'actionError',
                    ok: false,
                    targetId: actionTargetId,
                    epoch: actionEpoch,
                    kind: actionKind,
                    code: err?.code || 'action_failed',
                    message: err?.message || 'Input failed',
                  });
                }
              });
          }
        } catch {}
      },
      onClose() {
        cleanup();
      },
    };
  }

  async function activate(appContext = {}) {
    if (appContext.dataDir) activeDataDir = appContext.dataDir;
    if (appContext.settings) activeSettings = normalizeCuaSettings(appContext.settings);
    await ensureSelectionLoaded({ kikiHome: appContext.userHome ? path.join(appContext.userHome, '.kiki') : undefined });
    appContext.signal?.addEventListener?.('abort', () => {
      void dispose();
    }, { once: true });
    return { ok: true };
  }

  async function dispose() {
    for (const sub of liveStreamSubscribers) {
      try { sub.sendMeta({ type: 'closing' }); } catch {}
    }
    liveStreamSubscribers.clear();
    if (driver) {
      const d = driver;
      driver = null;
      await d.dispose();
    }
  }

  return {
    activate,
    dispose,
    peekTargets,
    collectAllTargets,
    captureTargetObservation,
    executeTool(name, args, context) {
      if (name === 'cua_targets') return executeTargetsTool(args, context);
      if (name === 'cua_observe') return executeObserveTool(args, context);
      if (name === 'cua_act') return executeActTool(args, context);
      if (name === 'cua_windows') return executeWindowsTool(args, context);
      return Promise.resolve({ isError: true, output: `Unknown CUA tool: ${String(name)}` });
    },
    handlePanelRequest,
    openPanelStream,
  };
}
