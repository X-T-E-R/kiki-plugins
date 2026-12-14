import { hashPngOrSample } from './png-codec.mjs';
import { isPveTargetId } from './pve-qmp-driver.mjs';
import { isVncTargetId, packDirtyRectFrame } from './rfb-driver.mjs';

const STREAM_MAGIC_0 = 0x55; // 'U'
const STREAM_MAGIC_1 = 0x52; // 'R'
export const CLIENT_POINTER_MAGIC = 0x50; // 'P'
export const CLIENT_WHEEL_MAGIC = 0x57; // 'W'
export const CLIENT_RAW_KEY_MAGIC = 0x4b; // 'K'

const MAX_BUFFERED_BYTES = 1_500_000;
const DIRTY_COALESCE_BUFFERED_BYTES = 64 * 1024;
const PEEK_DEFAULT_MAX_AGE_MS = 15_000;
const PEEK_DEFAULT_WAIT_BUDGET_MS = 200;
const STATE_FRESH_TTL_MS = 5_000;
const STATE_STALE_TTL_MS = 60_000;
const STREAM_TOPO_REFRESH_MS = 3_000;
const TELEMETRY_HEARTBEAT_MS = 2_000;

export function packStreamPngFrame({
  pngBuffer,
  imageSize,
  logicalSize,
  contentRect,
  contentTrimmed = false,
  takeoverActive = false,
  streamEpoch = 0,
}) {
  const header = Buffer.allocUnsafe(16);
  header[0] = STREAM_MAGIC_0;
  header[1] = STREAM_MAGIC_1;
  header[2] = (contentTrimmed ? 1 : 0) | (takeoverActive ? 2 : 0);
  header[3] = Number(streamEpoch) & 0xff;
  header.writeUInt16BE(Math.min(65535, Math.max(1, imageSize.width)), 4);
  header.writeUInt16BE(Math.min(65535, Math.max(1, imageSize.height)), 6);
  header.writeUInt16BE(Math.min(65535, Math.max(1, logicalSize.width)), 8);
  header.writeUInt16BE(Math.min(65535, Math.max(1, logicalSize.height)), 10);
  header.writeUInt16BE(Math.min(65535, Math.max(0, contentRect?.x || 0)), 12);
  header.writeUInt16BE(Math.min(65535, Math.max(0, contentRect?.y || 0)), 14);
  return Buffer.concat([header, pngBuffer]);
}

export function decodeClientBinaryInput(rawBuf) {
  const b = Buffer.isBuffer(rawBuf)
    ? rawBuf
    : (rawBuf instanceof ArrayBuffer
      ? Buffer.from(rawBuf)
      : (ArrayBuffer.isView(rawBuf) ? Buffer.from(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength) : null));
  if (!b || b.length < 2) return null;

  if (b[0] === CLIENT_POINTER_MAGIC && b.length >= 8) {
    const op = b.readUInt8(1); // 0=move, 1=down, 2=up
    const buttonsMask = b.readUInt8(2);
    const clickCount = b.readUInt8(3) || 1;
    const norm1000X = b.readUInt16BE(4);
    const norm1000Y = b.readUInt16BE(6);
    return {
      type: 'pointer',
      op,
      buttonsMask,
      clickCount,
      norm1000X,
      norm1000Y,
      engageTakeover: op === 1,
    };
  }

  if (b[0] === CLIENT_WHEEL_MAGIC && b.length >= 10) {
    const norm1000X = b.readUInt16BE(2);
    const norm1000Y = b.readUInt16BE(4);
    const deltaX = b.readInt16BE(6);
    const deltaY = b.readInt16BE(8);
    return {
      type: 'wheel',
      norm1000X,
      norm1000Y,
      deltaX,
      deltaY,
      engageTakeover: true,
    };
  }

  if (b[0] === CLIENT_RAW_KEY_MAGIC && b.length >= 5) {
    const downFlag = b.readUInt8(1); // 1=down, 0=up, 2=tap
    const flags = b.readUInt8(2);
    const codeLen = b.readUInt8(3);
    if (4 + codeLen > b.length) return null;
    const code = b.subarray(4, 4 + codeLen).toString('utf8');
    let key = '';
    if (4 + codeLen < b.length) {
      const keyLen = b.readUInt8(4 + codeLen);
      if (5 + codeLen + keyLen <= b.length) {
        key = b.subarray(5 + codeLen, 5 + codeLen + keyLen).toString('utf8');
      }
    }
    return {
      type: 'key',
      down: downFlag === 2 ? 2 : Boolean(downFlag),
      shiftKey: Boolean(flags & 1),
      code,
      key,
      engageTakeover: downFlag !== 0,
    };
  }

  return null;
}

function isRemoteSessionId(sessionId) {
  return isPveTargetId(sessionId) || isVncTargetId(sessionId);
}

function mergeRectBounds(a, b) {
  if (!b) return a;
  if (!a) return { x: b.x, y: b.y, width: b.width, height: b.height };
  const minX = Math.min(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxX = Math.max(a.x + a.width, b.x + b.width);
  const maxY = Math.max(a.y + a.height, b.y + b.height);
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function createUuPreviewService({ uuService, ensureProviderBus = async () => null, nowFn = Date.now } = {}) {
  const activeStreams = new Set();
  let cachedPeekState = { key: '', at: 0, value: null };
  let cachedFullState = { key: '', at: 0, value: null };
  const peekFlights = new Map();
  const fullStateFlights = new Map();

  function invalidateStateCaches() {
    cachedPeekState.at = 0;
    cachedFullState.at = 0;
  }

  function broadcastStateUpdated(state) {
    for (const subscriber of activeStreams) {
      try {
        subscriber.sendStateUpdate?.(state);
      } catch {}
    }
  }

  function emptyPeekSnapshot() {
    return {
      ok: true,
      selectedSessionId: null,
      sessions: [],
      offscreenCount: 0,
      pairedDevices: [],
    };
  }

  function peekCacheKey(context = {}) {
    const settings = context?.settings ?? {};
    return `${String(settings.executablePath ?? '')}|${String(settings.cliPath ?? '')}`;
  }

  function overlayLiveTakeover(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.sessions) || typeof uuService?.getTakeoverEntry !== 'function') {
      return snapshot;
    }
    return {
      ...snapshot,
      sessions: snapshot.sessions.map((s) => {
        const tk = uuService.getTakeoverEntry(s.id);
        return {
          ...s,
          takeoverActive: Boolean(tk?.active),
          controlledBy: tk?.active ? (tk.controlledBy || 'human') : 'agent',
          takeoverReason: tk?.active ? tk.reason : undefined,
        };
      }),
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

  function triggerBackgroundPeekRefresh(context = {}) {
    const key = peekCacheKey(context);
    let flight = peekFlights.get(key);
    if (!flight) {
      flight = uuService.manageSessions(
        {
          action: 'list',
          includeDevices: false,
          probeContentRect: false,
        },
        context,
      )
        .then((sessionSummary) => {
          const snapshot = {
            ok: true,
            selectedSessionId: sessionSummary.selectedSessionId ?? null,
            sessions: Array.isArray(sessionSummary.sessions) ? sessionSummary.sessions : [],
            offscreenCount: Number(sessionSummary.offscreenCount) || 0,
            pairedDevices: [],
            ...(sessionSummary.topologyError ? { topologyError: sessionSummary.topologyError } : {}),
          };
          if (!sessionSummary.topologyError) {
            cachedPeekState = { key, at: nowFn(), value: snapshot };
          }
          return snapshot;
        })
        .finally(() => {
          if (peekFlights.get(key) === flight) peekFlights.delete(key);
        });
      flight.catch(() => {});
      peekFlights.set(key, flight);
    }
    return flight;
  }

  async function peekState(
    { maxAgeMs = PEEK_DEFAULT_MAX_AGE_MS, waitBudgetMs = PEEK_DEFAULT_WAIT_BUDGET_MS, throwOnError = false } = {},
    context = {},
  ) {
    const key = peekCacheKey(context);
    const hasCached = cachedPeekState.value !== null && cachedPeekState.key === key;
    if (hasCached && nowFn() - cachedPeekState.at < maxAgeMs) {
      return overlayLiveTakeover(cachedPeekState.value);
    }
    const flight = triggerBackgroundPeekRefresh(context);
    if (hasCached || waitBudgetMs <= 0) {
      return hasCached ? overlayLiveTakeover(cachedPeekState.value) : emptyPeekSnapshot();
    }
    try {
      const fresh = await raceTimeout(flight, waitBudgetMs, 'uu-remote peek budget elapsed');
      if (throwOnError && fresh?.topologyError) {
        throw new Error(fresh.topologyError);
      }
      return overlayLiveTakeover(fresh);
    } catch (error) {
      if (cachedPeekState.key === key && cachedPeekState.value !== null) {
        return overlayLiveTakeover(cachedPeekState.value);
      }
      if (throwOnError && error?.code !== 'PEEK_WAIT_BUDGET_ELAPSED') {
        throw error;
      }
      return emptyPeekSnapshot();
    }
  }

  function nudgeStreams(sessionId = null, delayMs = 35) {
    for (const subscriber of activeStreams) {
      subscriber.nudge(sessionId, delayMs);
    }
  }

  async function fetchFullStateLive(args = {}, context = {}) {
    await ensureProviderBus(context);
    const [sessionSummary, statusSummary] = await Promise.all([
      uuService.manageSessions(
        {
          action: 'list',
          includeDevices: args.includeDevices !== false,
          probeContentRect: Boolean(args.probeContentRect),
          force: Boolean(args.force),
        },
        context,
      ),
      uuService.getStatus({ includeCliStatus: false }, context),
    ]);

    const result = {
      ok: true,
      selectedSessionId: sessionSummary.selectedSessionId,
      sessions: sessionSummary.sessions,
      offscreenCount: sessionSummary.offscreenCount,
      pairedDevices: sessionSummary.pairedDevices,
      installation: statusSummary.installation,
      cli: statusSummary.cli,
      runtime: statusSummary.runtime,
      providerBus: statusSummary.providerBus,
    };
    const key = peekCacheKey(context);
    const now = nowFn();
    cachedFullState = { key, at: now, value: result };
    cachedPeekState = {
      key,
      at: now,
      value: {
        ok: true,
        selectedSessionId: result.selectedSessionId,
        sessions: result.sessions,
        offscreenCount: result.offscreenCount,
        pairedDevices: result.pairedDevices,
      },
    };
    return result;
  }

  function triggerBackgroundFullStateRefresh(args = {}, context = {}) {
    const key = peekCacheKey(context);
    let flight = fullStateFlights.get(key);
    if (!flight) {
      flight = fetchFullStateLive({ ...args, fast: false }, context)
        .then((result) => {
          broadcastStateUpdated(result);
          return result;
        })
        .finally(() => {
          if (fullStateFlights.get(key) === flight) fullStateFlights.delete(key);
        });
      flight.catch(() => {});
      fullStateFlights.set(key, flight);
    }
    return flight;
  }

  async function listState(args = {}, context = {}) {
    const key = peekCacheKey(context);
    const now = nowFn();
    const wantFast = Boolean(args?.fast);
    const wantForce = Boolean(args?.force || args?.probeContentRect);

    if (!wantForce && cachedFullState.value && cachedFullState.key === key) {
      const age = now - cachedFullState.at;
      if (age < STATE_FRESH_TTL_MS) {
        return cachedFullState.value;
      }
      if (wantFast && age < STATE_STALE_TTL_MS) {
        triggerBackgroundFullStateRefresh(args, context);
        return cachedFullState.value;
      }
    }

    if (wantFast) {
      if (cachedPeekState.value && cachedPeekState.key === key && now - cachedPeekState.at < STATE_STALE_TTL_MS) {
        triggerBackgroundFullStateRefresh(args, context);
        return cachedPeekState.value;
      }
      const peeked = await peekState({ maxAgeMs: STATE_FRESH_TTL_MS, waitBudgetMs: 120 }, context);
      triggerBackgroundFullStateRefresh(args, context);
      return peeked;
    }

    return fetchFullStateLive(args, context);
  }

  async function captureFrame(args = {}, context = {}) {
    await ensureProviderBus(context);
    const started = nowFn();
    try {
      const shot = await uuService.controlSession(
        {
          sessionId: args.sessionId,
          action: 'screenshot',
          maxWidth: args.maxWidth ?? 1280,
          maxHeight: args.maxHeight ?? 800,
          autoTrimBlackBars: args.autoTrimBlackBars,
          remoteAspect: args.remoteAspect,
          overlay: args.overlay,
        },
        context,
      );
      const capInfo = typeof uuService.getSessionTransportAndCapabilities === 'function'
        ? await uuService.getSessionTransportAndCapabilities(shot.sessionId).catch(() => null)
        : null;
      return {
        ok: true,
        sessionId: shot.sessionId,
        label: shot.label,
        transport: shot.transport || capInfo?.transport || 'uu-win32',
        capabilities: capInfo?.capabilities || undefined,
        captureMs: Math.max(0, Math.round(nowFn() - started)),
        screenshotId: shot.screenshotId,
        frameHash: shot.frameHash,
        mimeType: shot.mimeType,
        dataUrl: `data:${shot.mimeType};base64,${shot.imageBase64}`,
        imageSize: shot.imageSize,
        logicalSize: shot.logicalSize,
        contentRect: shot.contentRect,
        contentTrimmed: shot.contentTrimmed,
        takeoverActive: shot.takeoverActive,
        controlledBy: shot.controlledBy,
      };
    } catch (error) {
      return {
        ok: false,
        sessionId: args.sessionId || null,
        error: error.message || String(error),
      };
    }
  }

  async function performAction(input = {}, context = {}, options = {}) {
    await ensureProviderBus(context);
    const kind = input.action;
    const fromHumanPanel = options?.fromHumanPanel === true && input.fromHumanPanel !== false;
    try {
      if (kind === 'select') {
        const res = await uuService.manageSessions({ action: 'select', sessionId: input.sessionId }, context);
        if (res?.ok && res.selectedSessionId) {
          if (cachedFullState.value) {
            cachedFullState.value = { ...cachedFullState.value, selectedSessionId: res.selectedSessionId };
          }
          if (cachedPeekState.value) {
            cachedPeekState.value = { ...cachedPeekState.value, selectedSessionId: res.selectedSessionId };
          }
        }
        return res;
      }
      if (kind === 'takeover') {
        const res = await uuService.setTakeover(
          {
            sessionId: input.sessionId,
            active: Boolean(input.active),
            reason: input.reason || (input.active ? 'Locked from UU Remote workspace panel' : undefined),
            source: fromHumanPanel ? 'panel' : 'agent',
          },
          context,
        );
        if (res?.ok !== false) {
          invalidateStateCaches();
          nudgeStreams(res.sessionId || input.sessionId, 20);
        }
        return res;
      }
      if (kind === 'rescueOffscreen') {
        const res = await uuService.launchAction(
          { action: 'recover_offscreen', sessionId: input.sessionId },
          context,
          { fromHumanPanel },
        );
        if (res?.ok !== false) {
          invalidateStateCaches();
          nudgeStreams(input.sessionId || null, 45);
        }
        return res;
      }
      if (kind === 'openClient') {
        const res = await uuService.launchAction({ action: 'open_client', waitForWindowMs: 1500 }, context, { fromHumanPanel });
        if (res?.ok !== false) invalidateStateCaches();
        return res;
      }
      if (kind === 'connectDevice') {
        const res = await uuService.launchAction(
          { action: 'connect_device', deviceId: input.deviceId, waitForWindowMs: 4000 },
          context,
          { fromHumanPanel },
        );
        if (res?.ok !== false) invalidateStateCaches();
        return res;
      }
      if (kind === 'disconnectDevice') {
        const res = await uuService.launchAction(
          { action: 'disconnect_device', deviceId: input.deviceId },
          context,
          { fromHumanPanel },
        );
        if (res?.ok !== false) invalidateStateCaches();
        return res;
      }
      if (kind === 'connectPve') {
        const res = await uuService.launchAction(
          {
            action: 'connect',
            pveHost: input.pveHost,
            vmid: input.vmid,
            label: input.label,
          },
          context,
          { fromHumanPanel },
        );
        if (res?.ok !== false) {
          invalidateStateCaches();
          nudgeStreams(res.sessionId || null, 25);
        }
        return res;
      }
      if (kind === 'connectVnc') {
        const res = await uuService.launchAction(
          {
            action: 'connect',
            vncHost: input.vncHost,
            vncPort: input.vncPort,
            vncPassword: input.vncPassword,
            sshHost: input.sshHost,
            label: input.label,
          },
          context,
          { fromHumanPanel },
        );
        if (res?.ok !== false) {
          invalidateStateCaches();
          nudgeStreams(res.sessionId || null, 25);
        }
        return res;
      }
      if (kind === 'disconnectTarget') {
        const targetId = input.sessionId || input.deviceId;
        const res = await uuService.launchAction(
          { action: 'disconnect', deviceId: targetId },
          context,
          { fromHumanPanel },
        );
        if (res?.ok !== false) invalidateStateCaches();
        return res;
      }
      if (kind === 'clipboardGet') {
        return await uuService.controlSession(
          {
            sessionId: input.sessionId,
            action: 'clipboard_get',
            observeAfter: false,
            overrideHumanTakeover: fromHumanPanel,
          },
          context,
          { fromHumanPanel },
        );
      }
      if (kind === 'clipboardSet') {
        return await uuService.controlSession(
          {
            sessionId: input.sessionId,
            action: 'clipboard_set',
            text: input.text,
            observeAfter: false,
            overrideHumanTakeover: fromHumanPanel,
          },
          context,
          { fromHumanPanel },
        );
      }
      if (kind === 'restore' || kind === 'focus') {
        const res = await uuService.controlSession(
          {
            sessionId: input.sessionId,
            action: kind,
            observeAfter: false,
            overrideHumanTakeover: fromHumanPanel,
          },
          context,
          { fromHumanPanel },
        );
        if (res?.ok !== false) nudgeStreams(res.sessionId || input.sessionId, 45);
        return res;
      }
      if (kind === 'input') {
        if (fromHumanPanel) {
          const alreadyLocked = typeof uuService.getTakeoverEntry === 'function'
            ? uuService.getTakeoverEntry(input.sessionId)?.active === true
            : false;
          if (!alreadyLocked) {
            await uuService
              .setTakeover(
                {
                  sessionId: input.sessionId,
                  active: true,
                  reason: 'Interactive input from UU Remote workspace panel',
                  source: 'panel',
                },
                context,
              )
              .catch(() => {});
          }
        }
        const normalizedSubAction = input.subAction === 'paste' ? 'type' : input.subAction;
        const normalizedMode = input.subAction === 'paste' ? 'clipboard' : input.mode;
        const res = await uuService.controlSession(
          {
            sessionId: input.sessionId,
            action: normalizedSubAction,
            actions: input.actions,
            coordinateMode: input.coordinateMode || 'normalized_1000',
            x: input.x,
            y: input.y,
            startX: input.startX,
            startY: input.startY,
            endX: input.endX,
            endY: input.endY,
            button: input.button,
            count: input.count,
            modifiers: input.modifiers,
            deltaX: input.deltaX,
            deltaY: input.deltaY,
            durationMs: input.durationMs,
            text: input.text,
            submit: input.submit,
            mode: normalizedMode,
            key: input.key,
            keys: input.keys,
            observeAfter: false,
            overrideHumanTakeover: fromHumanPanel,
          },
          context,
          { fromHumanPanel },
        );
        const hasExecutedWork = Number.isInteger(res?.executed) && res.executed > 0;
        if (fromHumanPanel && res && res.ok !== false && hasExecutedWork && typeof uuService.recordHumanPanelAction === 'function') {
          const targetSid = res.sessionId || input.sessionId;
          if (normalizedSubAction) {
            uuService.recordHumanPanelAction(targetSid, {
              kind: input.subAction === 'paste' ? 'paste' : normalizedSubAction,
              x: input.x,
              y: input.y,
              startX: input.startX,
              startY: input.startY,
              endX: input.endX,
              endY: input.endY,
              button: input.button,
              count: input.count,
              deltaX: input.deltaX,
              deltaY: input.deltaY,
              text: input.text,
              submit: input.submit,
              key: input.key,
              keys: input.keys,
            });
          } else if (Array.isArray(input.actions)) {
            const limit = typeof res.executed === 'number' ? Math.min(input.actions.length, res.executed) : input.actions.length;
            for (let i = 0; i < limit; i += 1) {
              uuService.recordHumanPanelAction(targetSid, input.actions[i]);
            }
          }
        }
        if (res?.ok !== false) nudgeStreams(res.sessionId || input.sessionId, 35);
        return res;
      }
      return { ok: false, error: `Unsupported UU Remote panel action: ${String(kind)}` };
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  }

  async function openPanelStream(stream, args = {}, streamSession, context = {}) {
    if (stream !== 'screen') {
      throw new Error(`Unsupported UU Remote stream "${String(stream)}"; expected "screen".`);
    }
    await ensureProviderBus(context);

    let targetSessionId = args?.sessionId || null;
    let maxWidth = Math.max(320, Math.min(2560, Number(args?.maxWidth) || 1280));
    let maxHeight = Math.max(240, Math.min(1600, Number(args?.maxHeight) || 900));
    let fps = Math.max(1, Math.min(30, Number(args?.fps) || 24));
    const allowDirtyRects = args?.protocol !== 'uu-png-stream-v1';
    let paused = false;
    let forceSingleFrame = false;
    let needFullKeyframe = false;
    let dirtySinceLastFrame = true;
    let closed = false;
    let timer = null;
    let dirtyFlushTimer = null;
    let inFlight = false;
    let targetEpoch = 0;
    let activeCaptureAbort = null;

    let lastSentFrameHash = null;
    let lastFrameSentAtMs = 0;
    let lastTelemetryAtMs = 0;
    let backpressureUntilMs = 0;
    let usingDirtyRectStream = false;
    let coalescedBounds = null;
    let outboundSeq = 0;

    const sendDirtyPacket = (buf, epoch = targetEpoch) => {
      outboundSeq = (outboundSeq + 1) >>> 0;
      const out = Buffer.from(buf);
      if (out.length >= 6) {
        out[1] = (out[1] & 0x03) | ((Number(epoch) & 0x3f) << 2);
        out.writeUInt32BE(outboundSeq, 2);
      }
      return streamSession.sendBinary(out);
    };
    let lastMeta = {
      transport: 'uu-win32',
      width: 0,
      height: 0,
      takeoverActive: false,
      capabilities: null,
    };

    const resolveStreamSessionFast = async (sid) => {
      if (typeof uuService.resolveFastStreamSession === 'function') {
        return uuService.resolveFastStreamSession(sid, context);
      }
      if (sid && isPveTargetId(sid) && typeof uuService.resolveExplicitPveTarget === 'function') {
        return uuService.resolveExplicitPveTarget(sid, context);
      }
      if (sid && isVncTargetId(sid) && typeof uuService.resolveExplicitVncTarget === 'function') {
        return uuService.resolveExplicitVncTarget(sid);
      }
      const topo = await uuService.inspectTopology(context?.settings ?? {}, context);
      return uuService.resolveTargetSession(sid, topo, context);
    };

    const initialSession = await resolveStreamSessionFast(targetSessionId);
    targetSessionId = initialSession.id;
    let cachedSession = initialSession;
    let lastTopoAt = nowFn();
    let unsubscribeRfb = null;
    let unsubscribeClipboard = null;

    const scheduleNext = (delayMs) => {
      if (closed) return;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      timer = setTimeout(pumpFrame, Math.max(5, Math.round(delayMs)));
      timer.unref?.();
    };

    const emitTelemetry = (payload) => {
      if (closed) return;
      lastTelemetryAtMs = nowFn();
      streamSession.sendText?.(JSON.stringify({ type: 'telemetry', streamEpoch: targetEpoch, ...payload }));
    };

    const flushCoalescedDirtyBounds = () => {
      dirtyFlushTimer = null;
      if (closed || paused || !usingDirtyRectStream || !coalescedBounds) return;
      const now = nowFn();
      const buffered = streamSession.bufferedAmount?.() ?? 0;
      if (buffered > DIRTY_COALESCE_BUFFERED_BYTES || now < backpressureUntilMs) {
        const waitMs = Math.max(16, Math.round(1000 / Math.max(1, fps)), backpressureUntilMs - now);
        dirtyFlushTimer = setTimeout(flushCoalescedDirtyBounds, waitMs);
        dirtyFlushTimer.unref?.();
        return;
      }
      const bounds = coalescedBounds;
      coalescedBounds = null;
      const pkt = uuService.buildRfbCoalescedBoundsPacket?.(targetSessionId, bounds);
      if (pkt) {
        const ok = sendDirtyPacket(pkt, targetEpoch);
        const sentAt = nowFn();
        lastFrameSentAtMs = sentAt;
        if (ok === false) {
          backpressureUntilMs = sentAt + Math.max(40, Math.round(1000 / Math.max(1, fps)));
        }
      } else {
        dirtySinceLastFrame = true;
        if (!inFlight) scheduleNext(5);
      }
    };

    const bindRfbSubscription = (sid) => {
      if (unsubscribeRfb) {
        try { unsubscribeRfb(); } catch {}
        unsubscribeRfb = null;
      }
      if (unsubscribeClipboard) {
        try { unsubscribeClipboard(); } catch {}
        unsubscribeClipboard = null;
      }
      if (!sid) return;

      if (typeof uuService.subscribeSessionClipboard === 'function') {
        unsubscribeClipboard = uuService.subscribeSessionClipboard(sid, (clipEvt) => {
          if (closed || targetSessionId !== sid || !clipEvt?.text) return;
          streamSession.sendText?.(JSON.stringify({
            type: 'remoteClipboard',
            sessionId: sid,
            streamEpoch: targetEpoch,
            text: clipEvt.text,
            updatedAtMs: clipEvt.updatedAtMs || nowFn(),
          }));
        });
      }

      if (typeof uuService.subscribeSessionUpdates !== 'function') return;
      unsubscribeRfb = uuService.subscribeSessionUpdates(sid, (evt) => {
        if (closed || targetSessionId !== sid) return;
        if (evt?.resized) {
          needFullKeyframe = true;
          coalescedBounds = null;
          dirtySinceLastFrame = true;
          if (!paused && !inFlight) scheduleNext(5);
          return;
        }
        if (usingDirtyRectStream && !needFullKeyframe) {
          const hasRects = Array.isArray(evt?.rects) && evt.rects.length > 0;
          const fallbackBounds = evt?.dirtyBounds || (evt?.width && evt?.height ? { x: 0, y: 0, width: evt.width, height: evt.height } : null);
          if (hasRects || fallbackBounds) {
            if (paused) {
              coalescedBounds = mergeRectBounds(coalescedBounds, fallbackBounds || { x: 0, y: 0, width: lastMeta.width || 1024, height: lastMeta.height || 768 });
              return;
            }
            const minIntervalMs = Math.round(1000 / Math.max(1, fps));
            const now = nowFn();
            const buffered = streamSession.bufferedAmount?.() ?? 0;
            const underBackpressure = now < backpressureUntilMs;
            if (!hasRects || buffered > DIRTY_COALESCE_BUFFERED_BYTES || underBackpressure || coalescedBounds || (now - lastFrameSentAtMs < minIntervalMs - 2)) {
              coalescedBounds = mergeRectBounds(coalescedBounds, fallbackBounds || { x: 0, y: 0, width: lastMeta.width || 1024, height: lastMeta.height || 768 });
              if (!hasRects && !underBackpressure && buffered <= DIRTY_COALESCE_BUFFERED_BYTES && now - lastFrameSentAtMs >= minIntervalMs - 2) {
                if (dirtyFlushTimer) {
                  clearTimeout(dirtyFlushTimer);
                  dirtyFlushTimer = null;
                }
                flushCoalescedDirtyBounds();
                return;
              }
              if (!dirtyFlushTimer) {
                const waitMs = Math.max(8, minIntervalMs - (now - lastFrameSentAtMs), backpressureUntilMs - now);
                dirtyFlushTimer = setTimeout(flushCoalescedDirtyBounds, waitMs);
                dirtyFlushTimer.unref?.();
              }
              return;
            }
            const tkActive = typeof uuService.getTakeoverEntry === 'function'
              ? Boolean(uuService.getTakeoverEntry(sid)?.active)
              : lastMeta.takeoverActive;
            const pkt = packDirtyRectFrame({
              frameSeq: 0,
              fbWidth: evt.width || lastMeta.width || 1024,
              fbHeight: evt.height || lastMeta.height || 768,
              keyFrame: false,
              takeoverActive: tkActive,
              streamEpoch: targetEpoch,
              rects: evt.rects,
            });
            const ok = sendDirtyPacket(pkt, targetEpoch);
            lastFrameSentAtMs = now;
            lastMeta.width = evt.width || lastMeta.width;
            lastMeta.height = evt.height || lastMeta.height;
            lastMeta.takeoverActive = tkActive;
            if (ok === false) {
              backpressureUntilMs = now + Math.max(40, minIntervalMs);
            }
            if (now - lastTelemetryAtMs >= TELEMETRY_HEARTBEAT_MS) {
              emitTelemetry({
                unchanged: false,
                sessionId: sid,
                streamEpoch: targetEpoch,
                transport: lastMeta.transport,
                captureMs: 0,
                width: lastMeta.width,
                height: lastMeta.height,
                capabilities: lastMeta.capabilities,
                takeoverActive: tkActive,
              });
            }
            return;
          }
        }

        dirtySinceLastFrame = true;
        if (!paused && !inFlight) {
          const intervalMs = Math.round(1000 / Math.max(1, fps));
          const elapsed = nowFn() - lastFrameSentAtMs;
          scheduleNext(Math.max(5, intervalMs - elapsed));
        }
      });
    };

    const subscriber = {
      stop() {
        if (closed) return;
        closed = true;
        if (activeCaptureAbort) {
          try { activeCaptureAbort.abort(new Error('Stream closed')); } catch {}
          activeCaptureAbort = null;
        }
        activeStreams.delete(subscriber);
        if (unsubscribeRfb) {
          try { unsubscribeRfb(); } catch {}
          unsubscribeRfb = null;
        }
        if (unsubscribeClipboard) {
          try { unsubscribeClipboard(); } catch {}
          unsubscribeClipboard = null;
        }
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (dirtyFlushTimer) {
          clearTimeout(dirtyFlushTimer);
          dirtyFlushTimer = null;
        }
      },
      sendStateUpdate(state) {
        if (closed) return;
        streamSession.sendText?.(JSON.stringify({ type: 'stateUpdated', state }));
      },
      nudge(sessionId = null, delayMs = 35) {
        if (closed) return;
        if (sessionId && targetSessionId && sessionId !== targetSessionId) return;
        if (usingDirtyRectStream) {
          uuService.requestRfbImmediateUpdate?.(targetSessionId);
          if (coalescedBounds && !paused) {
            flushCoalescedDirtyBounds();
          }
          const tk = typeof uuService.getTakeoverEntry === 'function'
            ? Boolean(uuService.getTakeoverEntry(targetSessionId)?.active)
            : lastMeta.takeoverActive;
          lastMeta.takeoverActive = tk;
          emitTelemetry({
            unchanged: true,
            sessionId: targetSessionId,
            transport: lastMeta.transport,
            captureMs: 0,
            width: lastMeta.width,
            height: lastMeta.height,
            capabilities: lastMeta.capabilities,
            takeoverActive: tk,
          });
          return;
        }
        forceSingleFrame = true;
        dirtySinceLastFrame = true;
        if (!inFlight) {
          scheduleNext(Math.max(10, delayMs));
        }
      },
    };
    activeStreams.add(subscriber);
    bindRfbSubscription(targetSessionId);

    streamSession.onClose?.(subscriber.stop);
    streamSession.signal?.addEventListener?.('abort', subscriber.stop, { once: true });

    let winDragStart = null;
    streamSession.onBinary?.((rawBuf) => {
      if (closed || !targetSessionId) return;
      const decoded = decodeClientBinaryInput(rawBuf);
      if (!decoded) return;
      if (typeof uuService.sendLiveRfbInput === 'function') {
        const handled = uuService.sendLiveRfbInput(targetSessionId, decoded, context);
        if (handled !== false) return;
      }
      // Fallback for non-RFB sessions (uu:<hwnd> / pve-qmp): map discrete down/up/wheel/key cleanly
      if (decoded.type === 'pointer') {
        if (decoded.op === 1) {
          winDragStart = { x: decoded.norm1000X, y: decoded.norm1000Y, buttonsMask: decoded.buttonsMask, clickCount: decoded.clickCount };
        } else if (decoded.op === 2 && winDragStart) {
          const start = winDragStart;
          winDragStart = null;
          const dist = Math.hypot(decoded.norm1000X - start.x, decoded.norm1000Y - start.y);
          const button = (start.buttonsMask & 4) ? 'right' : ((start.buttonsMask & 2) ? 'middle' : 'left');
          if (dist >= 12) {
            void performAction({
              action: 'input',
              sessionId: targetSessionId,
              subAction: 'drag',
              startX: start.x,
              startY: start.y,
              endX: decoded.norm1000X,
              endY: decoded.norm1000Y,
              button,
              fromHumanPanel: true,
            }, context, { fromHumanPanel: true }).catch(() => {});
          } else {
            const subAction = button === 'right' ? 'right_click' : (start.clickCount >= 2 ? 'double_click' : 'click');
            void performAction({
              action: 'input',
              sessionId: targetSessionId,
              subAction,
              x: decoded.norm1000X,
              y: decoded.norm1000Y,
              button,
              count: start.clickCount,
              fromHumanPanel: true,
            }, context, { fromHumanPanel: true }).catch(() => {});
          }
        }
      } else if (decoded.type === 'wheel') {
        void performAction({
          action: 'input',
          sessionId: targetSessionId,
          subAction: 'scroll',
          x: decoded.norm1000X,
          y: decoded.norm1000Y,
          deltaX: decoded.deltaX,
          deltaY: decoded.deltaY,
          fromHumanPanel: true,
        }, context, { fromHumanPanel: true }).catch(() => {});
      } else if (decoded.type === 'key' && decoded.down) {
        const keyToken = decoded.key || decoded.code;
        if (keyToken) {
          void performAction({
            action: 'input',
            sessionId: targetSessionId,
            subAction: 'key',
            keys: [keyToken],
            fromHumanPanel: true,
          }, context, { fromHumanPanel: true }).catch(() => {});
        }
      }
    });

    streamSession.onText?.((rawText) => {
      let msg;
      try {
        msg = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'requestKeyframe') {
        needFullKeyframe = true;
        coalescedBounds = null;
        if (!paused && !inFlight) scheduleNext(5);
        return;
      }
      const switchSessionInPlace = (nextId, requestedEpoch) => {
        const cleanId = String(nextId || '').trim();
        if (!cleanId || cleanId === targetSessionId) return;
        targetEpoch = Number.isInteger(requestedEpoch) && requestedEpoch > targetEpoch
          ? requestedEpoch
          : targetEpoch + 1;
        if (activeCaptureAbort) {
          try { activeCaptureAbort.abort(new Error('Session switched')); } catch {}
          activeCaptureAbort = null;
        }
        targetSessionId = cleanId;
        cachedSession = null;
        lastTopoAt = 0;
        lastSentFrameHash = null;
        backpressureUntilMs = 0;
        usingDirtyRectStream = false;
        needFullKeyframe = true;
        coalescedBounds = null;
        dirtySinceLastFrame = true;
        inFlight = false;
        if (dirtyFlushTimer) {
          clearTimeout(dirtyFlushTimer);
          dirtyFlushTimer = null;
        }
        bindRfbSubscription(targetSessionId);
        streamSession.sendText?.(JSON.stringify({
          type: 'sessionSwitched',
          sessionId: targetSessionId,
          streamEpoch: targetEpoch,
        }));
        if (!paused) scheduleNext(0);
      };

      if (msg.type === 'selectSession' && msg.sessionId) {
        switchSessionInPlace(msg.sessionId, msg.streamEpoch);
        return;
      }
      if (msg.type === 'configure') {
        if (msg.sessionId && String(msg.sessionId) !== targetSessionId) {
          switchSessionInPlace(msg.sessionId, msg.streamEpoch);
        }
        if (Number.isFinite(msg.maxWidth)) maxWidth = Math.max(320, Math.min(2560, msg.maxWidth));
        if (Number.isFinite(msg.maxHeight)) maxHeight = Math.max(240, Math.min(1600, msg.maxHeight));
        if (Number.isFinite(msg.fps)) fps = Math.max(1, Math.min(30, msg.fps));
        if (typeof msg.paused === 'boolean') {
          paused = msg.paused;
          if (!paused && !inFlight) {
            if (usingDirtyRectStream && !needFullKeyframe && coalescedBounds) flushCoalescedDirtyBounds();
            else scheduleNext(needFullKeyframe ? 5 : 15);
          }
        }
        return;
      }
      if (msg.type === 'nudge') {
        subscriber.nudge(msg.sessionId || targetSessionId, 20);
        return;
      }
      if (msg.type === 'input') {
        void performAction(
          {
            action: 'input',
            sessionId: msg.sessionId || targetSessionId,
            ...msg.payload,
            fromHumanPanel: true,
          },
          context,
          { fromHumanPanel: true },
        ).catch(() => {});
      }
    });

    const pumpFrame = async () => {
      if (closed) return;
      const intervalMs = Math.round(1000 / Math.max(1, fps));
      const explicitSingleFrame = forceSingleFrame;
      const runForced = explicitSingleFrame || needFullKeyframe;
      const forcedWhilePaused = paused && explicitSingleFrame;
      if ((paused && !explicitSingleFrame) || inFlight) {
        scheduleNext(intervalMs);
        return;
      }
      forceSingleFrame = false;
      if (typeof streamSession.bufferedAmount === 'function' && streamSession.bufferedAmount() > MAX_BUFFERED_BYTES) {
        scheduleNext(intervalMs);
        return;
      }

      inFlight = true;
      const epochAtStart = targetEpoch;
      const sessionIdAtStart = targetSessionId;
      const started = nowFn();
      const isRemote = isRemoteSessionId(sessionIdAtStart);
      let backpressuredThisTick = false;

      // Fast dirty-rect heartbeat & keyframe recovery path once active on RFB
      if (usingDirtyRectStream && !needFullKeyframe) {
        if (targetEpoch === epochAtStart) inFlight = false;
        if (coalescedBounds) {
          flushCoalescedDirtyBounds();
        }
        if (nowFn() - lastTelemetryAtMs >= TELEMETRY_HEARTBEAT_MS) {
          const capInfo = typeof uuService.getSessionTransportAndCapabilities === 'function'
            ? await uuService.getSessionTransportAndCapabilities(sessionIdAtStart).catch(() => null)
            : null;
          if (closed || targetEpoch !== epochAtStart || targetSessionId !== sessionIdAtStart) return;
          const tk = typeof uuService.getTakeoverEntry === 'function'
            ? Boolean(uuService.getTakeoverEntry(sessionIdAtStart)?.active)
            : lastMeta.takeoverActive;
          lastMeta.capabilities = capInfo?.capabilities || lastMeta.capabilities;
          lastMeta.takeoverActive = tk;
          emitTelemetry({
            unchanged: true,
            sessionId: sessionIdAtStart,
            streamEpoch: epochAtStart,
            transport: capInfo?.transport || lastMeta.transport,
            captureMs: 0,
            width: lastMeta.width,
            height: lastMeta.height,
            capabilities: lastMeta.capabilities,
            takeoverActive: tk,
          });
        }
        if (closed || targetEpoch !== epochAtStart || targetSessionId !== sessionIdAtStart) return;
        scheduleNext(TELEMETRY_HEARTBEAT_MS);
        return;
      }

      const usingRfbPush = Boolean(
        cachedSession &&
        (cachedSession.transport === 'pve-rfb' || cachedSession.transport === 'rfb') &&
        lastSentFrameHash !== null &&
        !needFullKeyframe,
      );

      if (usingRfbPush && !dirtySinceLastFrame && !runForced) {
        if (targetEpoch === epochAtStart) inFlight = false;
        if (nowFn() - lastTelemetryAtMs >= TELEMETRY_HEARTBEAT_MS) {
          const capInfo = typeof uuService.getSessionTransportAndCapabilities === 'function'
            ? await uuService.getSessionTransportAndCapabilities(sessionIdAtStart).catch(() => null)
            : null;
          if (closed || targetEpoch !== epochAtStart || targetSessionId !== sessionIdAtStart) return;
          emitTelemetry({
            unchanged: true,
            sessionId: sessionIdAtStart,
            streamEpoch: epochAtStart,
            transport: capInfo?.transport || lastMeta.transport,
            captureMs: 0,
            width: lastMeta.width,
            height: lastMeta.height,
            capabilities: capInfo?.capabilities || lastMeta.capabilities,
            takeoverActive: lastMeta.takeoverActive,
          });
        }
        if (closed || targetEpoch !== epochAtStart || targetSessionId !== sessionIdAtStart) return;
        scheduleNext(Math.min(TELEMETRY_HEARTBEAT_MS, Math.max(250, TELEMETRY_HEARTBEAT_MS - (nowFn() - lastTelemetryAtMs))));
        return;
      }

      dirtySinceLastFrame = false;
      const captureAbort = new AbortController();
      activeCaptureAbort = captureAbort;
      const captureSignal = streamSession.signal
        ? AbortSignal.any([streamSession.signal, captureAbort.signal])
        : captureAbort.signal;
      const isStale = () => closed
        || targetEpoch !== epochAtStart
        || targetSessionId !== sessionIdAtStart
        || captureAbort.signal.aborted;
      const isPausedAfterStart = () => paused && !forcedWhilePaused;

      try {
        let session = cachedSession;
        const needTopoRefresh = !session
          || session.id !== sessionIdAtStart
          || session.state !== 'active'
          || (!isRemote && started - lastTopoAt >= STREAM_TOPO_REFRESH_MS);
        if (needTopoRefresh) {
          session = await resolveStreamSessionFast(sessionIdAtStart);
          if (isStale()) return;
          cachedSession = session;
          lastTopoAt = nowFn();
          bindRfbSubscription(session.id);
        }

        if (session.state === 'active') {
          // Try native RFB 0x02 dirty-rect keyframe stream first when supported
          if (
            allowDirtyRects &&
            (session.transport === 'pve-rfb' || session.transport === 'rfb') &&
            typeof uuService.buildRfbKeyframePacket === 'function'
          ) {
            const kf = await uuService.buildRfbKeyframePacket(session.id, { signal: captureSignal }).catch(() => null);
            if (isStale()) return;
            if (kf?.packet) {
              const captureMs = Math.max(0, Math.round(nowFn() - started));
              const capInfo = typeof uuService.getSessionTransportAndCapabilities === 'function'
                ? await uuService.getSessionTransportAndCapabilities(session.id).catch(() => null)
                : null;
              if (isStale()) return;
              if (isPausedAfterStart()) {
                needFullKeyframe = true;
                dirtySinceLastFrame = true;
                return;
              }
              const tkActive = typeof uuService.getTakeoverEntry === 'function'
                ? Boolean(uuService.getTakeoverEntry(session.id)?.active)
                : false;
              const sent = sendDirtyPacket(kf.packet, epochAtStart);
              const sentAt = nowFn();
              usingDirtyRectStream = true;
              needFullKeyframe = false;
              coalescedBounds = null;
              lastFrameSentAtMs = sentAt;
              if (sent === false) {
                backpressureUntilMs = sentAt + Math.max(40, intervalMs);
              }
              lastMeta = {
                transport: capInfo?.transport || session.transport,
                width: kf.width,
                height: kf.height,
                takeoverActive: tkActive,
                capabilities: capInfo?.capabilities || kf.capabilities || null,
              };
              bindRfbSubscription(session.id);
              emitTelemetry({
                unchanged: false,
                sessionId: session.id,
                streamEpoch: epochAtStart,
                transport: lastMeta.transport,
                captureMs,
                width: kf.width,
                height: kf.height,
                capabilities: lastMeta.capabilities,
                takeoverActive: tkActive,
              });
              if (targetEpoch === epochAtStart) {
                inFlight = false;
                scheduleNext(TELEMETRY_HEARTBEAT_MS);
              }
              return;
            }
          }

          if (isStale()) return;
          if (isPausedAfterStart()) {
            dirtySinceLastFrame = true;
            return;
          }
          usingDirtyRectStream = false;
          needFullKeyframe = false;

          const observeCtx = isRemote ? { ...context, signal: captureSignal } : context;
          const obs = await uuService.observeSession(
            session,
            { maxWidth, maxHeight, pngCompressionLevel: 1 },
            observeCtx,
          );
          if (isStale()) return;
          const captureMs = Math.max(0, Math.round(nowFn() - started));
          const frameHash = obs.frameHash || hashPngOrSample(obs.pngBuffer);
          const transport = obs.transport || session.transport || 'uu-win32';
          if (cachedSession && cachedSession.transport !== transport) {
            cachedSession = { ...cachedSession, transport };
            bindRfbSubscription(session.id);
          }

          const capInfo = typeof uuService.getSessionTransportAndCapabilities === 'function'
            ? await uuService.getSessionTransportAndCapabilities(session.id).catch(() => null)
            : null;
          if (isStale()) return;
          if (isPausedAfterStart()) {
            dirtySinceLastFrame = true;
            return;
          }
          const capabilities = capInfo?.capabilities || null;

          lastMeta = {
            transport,
            width: obs.logicalSize.width,
            height: obs.logicalSize.height,
            takeoverActive: Boolean(obs.takeoverActive),
            capabilities,
          };

          if (!isStale()) {
            if (lastSentFrameHash && frameHash === lastSentFrameHash) {
              if (nowFn() - lastTelemetryAtMs >= TELEMETRY_HEARTBEAT_MS) {
                emitTelemetry({
                  unchanged: true,
                  sessionId: session.id,
                  streamEpoch: epochAtStart,
                  transport,
                  captureMs,
                  width: obs.logicalSize.width,
                  height: obs.logicalSize.height,
                  capabilities,
                  takeoverActive: Boolean(obs.takeoverActive),
                });
              }
            } else {
              const packet = packStreamPngFrame({ ...obs, streamEpoch: epochAtStart });
              const sent = streamSession.sendBinary(packet);
              const sentAt = nowFn();
              lastSentFrameHash = frameHash;
              lastFrameSentAtMs = sentAt;
              if (sent === false) {
                backpressuredThisTick = true;
                backpressureUntilMs = sentAt + Math.max(40, intervalMs * 2);
              }
              emitTelemetry({
                unchanged: false,
                sessionId: session.id,
                streamEpoch: epochAtStart,
                transport,
                captureMs,
                width: obs.logicalSize.width,
                height: obs.logicalSize.height,
                capabilities,
                takeoverActive: Boolean(obs.takeoverActive),
              });
            }
          }
        } else if (!isStale()) {
          streamSession.sendText?.(
            JSON.stringify({
              type: 'sessionState',
              sessionId: session.id,
              streamEpoch: epochAtStart,
              state: session.state,
            }),
          );
        }
      } catch (error) {
        if (isStale()) return;
        cachedSession = null;
        usingDirtyRectStream = false;
        lastTopoAt = 0;
        dirtySinceLastFrame = true;
        uuService.invalidateTopologyCache?.();
        if (!closed) {
          streamSession.sendText?.(
            JSON.stringify({
              type: 'streamWarning',
              message: error?.message || String(error),
            }),
          );
        }
      } finally {
        if (activeCaptureAbort === captureAbort) {
          activeCaptureAbort = null;
        }
        if (targetEpoch === epochAtStart) {
          inFlight = false;
        }
      }

      if (isStale()) return;
      const elapsed = nowFn() - started;
      const isActiveRfbPush = cachedSession && (cachedSession.transport === 'pve-rfb' || cachedSession.transport === 'rfb');
      if ((usingDirtyRectStream || isActiveRfbPush) && !dirtySinceLastFrame && !needFullKeyframe) {
        scheduleNext(TELEMETRY_HEARTBEAT_MS);
      } else if (backpressuredThisTick) {
        scheduleNext(Math.max(50, intervalMs * 2));
      } else {
        scheduleNext(Math.max(25, intervalMs - elapsed));
      }
    };

    scheduleNext(10);

    return {
      protocol: 'uu-png-stream-v1',
      dirtyRectSupported: allowDirtyRects,
      sessionId: initialSession.id,
      streamEpoch: targetEpoch,
      label: initialSession.label,
      transport: initialSession.transport || 'uu-win32',
      width: initialSession.canvasBounds.width,
      height: initialSession.canvasBounds.height,
    };
  }

  async function handlePanelRequest(action, args = {}, context = {}) {
    const body = args && typeof args === 'object' ? args : {};
    switch (action) {
      case 'state':
        return listState(body, context);
      case 'frame':
        return captureFrame(body, context);
      case 'action':
        return performAction(body, context, { fromHumanPanel: true });
      default:
        return { ok: false, error: `Unsupported panel action: ${String(action)}` };
    }
  }

  async function dispose() {
    for (const subscriber of [...activeStreams]) {
      subscriber.stop();
    }
    activeStreams.clear();
  }

  return {
    peekState,
    listState,
    captureFrame,
    performAction,
    openPanelStream,
    handlePanelRequest,
    dispose,
  };
}
