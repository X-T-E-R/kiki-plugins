import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { packageFiles } from '../../../../scripts/package-files.mjs';
import { packLocalPlugin } from '../../../../scripts/pack.mjs';
import { validateRegistration } from '../../../../scripts/validate-registration.mjs';
import * as entryModule from '../entry.mjs';
import {
  CUA_PROVIDER_PROTOCOL,
  createCuaProviderBridge,
  resolveCuaProviderBusDir,
} from '../lib/cua-provider-bridge.mjs';
import { definitions } from '../lib/definitions.mjs';
import {
  computeContainedRect,
  computeStreamContentRect,
  mapContainedClientToRemote,
  mapPointToTarget,
  processCapturedStagePng,
} from '../lib/frame-math.mjs';
import { assertSafeRemoteKeyChord } from '../lib/key-map.mjs';
import {
  applyGridOverlay,
  computeSampledFrameDiff,
  decodePng,
  encodePng,
  hashPngOrSample,
} from '../lib/png-codec.mjs';
import {
  REMOTE_PYTHON_BRIDGE,
  asciiCharToQmpKeys,
  buildPveTargetId,
  buildQmpStepsForAction,
  buildSshBridgeArgs,
  createPveQmpDriver,
  mapPointToQmpAbs,
  normalizeQmpKeyChord,
  parsePpmP6,
  parsePveTargetId,
  ppmToPngBuffer,
} from '../lib/pve-qmp-driver.mjs';
import {
  CLIENT_POINTER_MAGIC,
  CLIENT_RAW_KEY_MAGIC,
  CLIENT_WHEEL_MAGIC,
  createUuPreviewService,
  decodeClientBinaryInput,
} from '../lib/preview-service.mjs';
import {
  DIRTY_FRAME_MAGIC,
  LOSSLESS_RFB_ENCODINGS,
  MAX_RFB_CLIPBOARD_BYTES,
  RECT_COPYRECT,
  RECT_DEFLATE_RGBA,
  RECT_RAW_RGBA,
  buildPveVncProxyArgs,
  buildVncSshTunnelArgs,
  buildVncTargetId,
  createRfbDriver,
  packDirtyRectFrame,
  parseVncTargetId,
  unpackDirtyRectFrame,
} from '../lib/rfb-driver.mjs';
import { createUuSlotHandlers } from '../lib/slots.mjs';
import { compileWin32StepsForAction, createUuRemoteService } from '../lib/uu-service.mjs';
import { createUuycCliClient, discoverUuycCli, parseCliJsonOutput } from '../lib/uuyc-cli.mjs';
import { createWin32SystemDriver } from '../lib/win32-driver.mjs';
import { classifyUuWindows, computeRescueBounds, normalizeSessionId } from '../lib/window-topology.mjs';
import {
  ALL_MODIFIER_RFB_KEYS,
  asciiCharToRfbKey,
  normalizeRfbKeyChord,
  resolveDomCodeOrKey,
  resolveRfbKeyToken,
} from '../lib/xt-scancode-map.mjs';
import {
  createServer as createRfbServer,
  encodings as RFB_ENCODINGS,
  keysyms as RFB_KEYSYMS,
  pixelFormats as RFB_PIXEL_FORMATS,
} from '../vendor/rfb2/dist/index.js';

const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const TMP_BASE = process.env.KIKI_UU_TEST_TMP
  ? path.resolve(process.env.KIKI_UU_TEST_TMP)
  : path.join(os.tmpdir(), 'kiki-uu-remote-tests');

async function makeTempDir(t, prefix = 'case-') {
  await mkdir(TMP_BASE, { recursive: true });
  const dir = await mkdtemp(path.join(TMP_BASE, prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
  return dir;
}

function buildSyntheticStagePng({
  width,
  height,
  topBar = 0,
  bottomBar = 0,
  leftBar = 0,
  rightBar = 0,
  barColor = [0, 0, 0],
  quadrants = false,
  fill = [42, 92, 148],
}) {
  const data = new Uint8Array(width * height * 4);
  const contentLeft = leftBar;
  const contentRight = width - rightBar;
  const contentTop = topBar;
  const contentBottom = height - bottomBar;
  const midX = contentLeft + Math.floor((contentRight - contentLeft) / 2);
  const midY = contentTop + Math.floor((contentBottom - contentTop) / 2);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const inBar = y < contentTop || y >= contentBottom || x < contentLeft || x >= contentRight;
      if (inBar) {
        data[idx] = barColor[0];
        data[idx + 1] = barColor[1];
        data[idx + 2] = barColor[2];
        data[idx + 3] = 255;
      } else if (quadrants) {
        if (x < midX && y < midY) {
          data[idx] = 220; data[idx + 1] = 50; data[idx + 2] = 50; // TL red
        } else if (x >= midX && y < midY) {
          data[idx] = 50; data[idx + 1] = 190; data[idx + 2] = 80; // TR green
        } else if (x < midX && y >= midY) {
          data[idx] = 50; data[idx + 1] = 100; data[idx + 2] = 220; // BL blue
        } else {
          data[idx] = 240; data[idx + 1] = 190; data[idx + 2] = 40; // BR amber
        }
        data[idx + 3] = 255;
      } else {
        data[idx] = fill[0];
        data[idx + 1] = fill[1];
        data[idx + 2] = fill[2];
        data[idx + 3] = 255;
      }
    }
  }
  return encodePng({ width, height, data });
}

function createMockDriverFixture() {
  const stagePng = buildSyntheticStagePng({
    width: 640,
    height: 400,
    topBar: 20,
    bottomBar: 20,
    quadrants: true,
  });

  const state = {
    cursor: { x: 4000, y: -400 },
    clipboard: 'initial clipboard',
    sentBatches: [],
    rescuedTargets: [],
    windowActions: [],
    sessions: [
      {
        id: 'uu:24780134',
        hwnd: 24780134,
        stageHwnd: 24780999,
        hasInnerStage: true,
        pid: 8812,
        label: 'Remote Mac Studio',
        className: 'Qt51519QWindowIcon',
        state: 'active',
        dpi: 216,
        scaleFactor: 2.25,
        outerBounds: { x: 3826, y: -723, width: 667, height: 518 },
        canvasBounds: { x: 3826, y: -633, width: 640, height: 400 },
      },
      {
        id: 'uu:24780555',
        hwnd: 24780555,
        stageHwnd: 24780556,
        hasInnerStage: true,
        pid: 8812,
        label: 'Office Workstation',
        className: 'Qt51519QWindowIcon',
        state: 'offscreen',
        dpi: 96,
        scaleFactor: 1,
        outerBounds: { x: 9200, y: -2400, width: 1280, height: 800 },
        canvasBounds: { x: 9200, y: -2310, width: 1280, height: 710 },
      },
    ],
  };

  const driver = {
    hostPlatform: 'win32',
    async discoverInstallation() {
      return {
        installed: true,
        executablePath: 'C:\\Program Files\\NetEase\\GameViewer\\bin\\GameViewer.exe',
        configuredExecutablePath: null,
        source: 'standard_path',
        serviceBinaries: ['C:\\Program Files\\NetEase\\GameViewer\\bin\\GameViewerService.exe'],
        uriSchemes: { uuremote: true, gameviewer: true },
        wingetId: 'NetEase.UURemote',
        portalUrl: 'https://uuyc.163.com/',
      };
    },
    async inspectTopology() {
      return {
        supported: true,
        hostPlatform: 'win32',
        monitors: [
          {
            deviceName: '\\\\.\\DISPLAY1',
            primary: true,
            bounds: { x: 0, y: 0, width: 2560, height: 1440 },
            workArea: { x: 0, y: 0, width: 2560, height: 1392 },
          },
          {
            deviceName: '\\\\.\\DISPLAY2',
            primary: false,
            bounds: { x: 3826, y: -723, width: 2560, height: 1600 },
            workArea: { x: 3826, y: -723, width: 2560, height: 1552 },
          },
        ],
        processes: [{ pid: 8812, name: 'GameViewer', path: null }],
        sessions: state.sessions.map((s) => ({ ...s })),
        launchers: [],
        ignored: [],
        cursor: { ...state.cursor },
        foregroundHwnd: 24780134,
      };
    },
    async getCursorState() {
      return { cursor: { ...state.cursor }, foregroundHwnd: 24780134 };
    },
    async captureSessionStage({ hwnd }) {
      const hit = state.sessions.find((s) => s.hwnd === hwnd);
      return {
        pngBuffer: stagePng,
        stageBounds: hit ? { ...hit.canvasBounds } : { x: 3826, y: -633, width: 640, height: 400 },
        outerBounds: hit ? { ...hit.outerBounds } : { x: 3826, y: -723, width: 667, height: 518 },
        cursor: { ...state.cursor },
      };
    },
    async recoverOffscreenWindows(targets) {
      state.rescuedTargets.push(...targets);
      for (const item of targets) {
        const match = state.sessions.find((s) => s.hwnd === item.hwnd);
        if (match) {
          match.state = 'active';
          match.outerBounds = { x: item.x, y: item.y, width: item.width, height: item.height };
        }
      }
      return { moved: targets };
    },
    async performWindowAction({ hwnd, mode }) {
      state.windowActions.push({ hwnd, mode });
      const match = state.sessions.find((s) => s.hwnd === hwnd);
      if (match && mode === 'restore') match.state = 'active';
      return { focused: true, outerBounds: match?.outerBounds, clientBounds: match?.canvasBounds };
    },
    async getClipboardText() {
      return state.clipboard;
    },
    async setClipboardText(text) {
      state.clipboard = text;
      return { ok: true };
    },
    async sendInputBatch(batch) {
      state.sentBatches.push(batch);
      const lastMove = [...batch.steps].reverse().find((s) => s.op === 'mouse_move');
      if (lastMove) {
        state.cursor = { x: lastMove.x, y: lastMove.y };
      }
      return { ok: true, cursor: { ...state.cursor }, foregroundHwnd: batch.hwndTop };
    },
    async openClientExecutable(exe) {
      return { launched: exe, pid: 9999 };
    },
    async openProtocolUri(uri) {
      return { opened: uri };
    },
    async dispose() {},
  };

  return { driver, state };
}

test('manifest, sync-manifest --check, validateRegistration, packageFiles, and repo cleanliness pass', async () => {
  const syncCheck = spawnSync(
    process.execPath,
    [path.join(PLUGIN_ROOT, 'scripts', 'sync-manifest.mjs'), '--check'],
    { encoding: 'utf8' },
  );
  assert.equal(syncCheck.status, 0, syncCheck.stderr);

  const manifest = JSON.parse(await readFile(path.join(PLUGIN_ROOT, 'kimi.plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'kiki-uu-remote');
  assert.equal(manifest.version, '0.4.5');
  assert.equal(entryModule.__FAST_PANEL_BOOT_V2__, true);
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest['x-kiki'].activation, 'app');
  assert.deepEqual(manifest['x-kiki'].tools, definitions);

  await validateRegistration(manifest, entryModule.register);

  const files = await packageFiles(PLUGIN_ROOT);
  assert.ok(files.includes('kimi.plugin.json'));
  assert.ok(files.includes('LICENSE'));
  assert.ok(files.includes('THIRD_PARTY_NOTICES.md'));
  assert.ok(files.includes('entry.mjs'));
  assert.ok(files.includes('panel.html'));
  assert.ok(files.includes('icon.svg'));
  assert.ok(files.includes('README.md'));
  assert.ok(files.includes('skills/uu-remote/SKILL.md'));
  assert.ok(files.includes('lib/win32-worker.ps1'));
  assert.ok(files.includes('lib/pve-qmp-driver.mjs'));
  assert.ok(files.includes('lib/rfb-driver.mjs'));
  assert.ok(files.includes('lib/xt-scancode-map.mjs'));
  assert.ok(files.includes('vendor/rfb2/LICENSE'));
  assert.ok(files.includes('vendor/rfb2/dist/index.js'));
  assert.ok(!files.some((f) => f.startsWith('test/') || f.startsWith('scripts/')));

  const deprecatedHost = ['web', 'uuremote', 'com'].join('.');
  for (const rel of files) {
    const text = await readFile(path.join(PLUGIN_ROOT, rel), 'utf8');
    assert.equal(text.includes(deprecatedHost), false, `Unexpected deprecated domain in ${rel}`);
  }

  const panelHtml = await readFile(path.join(PLUGIN_ROOT, 'panel.html'), 'utf8');
  assert.equal(/\p{Extended_Pictographic}/u.test(panelHtml), false, 'panel.html must contain zero UI emojis');
  assert.doesNotMatch(panelHtml, /data may be stale|results may be incomplete|数据可能已过期|结果可能不完整|仅供预览/i);
  assert.doesNotMatch(panelHtml, /\b(?:localStorage|sessionStorage)\./);
  assert.match(panelHtml, /safeStorage/);
  assert.match(panelHtml, /execCommand\('copy'\)/);
  assert.match(panelHtml, /object-fit:\s*contain/);
  assert.match(panelHtml, /URLSearchParams\(window\.location\.search\)\.get\('theme'\)/);
  assert.ok(panelHtml.includes('Takeover Control'));
  assert.ok(panelHtml.includes('Rescue Off-screen'));
});

test('entry.mjs activate/deactivate lifecycle manages provider bus lease and packLocalPlugin builds clean zip', async (t) => {
  const dir = await makeTempDir(t, 'lifecycle-pack-');
  const kikiHome = path.join(dir, 'kiki-home');
  const dataDir = path.join(kikiHome, 'plugins', 'data', 'kiki-uu-remote');
  const expectedLeasePath = path.join(kikiHome, 'plugins', 'data', 'kiki-cua', 'providers', 'kiki-uu-remote.json');

  const prevBusEnv = process.env.KIKI_CUA_BUS_DIR;
  const prevHomeEnv = process.env.KIKI_HOME;
  const prevKimiHomeEnv = process.env.KIMI_CODE_HOME;
  delete process.env.KIKI_CUA_BUS_DIR;
  delete process.env.KIKI_HOME;
  delete process.env.KIMI_CODE_HOME;

  t.after(async () => {
    if (prevBusEnv !== undefined) process.env.KIKI_CUA_BUS_DIR = prevBusEnv;
    if (prevHomeEnv !== undefined) process.env.KIKI_HOME = prevHomeEnv;
    if (prevKimiHomeEnv !== undefined) process.env.KIMI_CODE_HOME = prevKimiHomeEnv;
    await entryModule.deactivate();
  });

  const ac = new AbortController();
  const leaseReceipt = await entryModule.activate({
    settings: {},
    userHome: dir,
    dataDir,
    signal: ac.signal,
  });

  assert.equal(leaseReceipt.registered, true);
  assert.equal(existsSync(expectedLeasePath), true);
  const lease = JSON.parse(await readFile(expectedLeasePath, 'utf8'));
  const health = await (
    await fetch(`${lease.endpoint}/v1/health`, {
      headers: { Authorization: `Bearer ${lease.authToken}` },
    })
  ).json();
  assert.equal(health.ok, true);
  assert.equal(health.providerId, 'kiki-uu-remote');

  await entryModule.deactivate();
  assert.equal(existsSync(expectedLeasePath), false);

  const zipOutDir = path.join(dir, 'dist');
  await mkdir(zipOutDir, { recursive: true });
  const zipFile = await packLocalPlugin({
    id: 'kiki-uu-remote',
    pluginsRoot: path.resolve(PLUGIN_ROOT, '..', '..'),
    outDir: zipOutDir,
  });
  assert.equal(existsSync(zipFile), true);
});

test('computeStreamContentRect trims symmetric letterbox/pillarbox and guards dark/all-black screens', () => {
  // 1. Symmetric letterbox (top=28, bottom=28)
  const letterboxPng = buildSyntheticStagePng({
    width: 320,
    height: 236,
    topBar: 28,
    bottomBar: 28,
    barColor: [2, 2, 2],
  });
  const lb = computeStreamContentRect(letterboxPng);
  assert.equal(lb.trimmed, true);
  assert.equal(lb.axis, 'letterbox');
  assert.deepEqual({ x: lb.x, y: lb.y, width: lb.width, height: lb.height }, {
    x: 0,
    y: 28,
    width: 320,
    height: 180,
  });

  // 2. Symmetric pillarbox (left=40, right=40)
  const pillarboxPng = buildSyntheticStagePng({
    width: 400,
    height: 180,
    leftBar: 40,
    rightBar: 40,
    barColor: [5, 5, 5],
  });
  const pb = computeStreamContentRect(pillarboxPng);
  assert.equal(pb.trimmed, true);
  assert.equal(pb.axis, 'pillarbox');
  assert.deepEqual({ x: pb.x, y: pb.y, width: pb.width, height: pb.height }, {
    x: 40,
    y: 0,
    width: 320,
    height: 180,
  });

  // 3. All-black sleeping remote desktop -> NEVER collapses to 0x0
  const allBlackPng = buildSyntheticStagePng({
    width: 320,
    height: 200,
    fill: [0, 0, 0],
  });
  const blackRect = computeStreamContentRect(allBlackPng);
  assert.equal(blackRect.trimmed, false);
  assert.equal(blackRect.reason, 'all_black');
  assert.equal(blackRect.width, 320);
  assert.equal(blackRect.height, 200);

  // 4. Four-sided dark border around centered login card -> mutual exclusivity rejects collapse
  const fourSideDarkPng = buildSyntheticStagePng({
    width: 400,
    height: 300,
    topBar: 50,
    bottomBar: 50,
    leftBar: 60,
    rightBar: 60,
  });
  const fourSide = computeStreamContentRect(fourSideDarkPng);
  assert.equal(fourSide.trimmed, false);
  assert.equal(fourSide.reason, 'four_sided_margin_rejected');
  assert.equal(fourSide.width, 400);
  assert.equal(fourSide.height, 300);

  // 5. Asymmetric black header (top=60, bottom=0) -> symmetry guard preserves full desktop
  const asymmetricPng = buildSyntheticStagePng({
    width: 320,
    height: 200,
    topBar: 60,
    bottomBar: 0,
  });
  const asym = computeStreamContentRect(asymmetricPng);
  assert.equal(asym.trimmed, false);
  assert.equal(asym.width, 320);
  assert.equal(asym.height, 200);

  // 6. Explicit remoteAspect override ("16:9" inside 1920x1200)
  const overrideRect = computeStreamContentRect(
    { width: 1920, height: 1200, data: new Uint8Array(0) },
    { remoteAspect: '16:9' },
  );
  assert.deepEqual(
    { x: overrideRect.x, y: overrideRect.y, width: overrideRect.width, height: overrideRect.height },
    { x: 0, y: 60, width: 1920, height: 1080 },
  );
});

test('mapPointToTarget maps normalized_1000 cleanly across negative multi-monitor stage bounds', () => {
  // Empirical multi-monitor stage: outer=(3826, -723, 2588x1628), inner stage=(3826, -633, 2561x1510)
  const stageBounds = { x: 3826, y: -633, width: 2561, height: 1510 };
  const contentRect = { x: 0, y: 35, width: 2561, height: 1440 };

  const topLeft = mapPointToTarget({
    x: 0,
    y: 0,
    coordinateMode: 'normalized_1000',
    stageBounds,
    contentRect,
  });
  assert.equal(topLeft.screenX, 3826);
  assert.equal(topLeft.screenY, -598);

  const center = mapPointToTarget({
    x: 500,
    y: 500,
    coordinateMode: 'normalized_1000',
    stageBounds,
    contentRect,
  });
  assert.equal(center.screenX, 3826 + Math.round(0.5 * (2561 - 1)));
  assert.equal(center.screenY, -633 + 35 + Math.round(0.5 * (1440 - 1)));

  const bottomRight = mapPointToTarget({
    x: 1000,
    y: 1000,
    coordinateMode: 'normalized_1000',
    stageBounds,
    contentRect,
  });
  assert.equal(bottomRight.screenX, 3826 + 2560);
  assert.equal(bottomRight.screenY, -598 + 1439);
});

test('classifyUuWindows separates launcher, inner GameViewer stage, minimized, offscreen, and toolbar popups', () => {
  const monitors = [
    {
      primary: true,
      bounds: { x: 0, y: 0, width: 2560, height: 1440 },
      workArea: { x: 0, y: 0, width: 2560, height: 1392 },
    },
    {
      primary: false,
      bounds: { x: 3826, y: -723, width: 2560, height: 1600 },
      workArea: { x: 3826, y: -723, width: 2560, height: 1552 },
    },
  ];

  const rawWindows = [
    {
      hwnd: 1001,
      pid: 4200,
      className: 'Qt51519QWindowIcon',
      title: 'UU远程',
      visible: true,
      isIconic: false,
      dpi: 96,
      outerBounds: { x: 200, y: 150, width: 980, height: 640 },
      clientBounds: { x: 200, y: 150, width: 980, height: 640 },
      children: [{ hwnd: 1002, className: 'Chrome_WidgetWin_0', title: '', visible: true, bounds: { x: 200, y: 200, width: 980, height: 590 } }],
    },
    {
      hwnd: 24780134,
      pid: 4200,
      className: 'Qt51519QWindowIcon',
      title: 'Remote Mac Studio',
      visible: true,
      isIconic: false,
      dpi: 216,
      outerBounds: { x: 3826, y: -723, width: 2588, height: 1628 },
      clientBounds: { x: 3826, y: -723, width: 2561, height: 1600 },
      children: [
        { hwnd: 24780190, className: 'Qt51519QWindowIcon', title: 'HeaderBar', visible: true, clientBounds: { x: 3826, y: -723, width: 2561, height: 90 } },
        { hwnd: 24780200, className: 'Qt51519QWindowIcon', title: 'GameViewer', visible: true, clientBounds: { x: 3826, y: -633, width: 2561, height: 1510 } },
      ],
    },
    {
      hwnd: 3001,
      pid: 4200,
      className: 'Qt51519QWindowIcon',
      title: 'Office Workstation',
      visible: true,
      isIconic: true,
      dpi: 96,
      outerBounds: { x: -32000, y: -32000, width: 160, height: 28 },
      clientBounds: { x: -32000, y: -32000, width: 160, height: 28 },
      children: [],
    },
    {
      hwnd: 4001,
      pid: 4200,
      className: 'Qt51519QWindowIcon',
      title: 'Lab Linux Node',
      visible: true,
      isIconic: false,
      dpi: 144,
      outerBounds: { x: -4800, y: 200, width: 1920, height: 1080 },
      clientBounds: { x: -4800, y: 260, width: 1920, height: 1020 },
      children: [],
    },
    {
      hwnd: 5001,
      pid: 4200,
      className: 'Qt51519QWindowToolSaveBits',
      title: 'GameViewer',
      visible: true,
      isIconic: false,
      dpi: 216,
      outerBounds: { x: 4800, y: -723, width: 216, height: 306 },
      children: [],
    },
  ];

  const { sessions, launchers, ignored } = classifyUuWindows(rawWindows, monitors);
  assert.equal(launchers.length, 1);
  assert.equal(launchers[0].hwnd, 1001);
  assert.equal(ignored.length, 1);
  assert.equal(ignored[0].reason, 'toolbar_popup');

  assert.equal(sessions.length, 3);
  const active = sessions.find((s) => s.id === 'uu:24780134');
  assert.equal(active.state, 'active');
  assert.equal(active.stageHwnd, 24780200);
  assert.deepEqual(active.canvasBounds, { x: 3826, y: -633, width: 2561, height: 1510 });

  const minimized = sessions.find((s) => s.id === 'uu:3001');
  assert.equal(minimized.state, 'minimized');

  const offscreen = sessions.find((s) => s.id === 'uu:4001');
  assert.equal(offscreen.state, 'offscreen');
  const rescued = computeRescueBounds(offscreen.outerBounds, monitors[0], 0);
  assert.ok(rescued.x >= 0 && rescued.y >= 0);
  assert.ok(rescued.x + rescued.width <= monitors[0].workArea.width);
  assert.ok(rescued.y + rescued.height <= monitors[0].workArea.height);
});

test('uuyc-cli client strips UTF-8 BOM, merges paired devices/terminals, and enforces non-empty disconnect deviceId', async (t) => {
  const dir = await makeTempDir(t, 'uuyc-cli-');
  const mockCliPath = path.join(dir, 'mock-uuyc-cli.mjs');
  const logPath = path.join(dir, 'invocations.json');

  await writeFile(
    mockCliPath,
    `import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const logFile = ${JSON.stringify(logPath)};
const args = process.argv.slice(2);
const prev = existsSync(logFile) ? JSON.parse(readFileSync(logFile, 'utf8')) : [];
prev.push(args);
writeFileSync(logFile, JSON.stringify(prev));

const bom = '\\uFEFF';
if (args[0] === '--version') {
  process.stdout.write(bom + '4.46.0.4716\\r\\n');
  process.exit(0);
}
if (args[0] === 'status' && args.includes('--json')) {
  process.stdout.write(bom + JSON.stringify({ app_running: true, logged_in: true, version: '4.46.0' }));
  process.exit(0);
}
if (args[0] === 'device' && args[1] === 'list') {
  process.stdout.write(bom + JSON.stringify({
    devices: [
      { device_id: 'dev-mac-01', name: 'Remote Mac Studio', online: true, os: 'macOS' },
      { device_id: 'dev-win-02', name: 'Office Workstation', online: false, os: 'Windows' }
    ]
  }));
  process.exit(0);
}
if (args[0] === 'device' && args[1] === 'status') {
  process.stdout.write(bom + JSON.stringify({
    connections: [{ device_id: 'dev-mac-01', status: 'connected' }]
  }));
  process.exit(0);
}
if (args[0] === 'term' && args[1] === '-d' && args[3] === 'ls') {
  process.stdout.write(bom + JSON.stringify({
    sessions: [{ name: 'build-shell', id: 'term-1', device_id: args[2] }]
  }));
  process.exit(0);
}
if (args[0] === 'device' && args[1] === 'connect') {
  process.stdout.write(bom + JSON.stringify({ connected: true, device_id: args[2] }));
  process.exit(0);
}
if (args[0] === 'device' && args[1] === 'disconnect') {
  if (!args[2] || args[2].startsWith('-')) {
    process.stderr.write('FATAL: disconnect called without positional deviceId!\\n');
    process.exit(99);
  }
  process.stdout.write(bom + JSON.stringify({ disconnected: true, device_id: args[2] }));
  process.exit(0);
}
process.exit(2);
`,
    'utf8',
  );

  assert.deepEqual(parseCliJsonOutput('\uFEFF{"ok":true}\n'), { ok: true });

  const discovered = await discoverUuycCli({ settings: { cliPath: mockCliPath } });
  assert.equal(discovered.available, true);
  assert.equal(discovered.path, mockCliPath);

  const { driver } = createMockDriverFixture();
  const cliClient = createUuycCliClient();
  const service = createUuRemoteService({
    systemDriver: driver,
    cliClient,
    stateDir: path.join(dir, 'state'),
  });

  const settings = { cliPath: mockCliPath };
  const status = await service.getStatus({}, { settings });
  assert.equal(status.cli.version, '4.46.0.4716');
  assert.equal(status.cli.diagnostics.logged_in, true);

  const sessionList = await service.manageSessions(
    { action: 'list', includeDevices: true, includeTerminals: true },
    { settings },
  );
  assert.equal(sessionList.pairedDevices.length, 2);
  assert.equal(sessionList.pairedDevices[0].name, 'Remote Mac Studio');
  assert.equal(sessionList.pairedDevices[0].connected, true);
  assert.equal(sessionList.remoteTerminals.length, 1);
  assert.equal(sessionList.remoteTerminals[0].terminals[0].name, 'build-shell');

  const connectRes = await service.launchAction(
    { action: 'connect_device', deviceId: 'dev-mac-01', waitForWindowMs: 0 },
    { settings },
  );
  assert.equal(connectRes.ok, true);
  assert.equal(connectRes.deviceId, 'dev-mac-01');

  // Disconnect guard: empty, missing, or flag-prefixed deviceId MUST fail before spawning CLI!
  for (const badId of [undefined, '', '   ', '--all', '-h']) {
    await assert.rejects(
      service.launchAction({ action: 'disconnect_device', deviceId: badId }, { settings }),
      /deviceId/i,
    );
  }

  const disconnectRes = await service.launchAction(
    { action: 'disconnect_device', deviceId: 'dev-mac-01' },
    { settings },
  );
  assert.equal(disconnectRes.ok, true);

  const invocations = JSON.parse(await readFile(logPath, 'utf8'));
  const disconnectCalls = invocations.filter((argv) => argv[0] === 'device' && argv[1] === 'disconnect');
  assert.equal(disconnectCalls.length, 1);
  assert.deepEqual(disconnectCalls[0], ['device', 'disconnect', 'dev-mac-01', '--json']);
});

test('key safety blocks Ctrl+Alt client hotkeys and physical cursor displacement locks Human Takeover', async (t) => {
  assert.throws(() => assertSafeRemoteKeyChord('Ctrl+Alt+Enter'), /Ctrl\+Alt/i);
  assert.throws(() => assertSafeRemoteKeyChord(['Control', 'Alt', 'f']), /Ctrl\+Alt/i);
  assert.equal(assertSafeRemoteKeyChord('Ctrl+Alt+Enter', { allowClientHotkey: true }).length, 3);
  assert.equal(assertSafeRemoteKeyChord('Ctrl+Shift+Esc').length, 3);

  const dir = await makeTempDir(t, 'takeover-');
  const { driver, state } = createMockDriverFixture();
  const service = createUuRemoteService({
    systemDriver: driver,
    stateDir: dir,
  });

  const firstClick = await service.controlSession(
    {
      sessionId: 'uu:24780134',
      action: 'click',
      x: 500,
      y: 500,
      observeAfter: false,
    },
    { settings: { takeoverThresholdPx: 48 } },
  );
  assert.equal(firstClick.ok, true);
  assert.equal(state.sentBatches.length, 1);

  // Simulate a human physically moving the mouse 160px away during active agent control
  state.cursor = { x: state.cursor.x + 160, y: state.cursor.y };

  const secondClick = await service.controlSession(
    {
      sessionId: 'uu:24780134',
      action: 'click',
      x: 200,
      y: 200,
      observeAfter: false,
    },
    { settings: { takeoverThresholdPx: 48 } },
  );
  assert.equal(secondClick.ok, false);
  assert.equal(secondClick.code, 'human_takeover_active');
  assert.equal(secondClick.takeoverActive, true);
  assert.equal(state.sentBatches.length, 1, 'SendInput must not run when displacement trips takeover');

  // Agent tool cannot self-release or override a human-held takeover lock
  const deniedRelease = await service.manageSessions({ action: 'takeover', sessionId: 'uu:24780134', active: false });
  assert.equal(deniedRelease.ok, false);
  assert.equal(deniedRelease.code, 'human_takeover_active');
  const deniedOverride = await service.controlSession(
    { sessionId: 'uu:24780134', action: 'click', x: 200, y: 200, observeAfter: false, overrideHumanTakeover: true },
    { settings: { takeoverThresholdPx: 48 } },
  );
  assert.equal(deniedOverride.ok, false);
  assert.equal(deniedOverride.code, 'human_takeover_active');

  // Releasing takeover via human panel/HTTP route restores agent control
  await service.setTakeover({ sessionId: 'uu:24780134', active: false, source: 'panel' });
  const thirdClick = await service.controlSession(
    {
      sessionId: 'uu:24780134',
      action: 'click',
      x: 200,
      y: 200,
      observeAfter: false,
    },
    { settings: { takeoverThresholdPx: 48 } },
  );
  assert.equal(thirdClick.ok, true);
  assert.equal(state.sentBatches.length, 2);
});

test('resolveCuaProviderBusDir honors all 5 precedence tiers and loopback bus serves /v1/* end-to-end', async (t) => {
  const dir = await makeTempDir(t, 'bus-e2e-');

  // Precedence tier checks
  assert.equal(
    resolveCuaProviderBusDir({
      env: { KIKI_CUA_BUS_DIR: path.join(dir, 'tier1'), KIKI_HOME: path.join(dir, 'tier2') },
      dataDir: path.join(dir, 'plugins', 'data', 'kiki-uu-remote'),
    }),
    path.resolve(dir, 'tier1'),
  );
  assert.equal(
    resolveCuaProviderBusDir({
      context: { kikiHome: path.join(dir, 'tier2-ctx') },
      env: { KIKI_HOME: path.join(dir, 'tier2-env') },
    }),
    path.join(path.resolve(dir, 'tier2-ctx'), 'plugins', 'data', 'kiki-cua', 'providers'),
  );
  assert.equal(
    resolveCuaProviderBusDir({
      env: {},
      dataDir: path.join(dir, 'home3', 'plugins', 'data', 'kiki-uu-remote'),
    }),
    path.join(path.resolve(dir, 'home3'), 'plugins', 'data', 'kiki-cua', 'providers'),
  );
  assert.equal(
    resolveCuaProviderBusDir({
      env: {},
      pluginRoot: path.join(dir, 'home4', 'plugins', 'managed', 'kiki-uu-remote'),
      pluginId: 'kiki-uu-remote',
    }),
    path.join(path.resolve(dir, 'home4'), 'plugins', 'data', 'kiki-cua', 'providers'),
  );
  assert.equal(
    resolveCuaProviderBusDir({
      env: {},
      pluginRoot: path.join(dir, 'unmanaged'),
      homedir: () => path.join(dir, 'home5'),
    }),
    path.join(dir, 'home5', '.kiki', 'plugins', 'data', 'kiki-cua', 'providers'),
  );

  // Start live loopback provider bus server
  const busDir = path.join(dir, 'bus');
  const { driver, state } = createMockDriverFixture();
  const uuService = createUuRemoteService({
    systemDriver: driver,
    stateDir: path.join(dir, 'state'),
  });
  const bridge = createCuaProviderBridge({
    uuService,
    heartbeatMs: 5000,
    ttlMs: 35000,
    env: { KIKI_CUA_BUS_DIR: busDir },
  });
  t.after(() => bridge.stop());

  const started = await bridge.start({});
  assert.equal(started.registered, true);
  assert.match(started.endpoint, /^http:\/\/127\.0\.0\.1:\d{2,5}$/);

  const leasePath = path.join(busDir, 'kiki-uu-remote.json');
  const lease = JSON.parse(await readFile(leasePath, 'utf8'));
  assert.equal(lease.protocol, CUA_PROVIDER_PROTOCOL);
  assert.equal(lease.providerId, 'kiki-uu-remote');
  assert.equal(lease.authToken.length, 64);
  assert.deepEqual(lease.capabilities, ['targets', 'observe', 'act', 'clipboard', 'takeover']);

  // Unauthorized requests are denied with 401
  const unauthResp = await fetch(`${lease.endpoint}/v1/health`);
  assert.equal(unauthResp.status, 401);
  const wrongTokenResp = await fetch(`${lease.endpoint}/v1/health`, {
    headers: { Authorization: `Bearer ${'0'.repeat(64)}` },
  });
  assert.equal(wrongTokenResp.status, 401);

  const authHeaders = {
    Authorization: `Bearer ${lease.authToken}`,
    'Content-Type': 'application/json',
  };

  // GET /v1/health
  const health = await (await fetch(`${lease.endpoint}/v1/health`, { headers: authHeaders })).json();
  assert.equal(health.ok, true);
  assert.equal(health.providerId, 'kiki-uu-remote');

  // GET /v1/targets
  const targetsRes = await (await fetch(`${lease.endpoint}/v1/targets`, { headers: authHeaders })).json();
  assert.equal(targetsRes.ok, true);
  assert.equal(targetsRes.targets.length, 2);
  const macTarget = targetsRes.targets.find((item) => item.id === 'uu:24780134');
  assert.equal(macTarget.online, true);
  assert.equal(macTarget.label, 'Remote Mac Studio');

  // POST /v1/observe (full trimmed frame + zoomed bottom-right quadrant)
  const fullObs = await (
    await fetch(`${lease.endpoint}/v1/observe`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ targetId: 'uu:24780134', maxWidth: 1280, maxHeight: 800 }),
    })
  ).json();
  assert.equal(fullObs.ok, true);
  assert.deepEqual(fullObs.contentRect, { x: 0, y: 20, width: 640, height: 360 });
  assert.deepEqual(fullObs.logicalSize, { width: 640, height: 360 });
  assert.equal(fullObs.cropBounds, null);

  const zoomObs = await (
    await fetch(`${lease.endpoint}/v1/observe`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        targetId: 'uu:24780134',
        coordinateMode: 'normalized_1000',
        zoom: { x: 500, y: 500, width: 500, height: 500 },
        maxWidth: 640,
        maxHeight: 360,
      }),
    })
  ).json();
  assert.equal(zoomObs.ok, true);
  assert.deepEqual(zoomObs.cropBounds, { x: 320, y: 180, width: 320, height: 180 });
  assert.deepEqual(zoomObs.imageSize, { width: 320, height: 180 });
  const decodedZoom = decodePng(Buffer.from(zoomObs.imageBase64, 'base64'));
  // Bottom-right quadrant is amber (240, 190, 40)
  assert.equal(decodedZoom.data[0], 240);
  assert.equal(decodedZoom.data[1], 190);
  assert.equal(decodedZoom.data[2], 40);

  // POST /v1/act
  const actRes = await (
    await fetch(`${lease.endpoint}/v1/act`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        targetId: 'uu:24780134',
        coordinateMode: 'normalized_1000',
        actions: [
          { kind: 'click', x: 500, y: 500, button: 'left', count: 1 },
          { kind: 'clipboard_set', text: 'hello workstation' },
          { kind: 'clipboard_get' },
        ],
      }),
    })
  ).json();
  assert.equal(actRes.ok, true);
  assert.equal(actRes.executed, 3);
  assert.equal(actRes.results[2].text, 'hello workstation');
  assert.equal(state.clipboard, 'hello workstation');

  // POST /v1/takeover -> blocks /v1/act with 409 human_takeover_active
  const tkOn = await (
    await fetch(`${lease.endpoint}/v1/takeover`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ targetId: 'uu:24780134', active: true, holder: 'human', reason: 'Manual review' }),
    })
  ).json();
  assert.equal(tkOn.takeoverActive, true);
  assert.equal(tkOn.controlledBy, 'human');

  const blockedResp = await fetch(`${lease.endpoint}/v1/act`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      targetId: 'uu:24780134',
      actions: [{ kind: 'click', x: 100, y: 100 }],
    }),
  });
  assert.equal(blockedResp.status, 409);
  const blockedBody = await blockedResp.json();
  assert.equal(blockedBody.ok, false);
  assert.equal(blockedBody.code, 'human_takeover_active');
  assert.equal(blockedBody.takeoverActive, true);

  // F2: Provider bus /v1/takeover(active:false) and /v1/act(overrideHumanTakeover:true) with bearer-only MUST be rejected with 409
  const bearerOnlyOverrideRes = await fetch(`${lease.endpoint}/v1/act`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${lease.authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      targetId: 'uu:24780134',
      overrideHumanTakeover: true,
      actions: [{ kind: 'click', x: 500, y: 500 }],
    }),
  });
  assert.equal(bearerOnlyOverrideRes.status, 409);
  const bearerOnlyOverrideBody = await bearerOnlyOverrideRes.json();
  assert.equal(bearerOnlyOverrideBody.code, 'human_takeover_active');

  const bearerOnlyReleaseRes = await fetch(`${lease.endpoint}/v1/takeover`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${lease.authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ targetId: 'uu:24780134', active: false }),
  });
  assert.equal(bearerOnlyReleaseRes.status, 409);
  const bearerOnlyReleaseBody = await bearerOnlyReleaseRes.json();
  assert.equal(bearerOnlyReleaseBody.code, 'human_takeover_active');

  // With verified X-Kiki-Human-Panel-Token, panel takeover release succeeds
  assert.ok(typeof lease.humanPanelToken === 'string' && lease.humanPanelToken.length >= 16);
  const panelReleaseRes = await fetch(`${lease.endpoint}/v1/takeover`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${lease.authToken}`,
      'X-Kiki-Human-Panel-Token': lease.humanPanelToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ targetId: 'uu:24780134', active: false }),
  });
  assert.equal(panelReleaseRes.status, 200);
  const panelReleaseBody = await panelReleaseRes.json();
  assert.equal(panelReleaseBody.takeoverActive, false);

  // Deactivate/stop removes lease file cleanly
  await bridge.stop();
  assert.equal(existsSync(leasePath), false);
});

test('previewService streams binary PNG packets over openPanelStream and serves E5/E12 slots', async (t) => {
  const dir = await makeTempDir(t, 'preview-');
  const { driver, state } = createMockDriverFixture();
  const uuService = createUuRemoteService({ systemDriver: driver, stateDir: dir });
  const previewService = createUuPreviewService({ uuService });
  t.after(() => previewService.dispose());

  const panelState = await previewService.handlePanelRequest('state', { includeDevices: false }, {});
  assert.equal(panelState.ok, true);
  assert.equal(panelState.offscreenCount, 1);

  const rescueRes = await previewService.handlePanelRequest('action', { action: 'rescueOffscreen' }, {});
  assert.equal(rescueRes.ok, true);
  assert.equal(rescueRes.rescuedCount, 1);
  assert.equal(state.rescuedTargets.length, 1);

  // Binary stream handshake + frame delivery
  const binaryPackets = [];
  let closeHook = null;
  const mockStreamSession = {
    bufferedAmount: () => 0,
    sendBinary(buf) {
      binaryPackets.push(buf);
      return true;
    },
    sendText() {},
    onClose(fn) {
      closeHook = fn;
    },
    onText() {},
  };

  const handshake = await previewService.openPanelStream(
    'screen',
    { sessionId: 'uu:24780134', fps: 15, maxWidth: 640 },
    mockStreamSession,
    {},
  );
  assert.equal(handshake.protocol, 'uu-png-stream-v1');

  const deadline = Date.now() + 2000;
  while (binaryPackets.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  closeHook?.();

  assert.ok(binaryPackets.length >= 1);
  const pkt = binaryPackets[0];
  assert.equal(pkt[0], 0x55);
  assert.equal(pkt[1], 0x52);
  assert.equal(pkt[2] & 1, 1); // contentTrimmed flag
  const decoded = decodePng(pkt.subarray(16));
  assert.equal(decoded.width, 640);
  assert.equal(decoded.height, 360);

  const slots = createUuSlotHandlers(previewService);
  const promptCtx = await slots['E5:prompt-context']({}, {});
  assert.equal(promptCtx.sections.length, 1);
  assert.match(promptCtx.sections[0].content, /uu:24780134/);

  const guiDescribe = await slots['E12:server-gui-slots']({ kind: 'describe' }, {});
  assert.equal(guiDescribe.guiSlots.some((s) => s.slot === 'inspector-tab'), false);
  assert.equal(guiDescribe.guiSlots.some((s) => s.slot === 'sidebar-nav'), false);
  assert.equal(guiDescribe.guiSlots.some((s) => s.slot === 'sidebar-panel'), false);
  assert.ok(guiDescribe.guiSlots.some((s) => s.slot === 'composer-toolbar' && s.icon === 'monitor' && s.action?.panelId === 'preview'));
  assert.ok(guiDescribe.guiSlots.some((s) => s.slot === 'slash-command' && s.command === 'uu-remote' && s.action?.panelId === 'preview'));
  assert.ok(guiDescribe.guiSlots.some((s) => s.id === 'uu-active-capsule' && s.action?.panelId === 'preview'));

  // Contained canvas inverse mapping deducts pillarbox/letterbox bars accurately
  const contained = computeContainedRect(800, 600, 1920, 1080);
  assert.deepEqual({ x: contained.x, y: contained.y, width: contained.width, height: contained.height }, {
    x: 0,
    y: 75,
    width: 800,
    height: 450,
  });
  const topMarginClick = mapContainedClientToRemote(400, 30, 800, 600, { width: 1920, height: 1080 });
  assert.equal(topMarginClick.inside, false);
  const centerClick = mapContainedClientToRemote(400, 300, 800, 600, { width: 1920, height: 1080 });
  assert.equal(centerClick.inside, true);
  assert.deepEqual({ targetX: centerClick.targetX, targetY: centerClick.targetY, normX: centerClick.normX, normY: centerClick.normY }, {
    targetX: Math.round(0.5 * 1919),
    targetY: Math.round(0.5 * 1079),
    normX: 500,
    normY: 500,
  });

  // Direct canvas HTTP route actions: auto-engages Human Takeover, supports right+modifier click, drag, scroll, key chord, and clipboard paste
  for (const body of [
    {
      action: 'input',
      sessionId: 'uu:24780134',
      subAction: 'click',
      coordinateMode: 'normalized_1000',
      x: 500,
      y: 500,
      button: 'right',
      count: 1,
      modifiers: ['Ctrl'],
      fromHumanPanel: true,
    },
    {
      action: 'input',
      sessionId: 'uu:24780134',
      subAction: 'drag',
      coordinateMode: 'normalized_1000',
      startX: 250,
      startY: 300,
      endX: 750,
      endY: 650,
      button: 'left',
      durationMs: 180,
      fromHumanPanel: true,
    },
    {
      action: 'input',
      sessionId: 'uu:24780134',
      subAction: 'scroll',
      coordinateMode: 'normalized_1000',
      x: 500,
      y: 500,
      deltaX: 0,
      deltaY: 240,
      fromHumanPanel: true,
    },
    {
      action: 'input',
      sessionId: 'uu:24780134',
      subAction: 'key',
      keys: ['Ctrl', 'C'],
      fromHumanPanel: true,
    },
    {
      action: 'input',
      sessionId: 'uu:24780134',
      subAction: 'paste',
      text: '远端剪贴板直发',
      fromHumanPanel: true,
    },
  ]) {
    const actRoute = await slots['E12:server-gui-slots'](
      {
        kind: 'http-route',
        method: 'POST',
        subpath: '/preview/action',
        body,
      },
      {},
    );
    assert.equal(actRoute.status, 200);
    assert.equal(actRoute.data.ok, true);
    assert.equal(actRoute.data.takeoverActive, true);
  }

  // Background agent action without overrideHumanTakeover is blocked while human panel takeover is active
  const agentBlocked = await uuService.controlSession(
    { sessionId: 'uu:24780134', action: 'click', x: 100, y: 100 },
    {},
  );
  assert.equal(agentBlocked.ok, false);
  assert.equal(agentBlocked.code, 'human_takeover_active');

  // Release takeover cleanly via /preview/action
  const releaseRoute = await slots['E12:server-gui-slots'](
    {
      kind: 'http-route',
      method: 'POST',
      subpath: '/preview/action',
      body: { action: 'takeover', sessionId: 'uu:24780134', active: false },
    },
    {},
  );
  assert.equal(releaseRoute.status, 200);
  assert.equal(releaseRoute.data.takeoverActive, false);
});

test(
  'read-only live Windows discovery enumerates installation, uuyc-cli version, and monitors without touching focus or input',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const dir = await makeTempDir(t, 'live-ro-');
    const liveDriver = createWin32SystemDriver({ workerIdleMs: 5000 });
    const liveCli = createUuycCliClient();
    const service = createUuRemoteService({
      systemDriver: liveDriver,
      cliClient: liveCli,
      stateDir: dir,
    });
    t.after(async () => {
      await service.dispose();
    });

    // Strictly read-only: includeCliStatus=false & includeDevices=false avoids mutating or IPC-waking idle services
    const status = await service.getStatus({ includeCliStatus: false }, {});
    assert.equal(status.ok, true);
    assert.equal(status.hostPlatform, 'win32');
    assert.equal(typeof status.installation.installed, 'boolean');
    assert.equal(typeof status.cli.available, 'boolean');
    if (status.cli.available) {
      assert.match(String(status.cli.version || ''), /^\d+\.\d+/);
    }

    const topo = await liveDriver.inspectTopology({});
    assert.equal(topo.supported, true);
    assert.ok(Array.isArray(topo.monitors) && topo.monitors.length >= 1, 'Expected at least one display monitor');
    assert.ok(Array.isArray(topo.sessions));

    const sessionsRes = await service.manageSessions(
      { action: 'list', includeDevices: false, probeContentRect: false },
      {},
    );
    assert.equal(sessionsRes.ok, true);
    assert.ok(Array.isArray(sessionsRes.sessions));

    // Optional non-destructive background PrintWindow smoke check if an active session happens to be open
    const activeSession = topo.sessions.find((s) => s.state === 'active');
    if (activeSession) {
      const stageCapture = await liveDriver.captureSessionStage({
        hwnd: activeSession.hwnd,
        stageHwnd: activeSession.stageHwnd,
      });
      const processed = processCapturedStagePng(stageCapture.pngBuffer, { maxWidth: 640, maxHeight: 400 });
      assert.ok(processed.imageSize.width > 0 && processed.imageSize.height > 0);
    }
  },
);

test('P0-1: static CLI/install discovery caches 60s single-flight and E5/E12 peekState is non-blocking without calling getStatus', async (t) => {
  let execCalls = 0;
  const fakeExec = async (file, argv) => {
    execCalls += 1;
    await new Promise((r) => setTimeout(r, 15));
    if (file === 'reg.exe') return { stdout: '    instDir    REG_SZ    C:\\UU\r\n', stderr: '' };
    if (argv.includes('--version')) return { stdout: '4.46.1\r\n', stderr: '' };
    return { stdout: 'C:\\UU\\bin\\uuyc-cli.exe\r\n', stderr: '' };
  };

  let fakeNow = 10_000;
  const cli = createUuycCliClient({
    hostPlatform: 'win32',
    fileExists: (p) => p.includes('uuyc-cli.exe'),
    executeFile: fakeExec,
    staticCacheTtlMs: 60_000,
    nowFn: () => fakeNow,
  });

  // Concurrent getVersion calls dedup to a single discovery + version execution
  const [v1, v2] = await Promise.all([cli.getVersion({}), cli.getVersion({})]);
  assert.equal(v1.version, '4.46.1');
  assert.equal(v2.version, '4.46.1');
  const callsAfterWarm = execCalls;
  await cli.getVersion({});
  assert.equal(execCalls, callsAfterWarm, 'Cached CLI version must not re-spawn subprocesses within 60s');

  // Win32 installation discovery caches 60s single-flight
  let regCalls = 0;
  const winDriver = createWin32SystemDriver({
    hostPlatform: 'win32',
    fileExists: () => false,
    executeFile: async () => {
      regCalls += 1;
      await new Promise((r) => setTimeout(r, 10));
      throw new Error('not found');
    },
    installCacheTtlMs: 60_000,
    nowFn: () => fakeNow,
  });
  await Promise.all([winDriver.discoverInstallation({}), winDriver.discoverInstallation({})]);
  const regAfterFirst = regCalls;
  await winDriver.discoverInstallation({});
  assert.equal(regCalls, regAfterFirst, 'discoverInstallation must reuse 60s cache');

  // E5 and E12 describe use peekState without calling getStatus and never block on slow refreshes
  const dir = await makeTempDir(t, 'uu-p0-1-swr-');
  const { driver } = createMockDriverFixture();
  let statusCalls = 0;
  let topoCalls = 0;
  let topoDelayMs = 0;
  const origInspect = driver.inspectTopology.bind(driver);
  driver.inspectTopology = async (...args) => {
    topoCalls += 1;
    if (topoDelayMs > 0) await new Promise((r) => setTimeout(r, topoDelayMs));
    return origInspect(...args);
  };
  const origDiscover = driver.discoverInstallation.bind(driver);
  driver.discoverInstallation = async (...args) => {
    statusCalls += 1;
    return origDiscover(...args);
  };

  const uuService = createUuRemoteService({ systemDriver: driver, stateDir: dir });
  const previewService = createUuPreviewService({ uuService, nowFn: () => fakeNow });
  t.after(() => previewService.dispose());
  const slots = createUuSlotHandlers(previewService);

  const e5 = await slots['E5:prompt-context']({}, {});
  assert.equal(e5.sections.length, 1);
  assert.equal(statusCalls, 0, 'E5:prompt-context must not invoke getStatus/discoverInstallation');
  assert.equal(topoCalls, 1);

  const e12 = await slots['E12:server-gui-slots']({ kind: 'describe' }, {});
  assert.ok(e12.guiSlots.some((s) => s.id === 'uu-active-capsule'));
  assert.equal(statusCalls, 0, 'E12 describe must not invoke getStatus/discoverInstallation');
  assert.equal(topoCalls, 1, 'E12 describe should hit 15s SWR cache from E5');

  // Expire cache and simulate a slow 2s topology probe; stale peekState returns immediately (<100ms)
  fakeNow += 20_000;
  topoDelayMs = 1_500;
  const t0 = performance.now();
  const stale = await previewService.peekState({ maxAgeMs: 15_000, waitBudgetMs: 200 }, {});
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 100, `stale peekState must return immediately via SWR, took ${elapsed.toFixed(1)}ms`);
  assert.equal(stale.sessions.length, 2);
});

test('P0-3: wedged Win32 PowerShell worker is force-killed on timeout/abort and next RPC spawns a clean worker', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const spawnedWorkers = [];
  const taskkillCalls = [];

  const driver = createWin32SystemDriver({
    hostPlatform: 'win32',
    workerIdleMs: 0,
    spawnProcess: (file, args) => {
      if (file === 'taskkill') {
        taskkillCalls.push(args);
        const k = new EventEmitter();
        k.unref = () => {};
        return k;
      }
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = new PassThrough();
      const proc = new EventEmitter();
      proc.pid = 40_000 + spawnedWorkers.length + 1;
      proc.stdout = stdout;
      proc.stderr = stderr;
      proc.stdin = stdin;
      proc.killed = false;
      proc.unref = () => {};
      proc.kill = () => {
        proc.killed = true;
        proc.emit('exit', 1, 'SIGKILL');
      };
      const workerIdx = spawnedWorkers.length;
      spawnedWorkers.push(proc);

      // Worker 0 hangs forever on every RPC; Worker 1 answers immediately
      if (workerIdx >= 1) {
        let buf = '';
        stdin.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          for (const line of buf.split('\n')) {
            if (!line.trim()) continue;
            try {
              const req = JSON.parse(line);
              stdout.write(JSON.stringify({ id: req.id, ok: true, result: { cursor: { x: 42, y: 84 }, foregroundHwnd: 1 } }) + '\n');
            } catch {}
          }
          buf = '';
        });
      }
      return proc;
    },
  });

  // Queue two RPCs on wedged Worker 0; the first times out at 60ms and kills/detaches Worker 0,
  // rejecting both pending calls cleanly
  const p1 = driver.callWorker({ op: 'cursor_pos' }, 60);
  const p2 = driver.callWorker({ op: 'cursor_pos' }, 5000);
  await assert.rejects(p1, /timed out/);
  await assert.rejects(p2, /timed out/);
  assert.equal(spawnedWorkers.length, 1);
  assert.equal(spawnedWorkers[0].killed, true);
  assert.ok(taskkillCalls.some((a) => a.includes(String(spawnedWorkers[0].pid)) && a.includes('/T') && a.includes('/F')));

  // Next RPC spawns fresh Worker 1 and succeeds
  const recovered = await driver.getCursorState();
  assert.equal(spawnedWorkers.length, 2);
  assert.deepEqual(recovered.cursor, { x: 42, y: 84 });
  await driver.dispose();
});

test('P1-2: openPanelStream skips per-frame inspectTopology until 3s or capture error, and panel.html wires visibilitychange/pagehide/backoff', async (t) => {
  const dir = await makeTempDir(t, 'uu-p1-2-stream-');
  const { driver } = createMockDriverFixture();
  let topoCalls = 0;
  let captureCalls = 0;
  let failNextCapture = false;
  let fakeNow = 50_000;

  const origInspect = driver.inspectTopology.bind(driver);
  driver.inspectTopology = async (...args) => {
    topoCalls += 1;
    return origInspect(...args);
  };
  const origCapture = driver.captureSessionStage.bind(driver);
  driver.captureSessionStage = async (...args) => {
    captureCalls += 1;
    if (failNextCapture) {
      failNextCapture = false;
      throw new Error('simulated PrintWindow failure');
    }
    const base = await origCapture(...args);
    // Vary fill color per frame so live changing frames pass SHA-256 unchanged-frame dedup
    const varyingPng = buildSyntheticStagePng({
      width: 640,
      height: 400,
      topBar: 20,
      bottomBar: 20,
      fill: [40 + (captureCalls * 17) % 180, 90, 148],
    });
    return { ...base, pngBuffer: varyingPng };
  };

  const uuService = createUuRemoteService({ systemDriver: driver, stateDir: dir, nowFn: () => fakeNow });
  const previewService = createUuPreviewService({ uuService, nowFn: () => fakeNow });
  t.after(() => previewService.dispose());

  let closeHook = null;
  const frames = [];
  const warnings = [];
  await previewService.openPanelStream(
    'screen',
    { sessionId: 'uu:24780134', fps: 20, maxWidth: 640 },
    {
      bufferedAmount: () => 0,
      sendBinary(buf) {
        frames.push(buf);
        return true;
      },
      sendText(txt) {
        warnings.push(txt);
      },
      onClose(fn) {
        closeHook = fn;
      },
      onText() {},
    },
    {},
  );

  // Wait for at least 3 frames to pump within fakeNow (elapsed < 3s)
  const deadline = Date.now() + 1500;
  while (frames.length < 3 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(frames.length >= 3, `expected >=3 frames, got ${frames.length}`);
  assert.equal(topoCalls, 1, 'pumpFrame must NOT re-call inspectTopology on every frame within 3s');

  // Trigger a capture error -> forces topology re-resolution on subsequent frame
  failNextCapture = true;
  const warnDeadline = Date.now() + 1500;
  while (topoCalls < 2 && Date.now() < warnDeadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  closeHook?.();
  assert.ok(topoCalls >= 2, 'capture error must trigger topology re-resolution');
  assert.ok(warnings.some((w) => w.includes('streamWarning')));

  const panelHtml = await readFile(path.join(PLUGIN_ROOT, 'panel.html'), 'utf8');
  assert.match(panelHtml, /visibilitychange/);
  assert.match(panelHtml, /pagehide/);
  assert.match(panelHtml, /POLL_BACKOFF_MS\s*=\s*\[220,\s*500,\s*1000,\s*3000\]/);
});

function buildSyntheticPpmP6({ width, height, comment = null, quadrants = true }) {
  const header = comment
    ? `P6\n# ${comment}\n${width} ${height}\n255\n`
    : `P6\n${width} ${height}\n255\n`;
  const headerBuf = Buffer.from(header, 'ascii');
  const rgb = Buffer.allocUnsafe(width * height * 3);
  const midX = Math.floor(width / 2);
  const midY = Math.floor(height / 2);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 3;
      if (quadrants) {
        if (x < midX && y < midY) {
          rgb[idx] = 220; rgb[idx + 1] = 40; rgb[idx + 2] = 50; // TL red
        } else if (x >= midX && y < midY) {
          rgb[idx] = 32; rgb[idx + 1] = 185; rgb[idx + 2] = 75; // TR green (starts with 0x20 space!)
        } else if (x < midX && y >= midY) {
          rgb[idx] = 45; rgb[idx + 1] = 95; rgb[idx + 2] = 230; // BL blue
        } else {
          rgb[idx] = 245; rgb[idx + 1] = 195; rgb[idx + 2] = 35; // BR amber
        }
      } else {
        rgb[idx] = 10; rgb[idx + 1] = 32; rgb[idx + 2] = 128; // Leading 0x0a/0x20 bytes test delimiter
      }
    }
  }
  return Buffer.concat([headerBuf, rgb]);
}

test('PVE QMP: target validation rejects command injection and parses valid pve:<host>:<vmid>', () => {
  const parsed = parsePveTargetId('PVE:pve-lab-node:103', { strict: true });
  assert.deepEqual(parsed, {
    id: 'pve:pve-lab-node:103',
    sshHost: 'pve-lab-node',
    vmid: 103,
  });
  assert.equal(buildPveTargetId('Node_01.lan', 42), 'pve:Node_01.lan:42');

  const sshArgs = buildSshBridgeArgs('pve-lab-node');
  const sepIdx = sshArgs.indexOf('--');
  assert.ok(sepIdx > 0);
  assert.equal(sshArgs[sepIdx + 1], 'pve-lab-node');
  assert.ok(sshArgs.includes('BatchMode=yes'));

  const maliciousInputs = [
    'pve:-oProxyCommand=calc:103',
    'pve:host;rm -rf /:103',
    'pve:host$(whoami):103',
    'pve:host`id`:103',
    'pve:host name:103',
    'pve:host/path:103',
    'pve:host:0',
    'pve:host:-1',
    'pve:host:103;id',
    'pve:host:abc',
    'pve:host:103:extra',
    'pve::103',
  ];
  for (const bad of maliciousInputs) {
    assert.equal(parsePveTargetId(bad, { strict: false }), null, `Expected null for ${bad}`);
    assert.throws(() => parsePveTargetId(bad, { strict: true }), /Invalid PVE/i, `Expected throw for ${bad}`);
  }
  assert.throws(() => buildSshBridgeArgs('-oProxyCommand=evil'), /Invalid PVE SSH host/i);
});

test('PVE QMP: pure-JS P6 PPM parser handles comments, leading whitespace pixel bytes, and PNG round-trip', () => {
  // Test leading pixel byte = 0x0a (LF) & 0x20 (space) so parser only eats 1 delimiter byte after maxval
  const trickyPpm = buildSyntheticPpmP6({ width: 4, height: 2, comment: 'QEMU screendump test', quadrants: false });
  const parsed = parsePpmP6(trickyPpm);
  assert.equal(parsed.width, 4);
  assert.equal(parsed.height, 2);
  assert.equal(parsed.data.length, 4 * 2 * 4);
  assert.deepEqual([...parsed.data.subarray(0, 4)], [10, 32, 128, 255]);

  const quadPpm = buildSyntheticPpmP6({ width: 320, height: 240, quadrants: true });
  const { width, height, pngBuffer } = ppmToPngBuffer(quadPpm);
  assert.equal(width, 320);
  assert.equal(height, 240);
  const decoded = decodePng(pngBuffer);
  assert.equal(decoded.width, 320);
  assert.equal(decoded.height, 240);
  // Top-left pixel is red (220, 40, 50)
  assert.deepEqual([...decoded.data.subarray(0, 4)], [220, 40, 50, 255]);
  // Bottom-right pixel is amber (245, 195, 35)
  const brIdx = ((239 * 320) + 319) * 4;
  assert.deepEqual([...decoded.data.subarray(brIdx, brIdx + 4)], [245, 195, 35, 255]);

  // Truncated and non-P6 buffers fail loudly
  assert.throws(() => parsePpmP6(Buffer.from('P3\n2 2\n255\n0 0 0\n')), /expected P6/i);
  assert.throws(() => parsePpmP6(Buffer.from('P6\n10 10\n255\n123')), /Truncated PPM/i);
});

test('PVE QMP: coordinate scaling (0..32767) and mouse/keyboard QMP command compilation', () => {
  const origin = mapPointToQmpAbs({ x: 0, y: 0, coordinateMode: 'normalized_1000', screenSize: { width: 1024, height: 768 } });
  assert.equal(origin.absX, 0);
  assert.equal(origin.absY, 0);

  const mid = mapPointToQmpAbs({ x: 500, y: 500, coordinateMode: 'normalized_1000', screenSize: { width: 1024, height: 768 } });
  assert.equal(mid.absX, 16384);
  assert.equal(mid.absY, 16384);

  const corner = mapPointToQmpAbs({ x: 1000, y: 1000, coordinateMode: 'normalized_1000', screenSize: { width: 1024, height: 768 } });
  assert.equal(corner.absX, 32767);
  assert.equal(corner.absY, 32767);

  const pix = mapPointToQmpAbs({ x: 511.5, y: 383.5, coordinateMode: 'target_pixels', screenSize: { width: 1024, height: 768 } });
  assert.equal(pix.absX, 16384);
  assert.equal(pix.absY, 16384);

  // Double-click and right-click
  const dbl = buildQmpStepsForAction({ kind: 'double_click', x: 500, y: 500 }, { coordinateMode: 'normalized_1000' });
  const btnEvents = dbl.steps.filter((s) => s.op === 'qmp' && s.arguments?.events?.[0]?.type === 'btn');
  assert.equal(btnEvents.length, 4);
  assert.equal(btnEvents[0].arguments.events[0].data.button, 'left');
  assert.equal(btnEvents[0].arguments.events[0].data.down, true);
  assert.equal(btnEvents[1].arguments.events[0].data.down, false);

  const rclick = buildQmpStepsForAction({ kind: 'right_click', x: 250, y: 750, modifiers: ['Ctrl'] });
  const keyEvents = rclick.steps.filter((s) => s.op === 'qmp' && s.arguments?.events?.[0]?.type === 'key');
  assert.equal(keyEvents.length, 2);
  assert.equal(keyEvents[0].arguments.events[0].data.key.data, 'ctrl');
  assert.equal(keyEvents[0].arguments.events[0].data.down, true);
  assert.equal(keyEvents[1].arguments.events[0].data.down, false);
  const rBtn = rclick.steps.filter((s) => s.op === 'qmp' && s.arguments?.events?.[0]?.type === 'btn');
  assert.equal(rBtn[0].arguments.events[0].data.button, 'right');

  // Scroll down (deltaY > 0 -> wheel-down) and scroll up (deltaY < 0 -> wheel-up)
  const scrollDown = buildQmpStepsForAction({ kind: 'scroll', x: 500, y: 500, deltaY: 3 });
  const wheelDownBtns = scrollDown.steps.filter((s) => s.op === 'qmp' && s.arguments?.events?.[0]?.data?.button === 'wheel-down');
  assert.equal(wheelDownBtns.length, 6); // 3 ticks * (down + up)
  const scrollUp = buildQmpStepsForAction({ kind: 'scroll', deltaY: -240 });
  const wheelUpBtns = scrollUp.steps.filter((s) => s.op === 'qmp' && s.arguments?.events?.[0]?.data?.button === 'wheel-up');
  assert.equal(wheelUpBtns.length, 4); // 2 ticks * (down + up)

  // Drag generates abs move -> btn down -> interpolated abs moves -> btn up
  const drag = buildQmpStepsForAction({ kind: 'drag', startX: 100, startY: 200, endX: 800, endY: 600, durationMs: 200 });
  const dragAbs = drag.steps.filter((s) => s.op === 'qmp' && s.arguments?.events?.[0]?.type === 'abs');
  assert.ok(dragAbs.length >= 6);
  assert.equal(dragAbs[0].arguments.events[0].data.value, Math.round(0.1 * 32767));
  assert.equal(dragAbs[dragAbs.length - 1].arguments.events[0].data.value, Math.round(0.8 * 32767));

  // Keyboard chords including Ctrl+Alt+Delete and function keys
  assert.deepEqual(normalizeQmpKeyChord('Ctrl+Alt+Delete'), ['ctrl', 'alt', 'delete']);
  assert.deepEqual(normalizeQmpKeyChord(['Win', 'R']), ['meta_l', 'r']);
  assert.deepEqual(normalizeQmpKeyChord('F12'), ['f12']);
  assert.deepEqual(asciiCharToQmpKeys(':'), ['shift', 'semicolon']);
  assert.deepEqual(asciiCharToQmpKeys('@'), ['shift', '2']);
  assert.deepEqual(asciiCharToQmpKeys('_'), ['shift', 'minus']);
  assert.deepEqual(asciiCharToQmpKeys('/'), ['slash']);
  assert.deepEqual(asciiCharToQmpKeys('A'), ['shift', 'a']);

  const typed = buildQmpStepsForAction({ kind: 'type', text: 'Ab:/_.-=@', submit: true });
  const sendKeys = typed.steps.filter((s) => s.op === 'qmp' && s.execute === 'send-key');
  assert.equal(sendKeys.length, 10); // 9 chars + trailing ret
  assert.deepEqual(sendKeys[0].arguments.keys.map((k) => k.data), ['shift', 'a']);
  assert.deepEqual(sendKeys[2].arguments.keys.map((k) => k.data), ['shift', 'semicolon']);
  assert.deepEqual(sendKeys[8].arguments.keys.map((k) => k.data), ['shift', '2']);
  assert.deepEqual(sendKeys[9].arguments.keys.map((k) => k.data), ['ret']);
  assert.throws(() => buildQmpStepsForAction({ kind: 'type', text: '中文' }), /ASCII/i);
});

test('PVE QMP: persistent SSH worker reuses process, decodes gzipped PPM, and kills wedged workers on timeout', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { gzipSync } = await import('node:zlib');
  const quadPpm = buildSyntheticPpmP6({ width: 160, height: 120, quadrants: true });
  const quadGzB64 = gzipSync(quadPpm).toString('base64');

  const spawned = [];
  let wedgeNext = false;

  const pveDriver = createPveQmpDriver({
    hostPlatform: 'linux',
    workerIdleMs: 0,
    spawnProcess: (file, args) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = new PassThrough();
      const proc = new EventEmitter();
      proc.pid = 70_000 + spawned.length + 1;
      proc.stdout = stdout;
      proc.stderr = stderr;
      proc.stdin = stdin;
      proc.killed = false;
      proc.exitCode = null;
      proc.unref = () => {};
      proc.kill = () => {
        proc.killed = true;
        proc.exitCode = 1;
        proc.emit('exit', 1, 'SIGKILL');
      };
      spawned.push({ file, args, proc });

      let buf = '';
      let sawBootstrap = false;
      stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          if (!sawBootstrap && !line.trim().startsWith('{')) {
            sawBootstrap = true;
            continue;
          }
          if (wedgeNext) continue;
          const req = JSON.parse(line);
          if (req.op === 'status') {
            stdout.write(JSON.stringify({
              id: req.id,
              ok: true,
              result: { vmid: req.vmid, vmStatus: 'running', running: true, vmName: 'legacy-cad-xp', width: 160, height: 120 },
            }) + '\n');
          } else if (req.op === 'screendump') {
            stdout.write(JSON.stringify({
              id: req.id,
              ok: true,
              result: { encoding: 'ppm-gzip-base64', data: quadGzB64, rawBytes: quadPpm.length },
            }) + '\n');
          } else if (req.op === 'qmp_batch') {
            stdout.write(JSON.stringify({ id: req.id, ok: true, result: { executed: req.steps.length } }) + '\n');
          }
        }
      });
      return proc;
    },
  });

  const st = await pveDriver.probeStatus('pve:pve-lab-node:103', { probeResolution: true });
  assert.equal(st.running, true);
  assert.equal(st.vmName, 'legacy-cad-xp');
  assert.equal(spawned.length, 1);

  // Second call reuses the same SSH child process
  const cap = await pveDriver.captureScreen('pve:pve-lab-node:103');
  assert.equal(spawned.length, 1);
  assert.equal(cap.width, 160);
  assert.equal(cap.height, 120);
  assert.deepEqual([...cap.image.data.subarray(0, 4)], [220, 40, 50, 255]);

  // Simulate wedged SSH worker -> timeout tears it down and next RPC spawns a clean worker
  wedgeNext = true;
  await assert.rejects(
    pveDriver.probeStatus('pve:pve-lab-node:103', { timeoutMs: 500, forceRefresh: true }),
    /timed out/i,
  );
  assert.equal(spawned[0].proc.killed, true);

  wedgeNext = false;
  const recovered = await pveDriver.probeStatus('pve:pve-lab-node:103');
  assert.equal(spawned.length, 2);
  assert.equal(recovered.running, true);
  await pveDriver.dispose();
});

test('PVE QMP: end-to-end uu_launch, uu_sessions, uu_control, Human Takeover, Live Panel stream, and CUA Provider Bus', async (t) => {
  const dir = await makeTempDir(t, 'pve-e2e-');
  const stateDir = path.join(dir, 'state');
  const busDir = path.join(dir, 'bus');
  const { driver: winDriver, state: winState } = createMockDriverFixture();

  const quadPpm = buildSyntheticPpmP6({ width: 800, height: 600, quadrants: true });
  const quadImg = parsePpmP6(quadPpm);
  const sentQmpBatches = [];
  const disconnectedHosts = [];

  const mockPveDriver = {
    async probeStatus(target) {
      return {
        vmid: target.vmid,
        vmStatus: 'running',
        running: true,
        vmName: 'legacy-cad-xp',
        width: 800,
        height: 600,
      };
    },
    async captureScreen() {
      return {
        width: quadImg.width,
        height: quadImg.height,
        image: quadImg,
        stageBounds: { x: 0, y: 0, width: quadImg.width, height: quadImg.height },
      };
    },
    async sendQmpSteps(target, steps) {
      sentQmpBatches.push({ target: target.id || `pve:${target.sshHost}:${target.vmid}`, steps });
      return { executed: steps.length };
    },
    async disconnectHost(host) {
      disconnectedHosts.push(host);
    },
    async dispose() {},
  };

  const service = createUuRemoteService({
    systemDriver: winDriver,
    pveDriver: mockPveDriver,
    stateDir,
  });

  // 1. Register & connect PVE target via uu_launch(action="connect")
  const connected = await service.launchAction({
    action: 'connect',
    deviceId: 'pve:pve-lab-node:103',
  });
  assert.equal(connected.ok, true);
  assert.equal(connected.provider, 'pve-qmp');
  assert.equal(connected.sessionId, 'pve:pve-lab-node:103');
  assert.equal(connected.selectedSessionId, 'pve:pve-lab-node:103');
  assert.equal(connected.session.vmStatus, 'running');
  assert.equal(connected.session.label, 'legacy-cad-xp');

  // Verify persistence in pve-targets.json across fresh service instance
  const persisted = JSON.parse(await readFile(path.join(stateDir, 'pve-targets.json'), 'utf8'));
  assert.equal(persisted.targets.length, 1);
  assert.equal(persisted.targets[0].id, 'pve:pve-lab-node:103');

  const restartedService = createUuRemoteService({
    systemDriver: winDriver,
    pveDriver: mockPveDriver,
    stateDir,
  });

  // 2. uu_sessions(action="list") merges Win32 + PVE targets seamlessly
  const listed = await restartedService.manageSessions({ action: 'list', includeDevices: false });
  assert.equal(listed.selectedSessionId, 'pve:pve-lab-node:103');
  const pveSess = listed.sessions.find((s) => s.id === 'pve:pve-lab-node:103');
  assert.ok(pveSess);
  assert.equal(pveSess.provider, 'pve-qmp');
  assert.equal(pveSess.state, 'active');
  assert.deepEqual(pveSess.canvasBounds, { x: 0, y: 0, width: 800, height: 600 });
  assert.ok(listed.sessions.some((s) => s.id === 'uu:24780134'));

  // 3. uu_control screenshot + zoom crop routes to PVE QMP without touching Win32
  const zoomShot = await restartedService.controlSession({
    action: 'screenshot',
    coordinateMode: 'normalized_1000',
    zoom: { x: 500, y: 500, width: 500, height: 500 },
  });
  assert.equal(zoomShot.ok, true);
  assert.equal(zoomShot.provider, 'pve-qmp');
  assert.equal(zoomShot.sessionId, 'pve:pve-lab-node:103');
  assert.deepEqual(zoomShot.logicalSize, { width: 800, height: 600 });
  assert.deepEqual(zoomShot.cropBounds, { x: 400, y: 300, width: 400, height: 300 });
  const decodedZoom = decodePng(Buffer.from(zoomShot.imageBase64, 'base64'));
  assert.deepEqual([...decodedZoom.data.subarray(0, 4)], [245, 195, 35, 255]); // BR amber

  // 4. uu_control mouse/keyboard actions route to QMP and ignore local Windows cursor movement
  winState.cursor = { x: 9999, y: 9999 };
  const actRes = await restartedService.controlSession({
    actions: [
      { kind: 'move', x: 500, y: 500 },
      { kind: 'double_click', x: 250, y: 250 },
      { kind: 'key', key: 'Ctrl+Alt+Delete' },
      { kind: 'type', text: 'pdm:103', submit: true },
    ],
    observeAfter: false,
  });
  assert.equal(actRes.ok, true);
  assert.equal(actRes.provider, 'pve-qmp');
  assert.equal(actRes.transport, 'pve-qmp');
  assert.equal(actRes.executed, 4);
  assert.equal(sentQmpBatches.length, 1, 'Consecutive PVE QMP actions must coalesce into a single RPC batch');
  assert.equal(winState.sentBatches.length, 0, 'Win32 SendInput must not be called for PVE targets');

  // 5. Explicit Human Takeover lock blocks agent control on PVE target with 409
  await restartedService.manageSessions({
    action: 'takeover',
    sessionId: 'pve:pve-lab-node:103',
    active: true,
    reason: 'User operating KaMu PDM',
  });
  const blocked = await restartedService.controlSession({
    sessionId: 'pve:pve-lab-node:103',
    action: 'click',
    x: 500,
    y: 500,
    observeAfter: false,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.code, 'human_takeover_active');
  assert.equal(blocked.effect, 'refused');
  assert.equal(sentQmpBatches.length, 1);
  const deniedPveRelease = await restartedService.manageSessions({
    action: 'takeover',
    sessionId: 'pve:pve-lab-node:103',
    active: false,
  });
  assert.equal(deniedPveRelease.ok, false);
  assert.equal(deniedPveRelease.code, 'human_takeover_active');
  await restartedService.setTakeover({
    sessionId: 'pve:pve-lab-node:103',
    active: false,
    source: 'panel',
  });

  // 6. Preview Panel binary stream works natively on PVE session
  const previewService = createUuPreviewService({ uuService: restartedService });
  t.after(() => previewService.dispose());
  const packets = [];
  let closeStream = null;
  const hs = await previewService.openPanelStream(
    'screen',
    { sessionId: 'pve:pve-lab-node:103', fps: 15, maxWidth: 640 },
    {
      bufferedAmount: () => 0,
      sendBinary(buf) { packets.push(buf); return true; },
      sendText() {},
      onClose(fn) { closeStream = fn; },
      onText() {},
    },
    {},
  );
  assert.equal(hs.sessionId, 'pve:pve-lab-node:103');
  const dl = Date.now() + 1500;
  while (packets.length === 0 && Date.now() < dl) {
    await new Promise((r) => setTimeout(r, 20));
  }
  closeStream?.();
  assert.ok(packets.length >= 1);
  assert.equal(packets[0][0], 0x55);
  assert.equal(packets[0][1], 0x52);

  // 7. CUA Provider Bus advertises & controls PVE target
  const bridge = createCuaProviderBridge({
    uuService: restartedService,
    heartbeatMs: 5000,
    ttlMs: 35000,
    env: { KIKI_CUA_BUS_DIR: busDir },
  });
  t.after(() => bridge.stop());
  await bridge.start({});
  const lease = JSON.parse(await readFile(path.join(busDir, 'kiki-uu-remote.json'), 'utf8'));
  const headers = { Authorization: `Bearer ${lease.authToken}`, 'Content-Type': 'application/json' };
  const targetsRes = await (await fetch(`${lease.endpoint}/v1/targets`, { headers })).json();
  const cuaPve = targetsRes.targets.find((item) => item.id === 'pve:pve-lab-node:103');
  assert.ok(cuaPve);
  assert.equal(cuaPve.online, true);
  assert.equal(cuaPve.provider, 'pve-qmp');

  const cuaObs = await (
    await fetch(`${lease.endpoint}/v1/observe`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ targetId: 'pve:pve-lab-node:103' }),
    })
  ).json();
  assert.equal(cuaObs.ok, true);
  assert.equal(cuaObs.targetId, 'pve:pve-lab-node:103');

  // 8. Disconnect via pveHost + vmid removes target from pve-targets.json and closes host worker
  const disc = await restartedService.launchAction({
    action: 'disconnect',
    pveHost: 'pve-lab-node',
    vmid: 103,
  });
  assert.equal(disc.ok, true);
  assert.equal(disc.removed, true);
  assert.ok(disconnectedHosts.includes('pve-lab-node'));
  const afterDisc = JSON.parse(await readFile(path.join(stateDir, 'pve-targets.json'), 'utf8'));
  assert.equal(afterDisc.targets.length, 0);
});

// ============================================================================
// v0.3.0 Comprehensive Test Suite (RFB, XT Scancodes, ExtendedClipboard,
// Frame Math B2, Takeover Abort B4, QMP Dedupe/Fallback, Coalescing, Preview)
// ============================================================================

test('v0.3.0 XT scancode map: standard + extended 0xe0->0x80|xx keys, Shift symbols, and unicode_input_unsupported', () => {
  // Extended keys (QEMU keycodemapdb AT Set-1 -> 0x80 | xx)
  const expectedExtended = [
    ['Up', 0xc8, RFB_KEYSYMS.Up],
    ['Down', 0xd0, RFB_KEYSYMS.Down],
    ['Left', 0xcb, RFB_KEYSYMS.Left],
    ['Right', 0xcd, RFB_KEYSYMS.Right],
    ['Home', 0xc7, RFB_KEYSYMS.Home],
    ['End', 0xcf, RFB_KEYSYMS.End],
    ['PageUp', 0xc9, RFB_KEYSYMS.PageUp],
    ['PageDown', 0xd1, RFB_KEYSYMS.PageDown],
    ['Insert', 0xd2, RFB_KEYSYMS.Insert],
    ['Delete', 0xd3, RFB_KEYSYMS.Delete],
    ['RightCtrl', null, null], // check rctrl alias below
    ['rctrl', 0x9d, RFB_KEYSYMS.ControlRight],
    ['ralt', 0xb8, RFB_KEYSYMS.AltRight],
    ['Win', 0xdb, RFB_KEYSYMS.SuperLeft],
    ['rwin', 0xdc, RFB_KEYSYMS.SuperRight],
    ['Menu', 0xdd, RFB_KEYSYMS.Menu],
    ['Compose', 0xdd, RFB_KEYSYMS.Menu],
  ];
  for (const [name, code, sym] of expectedExtended) {
    if (code === null) continue;
    const [entry] = resolveRfbKeyToken(name);
    assert.equal(entry.xtScancode, code, `Expected ${name} xtScancode=0x${code.toString(16)}`);
    assert.equal(entry.keysym, sym, `Expected ${name} keysym=0x${sym.toString(16)}`);
  }

  // Standard F1-F12 & chord normalization
  assert.equal(resolveRfbKeyToken('F1')[0].xtScancode, 0x3b);
  assert.equal(resolveRfbKeyToken('F10')[0].xtScancode, 0x44);
  assert.equal(resolveRfbKeyToken('F11')[0].xtScancode, 0x57);
  assert.equal(resolveRfbKeyToken('F12')[0].xtScancode, 0x58);
  const cad = normalizeRfbKeyChord('Ctrl+Alt+Delete');
  assert.deepEqual(cad.map((k) => k.xtScancode), [0x1d, 0x38, 0xd3]);
  assert.ok(ALL_MODIFIER_RFB_KEYS.length >= 8);

  // All US Shift symbols must map to exact base physical AT Set-1 scancodes with shift=true
  const shiftSymbols = [
    ['!', 0x02], ['@', 0x03], ['#', 0x04], ['$', 0x05], ['%', 0x06],
    ['^', 0x07], ['&', 0x08], ['*', 0x09], ['(', 0x0a], [')', 0x0b],
    ['_', 0x0c], ['+', 0x0d], ['{', 0x1a], ['}', 0x1b], ['|', 0x2b],
    [':', 0x27], ['"', 0x28], ['<', 0x33], ['>', 0x34], ['?', 0x35], ['~', 0x29],
  ];
  for (const [ch, scancode] of shiftSymbols) {
    const k = asciiCharToRfbKey(ch);
    assert.equal(k.shift, true, `Expected shift=true for "${ch}"`);
    assert.equal(k.xtScancode, scancode, `Expected base scancode 0x${scancode.toString(16)} for "${ch}"`);
    assert.equal(k.keysym, ch.charCodeAt(0));
  }

  assert.equal(asciiCharToRfbKey('a').shift, false);
  assert.equal(asciiCharToRfbKey('A').shift, true);
  assert.equal(asciiCharToRfbKey('A').xtScancode, 0x1e);
  assert.equal(asciiCharToRfbKey('\n').xtScancode, 0x1c);
  assert.equal(asciiCharToRfbKey('\t').xtScancode, 0x0f);
  assert.equal(asciiCharToRfbKey(' ').xtScancode, 0x39);

  // Non-ASCII throws structured unicode_input_unsupported (never silent drop or '?')
  assert.throws(
    () => asciiCharToRfbKey('中'),
    (err) => err && err.code === 'unicode_input_unsupported',
  );
});

test('v0.3.0 Frame Audit B2: unified image_pixels /(w-1) precision, zoomRelative, grid overlay, and sampled diff', () => {
  // 1. image_pixels with cropBounds present -> exact 4-corner hit
  const obsWithCrop = {
    imageSize: { width: 201, height: 101 },
    cropBounds: { x: 100, y: 200, width: 401, height: 201 },
  };
  const screen = { width: 1024, height: 768 };
  const stageBounds = { x: 0, y: 0, width: 1024, height: 768 };
  for (const [ix, iy, ex, ey] of [
    [0, 0, 100, 200],
    [200, 0, 500, 200],
    [0, 100, 100, 400],
    [200, 100, 500, 400],
  ]) {
    const pt = mapPointToTarget({
      x: ix,
      y: iy,
      coordinateMode: 'image_pixels',
      stageBounds,
      contentRect: stageBounds,
      lastObservation: obsWithCrop,
    });
    const qmpPt = mapPointToQmpAbs({
      x: ix,
      y: iy,
      coordinateMode: 'image_pixels',
      screenSize: screen,
      lastObservation: obsWithCrop,
    });
    assert.equal(pt.x, ex);
    assert.equal(pt.y, ey);
    assert.equal(qmpPt.x, ex);
    assert.equal(qmpPt.y, ey);
    assert.equal(qmpPt.absX, Math.round((ex / 1023) * 32767));
    assert.equal(qmpPt.absY, Math.round((ey / 767) * 32767));
  }

  // 2. image_pixels without cropBounds -> exact 4-corner hit on full target
  const obsNoCrop = { imageSize: { width: 512, height: 384 }, cropBounds: null };
  const brTarget = mapPointToTarget({
    x: 511,
    y: 383,
    coordinateMode: 'image_pixels',
    stageBounds,
    contentRect: stageBounds,
    lastObservation: obsNoCrop,
  });
  const brQmp = mapPointToQmpAbs({
    x: 511,
    y: 383,
    coordinateMode: 'image_pixels',
    screenSize: screen,
    lastObservation: obsNoCrop,
  });
  assert.deepEqual([brTarget.x, brTarget.y], [1023, 767]);
  assert.deepEqual([brQmp.x, brQmp.y, brQmp.absX, brQmp.absY], [1023, 767, 32767, 32767]);

  // 3. width=1, height=1 degenerate guard (no NaN, no division by zero)
  const degen = mapPointToTarget({
    x: 500,
    y: 500,
    coordinateMode: 'image_pixels',
    stageBounds: { x: 0, y: 0, width: 1, height: 1 },
    contentRect: { x: 0, y: 0, width: 1, height: 1 },
    lastObservation: { imageSize: { width: 1, height: 1 }, cropBounds: null },
  });
  assert.deepEqual([degen.x, degen.y, degen.normX, degen.normY], [0, 0, 0, 0]);

  // 4. zoomRelative=true maps normalized_1000 inside cropBounds and throws when no zoom exists
  const zrCenter = mapPointToTarget({
    x: 500,
    y: 500,
    coordinateMode: 'normalized_1000',
    zoomRelative: true,
    stageBounds,
    contentRect: stageBounds,
    lastObservation: obsWithCrop,
  });
  assert.equal(zrCenter.x, 300);
  assert.equal(zrCenter.y, 300);
  assert.throws(
    () => mapPointToTarget({
      x: 500,
      y: 500,
      coordinateMode: 'normalized_1000',
      zoomRelative: true,
      stageBounds,
      contentRect: stageBounds,
      lastObservation: obsNoCrop,
    }),
    /zoomRelative=true requires a prior zoomed/i,
  );

  // 5. applyGridOverlay is strictly opt-in and non-mutating
  const plainPng = buildSyntheticStagePng({ width: 200, height: 120, fill: [240, 240, 240] });
  const plainRgba = decodePng(plainPng);
  const snapshotBefore = Buffer.from(plainRgba.data);
  const gridded = applyGridOverlay(plainRgba);
  assert.deepEqual(Buffer.from(plainRgba.data), snapshotBefore, 'applyGridOverlay must not mutate source RGBA');
  const diffGrid = computeSampledFrameDiff(plainRgba, gridded);
  assert.equal(diffGrid.changed, true);
  assert.ok(diffGrid.changeRatio > 0 && diffGrid.changeRatio < 0.5);

  // Identical diff returns changed=false; dimension mismatch returns changeRatio=1
  const sameDiff = computeSampledFrameDiff(plainRgba, plainRgba);
  assert.equal(sameDiff.changed, false);
  assert.equal(sameDiff.changeRatio, 0);
  const resizedRgba = { width: 100, height: 60, data: new Uint8Array(100 * 60 * 4) };
  const dimDiff = computeSampledFrameDiff(plainRgba, resizedRgba);
  assert.equal(dimDiff.changed, true);
  assert.equal(dimDiff.changeRatio, 1);

  assert.equal(hashPngOrSample(plainPng).length, 64);
  assert.equal(hashPngOrSample(plainRgba).length, 64);
});

test('v0.3.0 Real RFB 3.8 full-chain protocol test with vendored rfb2.createServer: auth, capture, input, settle, resize invalidation, ExtendedClipboard 2 MiB, and unicode_input_unsupported', async (t) => {
  const { deflateSync } = await import('node:zlib');
  const dir = await makeTempDir(t, 'rfb-real-');
  const stateDir = path.join(dir, 'state');

  const serverEvents = {
    pointers: [],
    keys: [],
    encodings: [],
    rawMessages: [],
    connections: 0,
  };
  let activeConn = null;
  let advertiseExtendedClipboard = false;
  let serverWidth = 160;
  let serverHeight = 120;
  let frameColor = [30, 120, 210]; // RGB

  const makeSolidBgrx = (w, h, [r, g, b]) => {
    const buf = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      buf[i * 4] = b;
      buf[i * 4 + 1] = g;
      buf[i * 4 + 2] = r;
      buf[i * 4 + 3] = 0;
    }
    return buf;
  };

  const openSockets = new Set();
  const rfbServer = createRfbServer(
    {
      width: serverWidth,
      height: serverHeight,
      name: 'Kiki Test RFB Desktop',
      password: 'Pass1234',
      pixelFormat: RFB_PIXEL_FORMATS.bgrx,
    },
    (conn) => {
      serverEvents.connections += 1;
      activeConn = conn;
      conn.on('setEncodings', (encs) => {
        serverEvents.encodings = encs;
      });
      conn.on('updateRequest', (req) => {
        if (!req.incremental) {
          conn.sendUpdate([
            {
              type: 'pixels',
              x: 0,
              y: 0,
              width: serverWidth,
              height: serverHeight,
              data: makeSolidBgrx(serverWidth, serverHeight, frameColor),
            },
          ]);
        }
      });
      conn.on('pointer', (p) => {
        serverEvents.pointers.push(p);
        // Simulate UI repaint on button up
        if (p.buttons === 0 && serverEvents.pointers.length > 1) {
          frameColor = [220, 80, 40];
          setTimeout(() => {
            conn.sendUpdate([
              {
                type: 'pixels',
                x: 10,
                y: 10,
                width: 20,
                height: 20,
                data: makeSolidBgrx(20, 20, frameColor),
              },
            ]);
          }, 25);
        }
      });
      conn.on('key', (k) => {
        serverEvents.keys.push(k);
      });
      conn.on('error', () => {});
    },
  );
  rfbServer.on('connection', (sock) => {
    openSockets.add(sock);
    sock.once('close', () => openSockets.delete(sock));
  });

  await new Promise((resolve) => rfbServer.listen(0, '127.0.0.1', resolve));
  const port = rfbServer.address().port;
  t.after(() => new Promise((resolve) => {
    for (const s of openSockets) s.destroy();
    rfbServer.close(() => resolve());
  }));

  // Verify LOSSLESS_RFB_ENCODINGS never offers jpegQuality pseudo-encoding and maxClipboardBytes is 2 MiB
  assert.equal(MAX_RFB_CLIPBOARD_BYTES, 2 * 1024 * 1024);
  assert.ok(!LOSSLESS_RFB_ENCODINGS.some((e) => e >= -32 && e <= -23), 'Lossless encodings must NOT include jpegQuality');

  const { driver: winDriver } = createMockDriverFixture();
  const rfbDriver = createRfbDriver({ heartbeatIntervalMs: 0 });
  const service = createUuRemoteService({
    systemDriver: winDriver,
    rfbDriver,
    stateDir,
  });
  t.after(() => service.dispose());

  // 1. Connect via uu_launch with in-memory vncPassword
  const connRes = await service.launchAction({
    action: 'connect',
    vncHost: '127.0.0.1',
    vncPort: port,
    vncPassword: 'Pass1234',
    label: 'Lab VNC Box',
  });
  assert.equal(connRes.ok, true);
  assert.equal(connRes.provider, 'rfb');
  assert.equal(connRes.transport, 'rfb');
  assert.equal(connRes.sessionId, `vnc:127.0.0.1:${port}`);

  // Verify password is NEVER persisted to disk or present in outputs
  const vncFileRaw = await readFile(path.join(stateDir, 'vnc-targets.json'), 'utf8');
  const runtimeFileRaw = await readFile(path.join(stateDir, 'runtime-state.json'), 'utf8');
  assert.equal(vncFileRaw.includes('Pass1234'), false, 'vnc-targets.json must NEVER contain password');
  assert.equal(runtimeFileRaw.includes('Pass1234'), false, 'runtime-state.json must NEVER contain password');
  const statusOut = JSON.stringify(await service.getStatus({ includeCliStatus: false }));
  const sessOut = JSON.stringify(await service.manageSessions({ action: 'list', includeDevices: false }));
  assert.equal(statusOut.includes('Pass1234'), false);
  assert.equal(sessOut.includes('Pass1234'), false);

  // 2. Capture screenshot over RFB & verify exact pixel color + screenshotId + opt-in grid overlay
  const shot1 = await service.controlSession({
    sessionId: connRes.sessionId,
    action: 'screenshot',
  });
  assert.equal(shot1.ok, true);
  assert.equal(shot1.transport, 'rfb');
  assert.ok(shot1.screenshotId);
  assert.ok(shot1.frameHash);
  assert.equal(shot1.overlay, 'none');
  const decoded1 = decodePng(Buffer.from(shot1.imageBase64, 'base64'));
  assert.equal(decoded1.width, 160);
  assert.equal(decoded1.height, 120);
  assert.deepEqual([...decoded1.data.subarray(0, 4)], [30, 120, 210, 255]);

  // dedupeUnchanged=true suppresses identical frames (relative to shot1) up to maxStreak=2, then forces fresh image on 3rd
  const d1 = await service.controlSession({ sessionId: connRes.sessionId, action: 'screenshot', dedupeUnchanged: true });
  assert.equal(d1.deduped, true);
  assert.equal(d1.unchangedStreak, 1);
  assert.equal(d1.imageBase64, undefined);
  const d2 = await service.controlSession({ sessionId: connRes.sessionId, action: 'screenshot', dedupeUnchanged: true });
  assert.equal(d2.deduped, true);
  assert.equal(d2.unchangedStreak, 2);
  assert.equal(d2.imageBase64, undefined);
  const d3 = await service.controlSession({ sessionId: connRes.sessionId, action: 'screenshot', dedupeUnchanged: true });
  assert.equal(d3.deduped, undefined, '3rd consecutive unchanged must force fresh image');
  assert.ok(d3.imageBase64);

  // 3. Click + dirty-rect settle wait + honest ActionResult
  const clickRes = await service.controlSession({
    sessionId: connRes.sessionId,
    action: 'click',
    x: 500,
    y: 500,
    screenshotId: shot1.screenshotId,
    settleMs: 500,
  });
  assert.equal(clickRes.ok, true);
  assert.equal(clickRes.transport, 'rfb');
  assert.equal(clickRes.settleMode, 'rfb_dirty_rect');
  assert.equal(clickRes.effect, 'unverifiable');
  assert.equal(clickRes.diff.changed, true);
  assert.ok(serverEvents.pointers.length >= 2);

  // 4. Without ExtendedClipboard, Chinese text returns structured unicode_input_unsupported (never '?' or silent drop)
  const cnFail = await service.controlSession({
    sessionId: connRes.sessionId,
    action: 'type',
    text: '你好世界',
    observeAfter: false,
  });
  assert.equal(cnFail.ok, false);
  assert.equal(cnFail.code, 'unicode_input_unsupported');
  assert.deepEqual(cnFail.capabilities, { unicodeClipboard: false, guestAgent: false, clipboard: false });

  // 5. Desktop resize invalidates prior screenshotId -> fail-closed capture_geometry_mismatch
  const preResizeShot = await service.controlSession({
    sessionId: connRes.sessionId,
    action: 'screenshot',
  });
  serverWidth = 200;
  serverHeight = 150;
  activeConn.sendUpdate([{ type: 'desktopSize', width: 200, height: 150 }]);
  await new Promise((r) => setTimeout(r, 40));

  const staleAttempt = await service.controlSession({
    sessionId: connRes.sessionId,
    action: 'click',
    x: 500,
    y: 500,
    screenshotId: preResizeShot.screenshotId,
    observeAfter: false,
  });
  assert.equal(staleAttempt.ok, false);
  assert.equal(staleAttempt.status, 409);
  assert.equal(staleAttempt.code, 'capture_geometry_mismatch');
  assert.equal(staleAttempt.effect, 'refused');

  // 6. Simulate 15-min idle disconnect -> transparent reconnect on next captureRgba
  const beforeConns = serverEvents.connections;
  activeConn.destroy();
  await new Promise((r) => setTimeout(r, 40));
  const afterReconnectShot = await service.controlSession({
    sessionId: connRes.sessionId,
    action: 'screenshot',
  });
  assert.equal(afterReconnectShot.ok, true);
  assert.equal(serverEvents.connections, beforeConns + 1, 'Idle disconnect must transparently reconnect');

  // 7. Dedicated RFB 3.8 ExtendedClipboard wire test: verifies 2 MiB maxClipboardBytes CAPS,
  //    server->client UTF-8 Chinese PROVIDE, and client->server UTF-8 Chinese PROVIDE
  const netMod = await import('node:net');
  const { inflateSync } = await import('node:zlib');
  let clientAdvertisedMaxClip = null;
  let clientProvidedUtf8 = null;
  const extSockets = new Set();
  const extServer = netMod.createServer((sock) => {
    extSockets.add(sock);
    sock.once('close', () => extSockets.delete(sock));
    sock.setNoDelay(true);
    let rx = Buffer.alloc(0);
    let stage = 'version';

    sock.write(Buffer.from('RFB 003.008\n', 'latin1'));
    sock.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length > 0) {
        if (stage === 'version') {
          if (rx.length < 12) return;
          rx = rx.subarray(12);
          sock.write(Buffer.from([1, 1])); // 1 security type: None (1)
          stage = 'sec';
        } else if (stage === 'sec') {
          if (rx.length < 1) return;
          rx = rx.subarray(1);
          sock.write(Buffer.alloc(4)); // SecurityResult OK
          stage = 'init';
        } else if (stage === 'init') {
          if (rx.length < 1) return;
          rx = rx.subarray(1);
          // ServerInit (width=32, height=24, bgrx, name="ExtClip")
          const init = Buffer.alloc(24 + 7);
          init.writeUInt16BE(32, 0);
          init.writeUInt16BE(24, 2);
          init[4] = 32; init[5] = 24; init[6] = 0; init[7] = 1;
          init.writeUInt16BE(255, 8); init.writeUInt16BE(255, 10); init.writeUInt16BE(255, 12);
          init[14] = 16; init[15] = 8; init[16] = 0;
          init.writeUInt32BE(7, 20);
          init.write('ExtClip', 24, 'utf8');
          sock.write(init);
          // Send ServerCutText ExtendedClipboard CAPS (2 MiB limit)
          const capsBody = Buffer.alloc(8);
          capsBody.writeUInt32BE(((1 << 24) | (1 << 25) | (1 << 27) | (1 << 28) | 1) >>> 0, 0);
          capsBody.writeUInt32BE(2 * 1024 * 1024, 4);
          const capsMsg = Buffer.alloc(8 + capsBody.length);
          capsMsg[0] = 3;
          capsMsg.writeInt32BE(-capsBody.length, 4);
          capsBody.copy(capsMsg, 8);
          sock.write(capsMsg);
          // Send initial pixel rect (32x24)
          const fbHdr = Buffer.alloc(4 + 12);
          fbHdr[0] = 0;
          fbHdr.writeUInt16BE(1, 2);
          fbHdr.writeUInt16BE(32, 8);
          fbHdr.writeUInt16BE(24, 10);
          sock.write(Buffer.concat([fbHdr, Buffer.alloc(32 * 24 * 4)]));
          // Send server->client UTF-8 Chinese clipboard PROVIDE
          const utf8Clip = Buffer.from('测试中文剪贴板\0', 'utf8');
          const sizeHdr = Buffer.alloc(4);
          sizeHdr.writeUInt32BE(utf8Clip.length, 0);
          const comp = deflateSync(Buffer.concat([sizeHdr, utf8Clip]));
          const pFlags = Buffer.alloc(4);
          pFlags.writeUInt32BE(((1 << 28) | 1) >>> 0, 0);
          const extBody = Buffer.concat([pFlags, comp]);
          const cutPkt = Buffer.alloc(8 + extBody.length);
          cutPkt[0] = 3;
          cutPkt.writeInt32BE(-extBody.length, 4);
          extBody.copy(cutPkt, 8);
          sock.write(cutPkt);
          stage = 'loop';
        } else {
          const msgType = rx[0];
          if (msgType === 0) {
            if (rx.length < 20) return;
            rx = rx.subarray(20);
          } else if (msgType === 2) {
            if (rx.length < 4) return;
            const n = rx.readUInt16BE(2);
            if (rx.length < 4 + n * 4) return;
            rx = rx.subarray(4 + n * 4);
          } else if (msgType === 3) {
            if (rx.length < 10) return;
            rx = rx.subarray(10);
          } else if (msgType === 6) {
            if (rx.length < 8) return;
            const len = rx.readInt32BE(4);
            const size = len < 0 ? -len : len;
            if (rx.length < 8 + size) return;
            const body = rx.subarray(8, 8 + size);
            rx = rx.subarray(8 + size);
            if (len < 0 && body.length >= 4) {
              const fl = body.readUInt32BE(0);
              if (fl & (1 << 24) && body.length >= 8) {
                clientAdvertisedMaxClip = body.readUInt32BE(4);
              } else if (fl & (1 << 28)) {
                const inf = inflateSync(body.subarray(4));
                const sz = inf.readUInt32BE(0);
                const val = inf.subarray(4, 4 + sz);
                const nul = val.indexOf(0);
                clientProvidedUtf8 = val.toString('utf8', 0, nul < 0 ? val.length : nul);
              }
            }
          } else {
            return;
          }
        }
      }
    });
  });
  await new Promise((resolve) => extServer.listen(0, '127.0.0.1', resolve));
  const extPort = extServer.address().port;
  t.after(() => new Promise((resolve) => {
    for (const s of extSockets) s.destroy();
    extServer.close(() => resolve());
  }));

  const extId = `vnc:127.0.0.1:${extPort}`;
  await rfbDriver.ensureConnected(extId);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(clientAdvertisedMaxClip, 2 * 1024 * 1024, 'B5: client must advertise 2 MiB maxClipboardBytes');

  const clipRead = await service.controlSession({
    sessionId: extId,
    action: 'clipboard_get',
    observeAfter: false,
  });
  assert.equal(clipRead.ok, true);
  assert.equal(clipRead.effect, 'confirmed');
  assert.equal(clipRead.results[0].text, '测试中文剪贴板');

  const clipWrite = await service.controlSession({
    sessionId: extId,
    action: 'clipboard_set',
    text: '写入UTF-8剪贴板',
    observeAfter: false,
  });
  assert.equal(clipWrite.ok, true);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(clientProvidedUtf8, '写入UTF-8剪贴板');

  // Oversized > 2 MiB clipboard rejected cleanly
  await assert.rejects(
    rfbDriver.clipboardSet(extId, 'A'.repeat(2 * 1024 * 1024 + 10)),
    /2 MiB/i,
  );

  // 8. Restart without in-memory password gives actionable reconnect error (OQ2)
  const restartedRfb = createRfbDriver({ heartbeatIntervalMs: 0 });
  const restartedSvc = createUuRemoteService({
    systemDriver: winDriver,
    rfbDriver: restartedRfb,
    stateDir,
  });
  t.after(() => restartedSvc.dispose());
  await assert.rejects(
    restartedSvc.controlSession({ sessionId: connRes.sessionId, action: 'screenshot' }),
    (err) => err.code === 'vnc_auth_required' && /uu_launch.*vncPassword/i.test(err.message) && !err.message.includes('Pass1234'),
  );
});

test('v0.3.0 Frame Audit A3 & OSWorld non-idempotent guard: PVE SSH launcher, RFB magic gate, and zero mid-flight replay', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');

  // 1. Verify A3 launcher command: zero double quotes, uses secrets.token_hex(4) + stderr KIKI_PVE_TICKET + execvp qm vncproxy (zero stdin read)
  const pveArgs = buildPveVncProxyArgs('pve-lab-node', 103);
  assert.ok(pveArgs.includes('-T') && pveArgs.includes('none') && pveArgs.includes('BatchMode=yes'));
  const remoteCmd = pveArgs[pveArgs.length - 1];
  assert.equal(remoteCmd.includes('"'), false, 'Remote SSH cmd must contain zero double quotes for Windows OpenSSH parity');
  const b64Part = remoteCmd.trim().split(/\s+/).pop();
  const decodedPy = Buffer.from(b64Part, 'base64').toString('utf8');
  assert.match(decodedPy, /secrets\.token_hex\(4\)/);
  assert.match(decodedPy, /KIKI_PVE_TICKET:/);
  assert.match(decodedPy, /os\.environ\["LC_PVE_TICKET"\]=t/);
  assert.match(decodedPy, /os\.execvp\("qm",\["qm","vncproxy","103"\]\)/);
  assert.equal(decodedPy.includes('stdin'), false, 'A3: launcher must NEVER read stdin');

  // 2. First-12-bytes RFB magic gate fails fast on garbage stdout and redacts ticket from stderr
  const badDriver = createRfbDriver({
    hostPlatform: 'linux',
    connectTimeoutMs: 1500,
    spawnProcess: () => {
      const proc = new EventEmitter();
      proc.pid = 81001;
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new PassThrough();
      proc.killed = false;
      proc.unref = () => {};
      proc.kill = () => { proc.killed = true; };
      setTimeout(() => {
        proc.stderr.write('KIKI_PVE_TICKET:deadbeef\nPerl warning: polluted\n');
        proc.stdout.write('NOT_RFB_GARBAGE_BYTES');
      }, 10);
      return proc;
    },
  });
  await assert.rejects(
    badDriver.ensureConnected('pve:pve-lab-node:103'),
    (err) => /RFB handshake gate failed/i.test(err.message) && !err.message.includes('deadbeef'),
  );
  await badDriver.dispose();

  // 3. Non-idempotent guard: mid-flight disconnect AFTER sending first pointer event NEVER reconnects or replays!
  let connectCount = 0;
  let pointerSentCount = 0;
  const fakeRfbDriver = createRfbDriver({
    heartbeatIntervalMs: 0,
    initialFrameTimeoutMs: 50,
    connectFn: async () => {
      connectCount += 1;
      const client = new EventEmitter();
      client.width = 640;
      client.height = 480;
      client.connected = true;
      client.pixelFormat = RFB_PIXEL_FORMATS.bgrx;
      client.colorMap = [];
      client.supports = { qemuExtendedKeyEvent: true, unicodeClipboard: false, continuousUpdates: false };
      client.requestUpdate = () => {};
      client.destroy = () => { client.connected = false; };
      client.pointerEvent = () => {
        pointerSentCount += 1;
        // Drop connection right after first pointer write
        client.connected = false;
        client.emit('close', true);
      };
      client.keyEvent = () => {};
      client.qemuKeyEvent = () => {};
      setTimeout(() => client.emit('update', { rects: [] }), 5);
      return client;
    },
  });

  await assert.rejects(
    fakeRfbDriver.executeActions('vnc:10.0.0.2:5900', [
      { kind: 'click', x: 500, y: 500 },
      { kind: 'click', x: 200, y: 200 },
    ]),
    (err) => err.code === 'non_idempotent_transport_failure' && err.replaySuppressed === true,
  );
  assert.equal(connectCount, 1, 'Must NOT reconnect after mid-flight non-idempotent failure');
  assert.equal(pointerSentCount, 1, 'Must NOT replay pointer input');
  await fakeRfbDriver.dispose();
});

test('v0.3.0 Frame Audit B4: Human Takeover AbortController aborts in-flight batch + calls releaseAllInputs + aggregates lastHumanSummary', async (t) => {
  const dir = await makeTempDir(t, 'takeover-abort-');
  const { driver: winDriver, state: winState } = createMockDriverFixture();
  let releaseAllCalled = 0;
  winDriver.releaseAllInputs = async () => {
    releaseAllCalled += 1;
    return { ok: true, released: true };
  };

  const service = createUuRemoteService({ systemDriver: winDriver, stateDir: dir });
  t.after(() => service.dispose());

  // Launch an in-flight batch with a 2000ms wait followed by a click
  const batchPromise = service.controlSession({
    sessionId: 'uu:24780134',
    actions: [
      { kind: 'wait', durationMs: 2000 },
      { kind: 'click', x: 500, y: 500 },
    ],
    observeAfter: false,
  });

  await new Promise((r) => setTimeout(r, 30));
  const t0 = Date.now();
  await service.setTakeover({ sessionId: 'uu:24780134', active: true, reason: 'Human grabbed panel' });
  const batchResult = await batchPromise;
  const elapsed = Date.now() - t0;

  assert.equal(batchResult.ok, false);
  assert.equal(batchResult.status, 409);
  assert.equal(batchResult.code, 'human_takeover_active');
  assert.equal(batchResult.effect, 'refused');
  assert.ok(elapsed < 500, `Expected immediate abort (<500ms), took ${elapsed}ms`);
  assert.equal(winState.sentBatches.length, 0, 'Click after wait must never execute once takeover aborts batch');
  assert.equal(releaseAllCalled, 1, 'releaseAllInputs must be invoked on takeover');

  // Record human panel interactions and verify debounced aggregation on uu_sessions + takeover release
  const previewService = createUuPreviewService({ uuService: service });
  t.after(() => previewService.dispose());
  await previewService.handlePanelRequest('action', { action: 'input', sessionId: 'uu:24780134', subAction: 'click', x: 100, y: 100, fromHumanPanel: true });
  await previewService.handlePanelRequest('action', { action: 'input', sessionId: 'uu:24780134', subAction: 'click', x: 104, y: 102, fromHumanPanel: true });
  await previewService.handlePanelRequest('action', { action: 'input', sessionId: 'uu:24780134', subAction: 'type', text: 'abc', fromHumanPanel: true });
  await previewService.handlePanelRequest('action', { action: 'input', sessionId: 'uu:24780134', subAction: 'type', text: 'def', submit: true, fromHumanPanel: true });
  await previewService.handlePanelRequest('action', { action: 'input', sessionId: 'uu:24780134', subAction: 'scroll', deltaY: 120, fromHumanPanel: true });
  await previewService.handlePanelRequest('action', { action: 'input', sessionId: 'uu:24780134', subAction: 'scroll', deltaY: 120, fromHumanPanel: true });

  const listed = await service.manageSessions({ action: 'list', includeDevices: false });
  const sess = listed.sessions.find((s) => s.id === 'uu:24780134');
  assert.equal(sess.lastHumanSummary.length, 3, 'Clicks, typing, and scrolls should debounce into 3 summary entries');
  assert.match(sess.lastHumanSummary[0].summary, /x2/);
  assert.match(sess.lastHumanSummary[1].summary, /6 chars \+ Enter/);
  assert.match(sess.lastHumanSummary[2].summary, /240/);

  const released = await service.setTakeover({ sessionId: 'uu:24780134', active: false, source: 'panel' });
  assert.equal(released.takeoverActive, false);
  assert.equal(released.lastHumanSummary.length, 3);
});

test('v0.3.0 Win32 & PVE QMP coalescing fixed-literal golden equivalence + smart auto type mode + F4 Ctrl++', async (t) => {
  // F4 regression: QMP chord parser must match RFB parser on trailing '++'
  assert.deepEqual(normalizeQmpKeyChord('Ctrl++'), ['ctrl', 'shift', 'equal']);
  assert.deepEqual(normalizeRfbKeyChord('Ctrl++').map((k) => k.name), ['ctrl', 'shift', 'plus']);

  const dir = await makeTempDir(t, 'coalesce-golden-');
  const { driver: winDriver, state: winState } = createMockDriverFixture();
  const service = createUuRemoteService({ systemDriver: winDriver, stateDir: dir });
  t.after(() => service.dispose());

  // Establish contentRect geometry first: stageBounds={x:3826,y:-633,w:640,h:400}, contentRect={x:0,y:20,w:640,h:360}
  await service.controlSession({ sessionId: 'uu:24780134', action: 'screenshot' });

  const actions = [
    { kind: 'move', x: 200, y: 200 },
    { kind: 'click', x: 300, y: 400, button: 'left', count: 1, modifiers: ['Shift'] },
    { kind: 'key', keys: ['Ctrl', 'a'] },
    { kind: 'type', text: 'short', mode: 'auto' },
    { kind: 'type', text: '这是一段超过八个字符的中文自动剪贴板文本', mode: 'auto', submit: true },
    { kind: 'wait', durationMs: 10 },
    { kind: 'focus' },
    { kind: 'type', text: 'line1\nline2', mode: 'auto' },
  ];

  // Fixed pre-v0.3.0 literal golden step sequence (non-circular per Frame Audit D2.4)
  const expectedBatch0Steps = [
    // move(200, 200): target=(128, 72) -> screen=(3826+128, -633+20+72) = (3954, -541)
    { op: 'mouse_move', x: 3954, y: -541 },
    // click(300, 400, Shift): target=(192, 144) -> screen=(3826+192, -633+20+144) = (4018, -469)
    { op: 'mouse_move', x: 4018, y: -469 },
    { op: 'sleep', ms: 12 },
    { op: 'vk_down', vk: 0x10 },
    { op: 'mouse_down', button: 'left' },
    { op: 'sleep', ms: 24 },
    { op: 'mouse_up', button: 'left' },
    { op: 'vk_up', vk: 0x10 },
    // key(Ctrl+a)
    { op: 'vk_down', vk: 0x11 },
    { op: 'sleep', ms: 14 },
    { op: 'vk_down', vk: 0x41 },
    { op: 'sleep', ms: 14 },
    { op: 'vk_up', vk: 0x41 },
    { op: 'sleep', ms: 10 },
    { op: 'vk_up', vk: 0x11 },
    // type('short', auto) -> unicode_text
    { op: 'unicode_text', text: 'short' },
    // type(long non-ASCII, auto, submit=true) -> clipboard_paste + Enter
    { op: 'clipboard_paste', text: '这是一段超过八个字符的中文自动剪贴板文本' },
    { op: 'sleep', ms: 20 },
    { op: 'vk_down', vk: 0x0d },
    { op: 'sleep', ms: 20 },
    { op: 'vk_up', vk: 0x0d },
  ];
  const expectedBatch1Steps = [
    // type('line1\nline2', auto) -> clipboard_paste
    { op: 'clipboard_paste', text: 'line1\nline2' },
  ];

  const res = await service.controlSession({
    sessionId: 'uu:24780134',
    actions,
    observeAfter: false,
  });
  assert.equal(res.ok, true);
  assert.equal(res.executed, 8);
  assert.equal(winState.sentBatches.length, 2, '5 pre-wait actions coalesce to 1 RPC, post-focus to 1 RPC');
  assert.equal(winState.windowActions.length, 1, 'focus action must flush boundary and invoke performWindowAction');
  assert.deepEqual(winState.sentBatches[0].steps, expectedBatch0Steps, 'Coalesced Win32 steps must match fixed literal pre-v0.3.0 golden steps');
  assert.deepEqual(winState.sentBatches[1].steps, expectedBatch1Steps);

  // Also verify single-action execution produces the exact same literal steps for click+modifier
  const singleSteps = compileWin32StepsForAction(actions[1], {
    coordinateMode: 'normalized_1000',
    stageBounds: winState.sessions[0].canvasBounds,
    contentRect: { x: 0, y: 20, width: 640, height: 360 },
  }).steps;
  assert.deepEqual(singleSteps, expectedBatch0Steps.slice(1, 8));
});

test('v0.3.0 F1 regression: fresh RFB connect waits past pseudo-rect-only and split tiled updates (never returns black first frame) and requestFresh awaits update', async (t) => {
  const openSockets = new Set();
  const makeSolidBgrx = (w, h, [r, g, b]) => {
    const buf = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      buf[i * 4] = b;
      buf[i * 4 + 1] = g;
      buf[i * 4 + 2] = r;
      buf[i * 4 + 3] = 0;
    }
    return buf;
  };

  let reqCount = 0;
  let freshPhase = false;
  const rfbServer = createRfbServer(
    { width: 80, height: 60, name: 'Split-Frame QEMU Sim', pixelFormat: RFB_PIXEL_FORMATS.bgrx },
    (conn) => {
      conn.on('updateRequest', () => {
        reqCount += 1;
        if (freshPhase) {
          // Answer requestFresh with green pixels after 25ms
          setTimeout(() => {
            conn.sendUpdate([
              { type: 'pixels', x: 0, y: 0, width: 80, height: 60, data: makeSolidBgrx(80, 60, [40, 210, 70]) },
            ]);
          }, 25);
          return;
        }
        if (reqCount === 1) {
          // Simulate QEMU sending ONLY a capability pseudo-rect on update #1 (0 pixels!)
          conn.sendUpdate([
            { type: 'encoded', x: 0, y: 0, width: 0, height: 0, encoding: RFB_ENCODINGS.pseudoQemuExtendedKeyEvent, body: Buffer.alloc(0) },
          ]);
        } else if (reqCount === 2) {
          // Top half tile (80x30) in red
          conn.sendUpdate([
            { type: 'pixels', x: 0, y: 0, width: 80, height: 30, data: makeSolidBgrx(80, 30, [220, 50, 40]) },
          ]);
        } else if (reqCount === 3) {
          // Bottom half tile (80x30) in blue
          conn.sendUpdate([
            { type: 'pixels', x: 0, y: 30, width: 80, height: 30, data: makeSolidBgrx(80, 30, [40, 90, 230]) },
          ]);
        }
      });
      conn.on('error', () => {});
    },
  );
  rfbServer.on('connection', (s) => {
    openSockets.add(s);
    s.once('close', () => openSockets.delete(s));
  });
  await new Promise((resolve) => rfbServer.listen(0, '127.0.0.1', resolve));
  const port = rfbServer.address().port;
  t.after(() => new Promise((resolve) => {
    for (const s of openSockets) s.destroy();
    rfbServer.close(() => resolve());
  }));

  const rfbDriver = createRfbDriver({ heartbeatIntervalMs: 0 });
  t.after(() => rfbDriver.dispose());

  // First capture on fresh connection MUST contain BOTH top red tile and bottom blue tile (zero black!)
  const first = await rfbDriver.captureRgba(`vnc:127.0.0.1:${port}`);
  assert.equal(first.width, 80);
  assert.equal(first.height, 60);
  assert.deepEqual([...first.data.subarray(0, 4)], [220, 50, 40, 255], 'Top tile must be populated on first capture');
  const bottomIdx = (45 * 80 + 10) * 4;
  assert.deepEqual([...first.data.subarray(bottomIdx, bottomIdx + 4)], [40, 90, 230, 255], 'Bottom tile must be populated on first capture');
  assert.equal(first.supports.qemuExtendedKeyEvent, true);

  // requestFresh: true must await the server's green update instead of reading stale pixels synchronously
  freshPhase = true;
  const fresh = await rfbDriver.captureRgba(`vnc:127.0.0.1:${port}`, { requestFresh: true });
  assert.deepEqual([...fresh.data.subarray(0, 4)], [40, 210, 70, 255], 'requestFresh must await updated server pixels');
});

test('v0.3.0 PVE RFB->QMP one-time fallback, /dev/shm + lastHash dedup, 5s status cache, and QGA clipboard sidechannel', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { gzipSync } = await import('node:zlib');
  const { createHash } = await import('node:crypto');

  // Verify REMOTE_PYTHON_BRIDGE prefers /dev/shm and checks lastHash
  assert.match(REMOTE_PYTHON_BRIDGE, /\/dev\/shm/);
  assert.match(REMOTE_PYTHON_BRIDGE, /lastHash/);
  assert.match(REMOTE_PYTHON_BRIDGE, /handle_qga_clipboard_set/);

  const quadPpm = buildSyntheticPpmP6({ width: 160, height: 120, quadrants: true });
  const ppmHash = createHash('sha256').update(quadPpm).digest('hex');
  const quadGzB64 = gzipSync(quadPpm).toString('base64');

  let fakeNow = 100_000;
  let statusRpcCount = 0;
  let screendumpRpcCount = 0;
  let qgaSetPayload = null;

  const qmpDriver = createPveQmpDriver({
    hostPlatform: 'linux',
    workerIdleMs: 0,
    statusCacheTtlMs: 5_000,
    nowFn: () => fakeNow,
    spawnProcess: () => {
      const proc = new EventEmitter();
      proc.pid = 72001;
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new PassThrough();
      proc.killed = false;
      proc.exitCode = null;
      proc.unref = () => {};
      proc.kill = () => { proc.killed = true; };

      let buf = '';
      let sawBoot = false;
      proc.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          if (!sawBoot && !line.trim().startsWith('{')) { sawBoot = true; continue; }
          const req = JSON.parse(line);
          if (req.op === 'status') {
            statusRpcCount += 1;
            proc.stdout.write(JSON.stringify({
              id: req.id,
              ok: true,
              result: { vmid: req.vmid, vmStatus: 'running', running: true, vmName: 'legacy-cad-xp', width: 160, height: 120 },
            }) + '\n');
          } else if (req.op === 'screendump') {
            screendumpRpcCount += 1;
            if (req.lastHash && req.lastHash === ppmHash) {
              proc.stdout.write(JSON.stringify({
                id: req.id,
                ok: true,
                result: { unchanged: true, hash: ppmHash, rawBytes: quadPpm.length, compressedBytes: 0 },
              }) + '\n');
            } else {
              proc.stdout.write(JSON.stringify({
                id: req.id,
                ok: true,
                result: { unchanged: false, hash: ppmHash, encoding: 'ppm-gzip-base64', data: quadGzB64, rawBytes: quadPpm.length, compressedBytes: 123 },
              }) + '\n');
            }
          } else if (req.op === 'qga_probe') {
            proc.stdout.write(JSON.stringify({
              id: req.id,
              ok: true,
              result: { available: true, socketExists: true, osType: 'windows' },
            }) + '\n');
          } else if (req.op === 'qga_clipboard_set') {
            qgaSetPayload = Buffer.from(req.textB64, 'base64').toString('utf8');
            proc.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) + '\n');
          } else if (req.op === 'qga_clipboard_get') {
            proc.stdout.write(JSON.stringify({
              id: req.id,
              ok: true,
              result: { textB64: Buffer.from(qgaSetPayload || '', 'utf8').toString('base64') },
            }) + '\n');
          } else if (req.op === 'qmp_batch') {
            proc.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { executed: req.steps.length } }) + '\n');
          }
        }
      });
      return proc;
    },
  });
  t.after(() => qmpDriver.dispose());

  // 5s probeStatus TTL cache
  await qmpDriver.probeStatus('pve:pve-lab-node:103');
  await qmpDriver.probeStatus('pve:pve-lab-node:103');
  assert.equal(statusRpcCount, 1, 'Second probeStatus within 5s must hit cache');
  await qmpDriver.probeStatus('pve:pve-lab-node:103', { forceRefresh: true });
  assert.equal(statusRpcCount, 2, 'forceRefresh=true must bypass 5s cache');

  // lastHash unchanged frame skip reuses cached RGBA with compressedBytes=0
  const f1 = await qmpDriver.captureScreen('pve:pve-lab-node:103');
  assert.equal(f1.unchanged, false);
  const f2 = await qmpDriver.captureScreen('pve:pve-lab-node:103');
  assert.equal(f2.unchanged, true);
  assert.equal(f2.compressedBytes, 0);
  assert.equal(f2.width, 160);
  assert.equal(screendumpRpcCount, 2);

  // One-time RFB -> QMP fallback preserves provider='pve-qmp', switches transport to 'pve-qmp', doesn't retry RFB until explicit connect
  const dir = await makeTempDir(t, 'pve-fallback-');
  const { driver: winDriver } = createMockDriverFixture();
  let rfbAttempts = 0;
  const failingRfb = {
    onResize() {},
    async ensureConnected() {
      rfbAttempts += 1;
      throw Object.assign(new Error('qm vncproxy unavailable'), { failedBeforeSending: true });
    },
    async captureRgba() {
      rfbAttempts += 1;
      throw Object.assign(new Error('qm vncproxy unavailable'), { failedBeforeSending: true });
    },
    async executeActions() {
      rfbAttempts += 1;
      throw Object.assign(new Error('qm vncproxy unavailable'), { failedBeforeSending: true });
    },
    async getSessionCapabilities() { return { connected: false, unicodeClipboard: false }; },
    subscribeUpdates() { return () => {}; },
    async disconnectTarget() {},
    async dispose() {},
  };

  const svc = createUuRemoteService({
    systemDriver: winDriver,
    pveDriver: qmpDriver,
    rfbDriver: failingRfb,
    stateDir: dir,
    nowFn: () => fakeNow,
  });
  t.after(() => svc.dispose());

  const conn = await svc.launchAction({ action: 'connect', pveHost: 'pve-lab-node', vmid: 103 });
  assert.equal(conn.provider, 'pve-qmp', 'OQ5: provider field must stay pve-qmp');
  assert.equal(conn.transport, 'pve-qmp');
  assert.equal(rfbAttempts, 1);

  // Subsequent screenshot & QGA Chinese type do NOT retry failed RFB
  const shot = await svc.controlSession({ sessionId: 'pve:pve-lab-node:103', action: 'screenshot' });
  assert.equal(shot.ok, true);
  assert.equal(shot.provider, 'pve-qmp');
  assert.equal(shot.transport, 'pve-qmp');
  assert.equal(rfbAttempts, 1, 'OQ5: must NOT retry RFB on every call after one-time fallback');

  const qgaType = await svc.controlSession({
    sessionId: 'pve:pve-lab-node:103',
    action: 'type',
    text: '中文QGA通道',
    observeAfter: false,
  });
  assert.equal(qgaType.ok, true);
  assert.equal(qgaSetPayload, '中文QGA通道');
  assert.equal(qgaType.results[0].mode, 'qga_clipboard_paste');

  // Explicit connect resets fallback and attempts RFB again
  await svc.launchAction({ action: 'connect', pveHost: 'pve-lab-node', vmid: 103 });
  assert.equal(rfbAttempts, 2, 'Explicit uu_launch(connect) resets fallback to retry RFB');
});

test('v0.3.0 VNC host whitelist (B1), normalizeSessionId, and preview-service static-frame skip + telemetry + new panel RPCs', async (t) => {
  // B1 VNC host validation
  assert.equal(buildVncTargetId('192.168.1.50', 5901), 'vnc:192.168.1.50:5901');
  assert.equal(buildVncTargetId('::1', 5900), 'vnc:[::1]:5900');
  assert.deepEqual(parseVncTargetId('VNC:[::1]:5902', { strict: true }), {
    id: 'vnc:[::1]:5902',
    host: '::1',
    port: 5902,
  });
  assert.equal(normalizeSessionId('VNC:lab.lan:5900'), 'vnc:lab.lan:5900');
  assert.ok(buildVncSshTunnelArgs('bastion.lan', '::1', 5900).includes('[::1]:5900'));

  for (const bad of [
    'vnc:-oProxyCommand=calc:5900',
    'vnc:host;id:5900',
    'vnc:user@host:5900',
    'vnc:host name:5900',
    'vnc:host:0',
    'vnc:host:70000',
    'vnc:host/path:5900',
  ]) {
    assert.equal(parseVncTargetId(bad, { strict: false }), null, `Expected null for ${bad}`);
    assert.throws(() => parseVncTargetId(bad, { strict: true }), /Invalid VNC/i, `Expected throw for ${bad}`);
  }

  // preview-service static-frame suppression + telemetry + new panel RPCs
  const dir = await makeTempDir(t, 'preview-v03-');
  const { driver: winDriver } = createMockDriverFixture();
  let fakeNow = 200_000;
  let dirtyListener = null;
  let rfbColor = [50, 140, 200];
  let rfbConnected = false;

  const mockRfb = {
    onResize() {},
    setVncPassword() {},
    clearVncPassword() {},
    subscribeUpdates(id, fn) {
      dirtyListener = fn;
      return () => { dirtyListener = null; };
    },
    async ensureConnected() {
      rfbConnected = true;
      return { client: { name: 'Studio VNC', width: 160, height: 120 }, framebuffer: { width: 160, height: 120 } };
    },
    async getSessionCapabilities() {
      return { connected: rfbConnected, unicodeClipboard: true, extendedClipboard: true, qemuExtendedKeyEvent: true, width: 160, height: 120, name: 'Studio VNC' };
    },
    async captureRgba() {
      const data = new Uint8Array(160 * 120 * 4);
      for (let i = 0; i < 160 * 120; i += 1) {
        data[i * 4] = rfbColor[0];
        data[i * 4 + 1] = rfbColor[1];
        data[i * 4 + 2] = rfbColor[2];
        data[i * 4 + 3] = 255;
      }
      return { width: 160, height: 120, data, image: { width: 160, height: 120, data }, frameSeq: 1, stageBounds: { x: 0, y: 0, width: 160, height: 120 } };
    },
    async executeActions(_target, actions) {
      const results = actions.map((a) => {
        if (a.kind === 'clipboard_get') return { kind: 'clipboard_get', text: 'remote-clip' };
        if (a.kind === 'clipboard_set') return { kind: 'clipboard_set', length: String(a.text ?? '').length };
        return { kind: a.kind };
      });
      return { ok: true, executed: results.length, results };
    },
    async disconnectTarget() { rfbConnected = false; },
    async dispose() {},
  };

  const mockPve = {
    async probeStatus(target) {
      return { vmid: target.vmid, vmStatus: 'running', running: true, vmName: 'vm-103', width: 160, height: 120 };
    },
    async disconnectHost() {},
    async dispose() {},
  };

  const uuService = createUuRemoteService({
    systemDriver: winDriver,
    pveDriver: mockPve,
    rfbDriver: mockRfb,
    stateDir: dir,
    nowFn: () => fakeNow,
  });
  const previewService = createUuPreviewService({ uuService, nowFn: () => fakeNow });
  t.after(async () => {
    await previewService.dispose();
    await uuService.dispose();
  });

  // New panel RPCs: connectVnc, clipboardSet, clipboardGet, connectPve, disconnectTarget
  const vncConn = await previewService.performAction({
    action: 'connectVnc',
    vncHost: '127.0.0.1',
    vncPort: 5905,
    vncPassword: 'secret',
    label: 'Studio VNC',
  });
  assert.equal(vncConn.ok, true);
  assert.equal(vncConn.sessionId, 'vnc:127.0.0.1:5905');

  const clipSet = await previewService.performAction({ action: 'clipboardSet', sessionId: vncConn.sessionId, text: 'hello' });
  assert.equal(clipSet.ok, true);
  const clipGet = await previewService.performAction({ action: 'clipboardGet', sessionId: vncConn.sessionId });
  assert.equal(clipGet.ok, true);
  assert.equal(clipGet.results[0].text, 'remote-clip');

  const pveConn = await previewService.performAction({ action: 'connectPve', pveHost: 'pve-lab-node', vmid: 103 });
  assert.equal(pveConn.ok, true);
  assert.equal(pveConn.sessionId, 'pve:pve-lab-node:103');

  // Stream static-frame skip + RFB event-driven dirty push + telemetry text messages
  const binaryPackets = [];
  const textMsgs = [];
  let closeStream = null;
  let topoCountBefore = 0;
  const origTopo = uuService.inspectTopology;
  uuService.inspectTopology = async (...args) => {
    topoCountBefore += 1;
    return origTopo(...args);
  };

  await previewService.openPanelStream(
    'screen',
    { sessionId: vncConn.sessionId, fps: 15 },
    {
      bufferedAmount: () => 0,
      sendBinary(buf) { binaryPackets.push(buf); return true; },
      sendText(txt) { textMsgs.push(JSON.parse(txt)); },
      onClose(fn) { closeStream = fn; },
      onText() {},
    },
    {},
  );

  // Wait for initial frame + telemetry
  const dl1 = Date.now() + 1000;
  while (binaryPackets.length < 1 && Date.now() < dl1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(binaryPackets.length, 1);
  assert.ok(textMsgs.some((m) => m.type === 'telemetry' && m.unchanged === false && m.transport === 'rfb'));

  // Advance clock by 5s with NO dirty rect -> zero extra binary frames, zero extra inspectTopology!
  fakeNow += 5_000;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(binaryPackets.length, 1, 'Static RFB screen must skip resending identical binary PNGs');
  assert.equal(topoCountBefore, 0, 'Explicit remote VNC/PVE stream must skip inspectTopology completely');

  // Trigger RFB dirty rect with new pixel color -> pushes 2nd binary frame immediately!
  rfbColor = [230, 60, 40];
  dirtyListener?.({ targetId: vncConn.sessionId, frameSeq: 2 });
  const dl2 = Date.now() + 1000;
  while (binaryPackets.length < 2 && Date.now() < dl2) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(binaryPackets.length, 2, 'Dirty rect must trigger immediate binary frame push');

  // Trigger RFB dirty rect with SAME pixel color -> hash dedup skips binary, emits unchanged telemetry!
  fakeNow += 2_500;
  dirtyListener?.({ targetId: vncConn.sessionId, frameSeq: 3 });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(binaryPackets.length, 2, 'Identical PNG hash must skip sendBinary');
  assert.ok(textMsgs.some((m) => m.type === 'telemetry' && m.unchanged === true));

  closeStream?.();

  const discPve = await previewService.performAction({ action: 'disconnectTarget', sessionId: 'pve:pve-lab-node:103' });
  assert.equal(discPve.ok, true);
  assert.equal(discPve.removed, true);
  const discVnc = await previewService.performAction({ action: 'disconnectTarget', sessionId: vncConn.sessionId });
  assert.equal(discVnc.ok, true);
  assert.equal(discVnc.removed, true);
});

test('v0.3.0 PVE qemu-vdagent clipboard gating prevents QEMU VNC silent drop and exposes gated capabilities', async (t) => {
  // Verify REMOTE_PYTHON_BRIDGE queries QMP chardevs in handle_status without adding extra round-trips
  assert.match(REMOTE_PYTHON_BRIDGE, /query-chardev/);
  assert.match(REMOTE_PYTHON_BRIDGE, /vdagentConfigured/);
  assert.match(REMOTE_PYTHON_BRIDGE, /vdagentConnected/);
  assert.match(REMOTE_PYTHON_BRIDGE, /frontend-open/);
  assert.match(REMOTE_PYTHON_BRIDGE, /spicevmc/);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'kiki-uu-vdagent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { driver: winDriver } = createMockDriverFixture();
  let fakeNow = 1_760_000_000_000;

  let pveStatusPayload = {
    vmid: 103,
    vmStatus: 'running',
    running: true,
    vmName: 'legacy-cad-xp',
    width: 160,
    height: 120,
    vdagentConfigured: false,
    vdagentConnected: false,
  };
  let qgaAvailable = false;
  let qgaProbeCalls = 0;
  const qgaSetCalls = [];
  const rfbExecuteCalls = [];

  const mockRfb = {
    onResize() {},
    setVncPassword() {},
    clearVncPassword() {},
    subscribeUpdates() { return () => {}; },
    async waitForSettle() { return { settled: true, waitedMs: 0 }; },
    async ensureConnected(target) {
      return { targetId: target.id, framebuffer: { width: 160, height: 120 }, client: { connected: true } };
    },
    async getSessionCapabilities() {
      // Simulate QEMU VNC negotiating pseudoExtendedClipboard even when VM has no vdagent chardev
      return {
        connected: true,
        unicodeClipboard: true,
        extendedClipboard: true,
        qemuExtendedKeyEvent: true,
        continuousUpdates: true,
        width: 160,
        height: 120,
      };
    },
    async captureRgba() {
      const data = Buffer.alloc(160 * 120 * 4, 0x88);
      for (let i = 3; i < data.length; i += 4) data[i] = 255;
      return { width: 160, height: 120, data, image: { width: 160, height: 120, data }, frameSeq: 1, stageBounds: { x: 0, y: 0, width: 160, height: 120 } };
    },
    async executeActions(target, actions) {
      for (const a of actions) {
        rfbExecuteCalls.push({ targetId: target.id, kind: a.kind, text: a.text, keys: a.keys });
      }
      const results = actions.map((a) => {
        if (a.kind === 'clipboard_set') return { kind: 'clipboard_set', length: String(a.text ?? '').length, mode: 'extended_clipboard_utf8' };
        if (a.kind === 'clipboard_get') return { kind: 'clipboard_get', text: 'guest-utf8-你好', mode: 'extended_clipboard_utf8' };
        if (a.kind === 'type') return { kind: 'type', length: String(a.text ?? '').length, mode: /[^\x20-\x7e\r\n\t]/.test(String(a.text ?? '')) ? 'extended_clipboard_paste' : 'keysym_ascii' };
        return { kind: a.kind };
      });
      return { ok: true, executed: results.length, results };
    },
    async disconnectTarget() {},
    async dispose() {},
  };

  const mockPve = {
    async probeStatus(target) {
      return { ...pveStatusPayload, vmid: target.vmid };
    },
    async probeQga() {
      qgaProbeCalls += 1;
      return qgaAvailable ? { available: true, osType: 'windows' } : { available: false };
    },
    async qgaClipboardSet(_target, text) {
      qgaSetCalls.push(text);
      return { ok: true, length: text.length };
    },
    async qgaClipboardGet() {
      return { ok: true, text: 'from-qga-中文' };
    },
    async disconnectHost() {},
    async dispose() {},
  };

  const uuService = createUuRemoteService({
    systemDriver: winDriver,
    pveDriver: mockPve,
    rfbDriver: mockRfb,
    stateDir: dir,
    nowFn: () => fakeNow,
  });
  const previewService = createUuPreviewService({ uuService, nowFn: () => fakeNow });
  t.after(async () => {
    await previewService.dispose();
    await uuService.dispose();
  });

  // Register PVE VM 103
  const conn = await uuService.launchAction({ action: 'connect', pveHost: 'pve-lab-node', vmid: 103 });
  assert.equal(conn.ok, true);
  assert.equal(conn.provider, 'pve-qmp');
  assert.equal(conn.session.vdagentConfigured, false);
  assert.equal(conn.session.vdagentConnected, false);

  // Scenario (a): RFB negotiated extendedClipboard=true, vdagentConfigured=false, no QGA
  const setA = await uuService.controlSession({
    sessionId: 'pve:pve-lab-node:103',
    action: 'clipboard_set',
    text: '你好测试',
  });
  assert.equal(setA.ok, false);
  assert.equal(setA.code, 'unicode_input_unsupported');
  assert.equal(setA.capabilities.rfbExtendedClipboardNegotiated, true);
  assert.equal(setA.capabilities.vdagentConfigured, false);
  assert.equal(setA.capabilities.vdagentConnected, false);
  assert.equal(setA.capabilities.unicodeClipboard, false);
  assert.equal(setA.capabilities.guestAgent, false);
  assert.equal(setA.capabilities.clipboard, false);
  assert.equal(rfbExecuteCalls.length, 0, 'Must NEVER send clipboard_set into QEMU RFB black hole when vdagent is absent');

  const typeA = await uuService.controlSession({
    sessionId: 'pve:pve-lab-node:103',
    action: 'type',
    text: '中文输入测试',
  });
  assert.equal(typeA.ok, false);
  assert.equal(typeA.code, 'unicode_input_unsupported');
  assert.equal(typeA.capabilities.rfbExtendedClipboardNegotiated, true);
  assert.equal(typeA.capabilities.vdagentConfigured, false);
  assert.equal(typeA.capabilities.vdagentConnected, false);
  assert.equal(typeA.capabilities.unicodeClipboard, false);
  assert.equal(typeA.capabilities.clipboard, false);
  assert.equal(rfbExecuteCalls.length, 0, 'Must NEVER send non-ASCII type via RFB clipboard when vdagent is absent');

  // ASCII-only type still works over RFB keyboard without touching clipboard
  const asciiType = await uuService.controlSession({
    sessionId: 'pve:pve-lab-node:103',
    action: 'type',
    text: 'echo ok',
  });
  assert.equal(asciiType.ok, true);
  assert.equal(rfbExecuteCalls.length, 1);
  assert.equal(rfbExecuteCalls[0].kind, 'type');

  // Screenshot and preview telemetry both expose gated capabilities (clipboard=false, unicodeClipboard=false)
  const shotA = await uuService.controlSession({ sessionId: 'pve:pve-lab-node:103', action: 'screenshot' });
  assert.equal(shotA.ok, true);
  assert.equal(shotA.capabilities.rfbExtendedClipboardNegotiated, true);
  assert.equal(shotA.capabilities.vdagentConfigured, false);
  assert.equal(shotA.capabilities.vdagentConnected, false);
  assert.equal(shotA.capabilities.unicodeClipboard, false);
  assert.equal(shotA.capabilities.clipboard, false);

  const telemetryA = [];
  let closeStreamA = null;
  await previewService.openPanelStream(
    'screen',
    { sessionId: 'pve:pve-lab-node:103', fps: 10 },
    {
      bufferedAmount: () => 0,
      sendBinary() { return true; },
      sendText(txt) { telemetryA.push(JSON.parse(txt)); },
      onClose(fn) { closeStreamA = fn; },
      onText() {},
    },
    {},
  );
  const dlA = Date.now() + 1000;
  while (!telemetryA.some((m) => m.type === 'telemetry') && Date.now() < dlA) {
    await new Promise((r) => setTimeout(r, 15));
  }
  closeStreamA?.();
  const telMsgA = telemetryA.find((m) => m.type === 'telemetry');
  assert.ok(telMsgA, 'Preview stream must emit telemetry');
  assert.equal(telMsgA.capabilities.rfbExtendedClipboardNegotiated, true);
  assert.equal(telMsgA.capabilities.vdagentConfigured, false);
  assert.equal(telMsgA.capabilities.vdagentConnected, false);
  assert.equal(telMsgA.capabilities.unicodeClipboard, false);
  assert.equal(telMsgA.capabilities.clipboard, false);

  // Fail-closed check: if liveStatus omits vdagent fields entirely, default to false
  pveStatusPayload = { vmid: 103, vmStatus: 'running', running: true, vmName: 'legacy-qemu', width: 160, height: 120 };
  rfbExecuteCalls.length = 0;
  const setOmitted = await uuService.controlSession({
    sessionId: 'pve:pve-lab-node:103',
    action: 'clipboard_set',
    text: 'fail-closed',
  });
  assert.equal(setOmitted.ok, false);
  assert.equal(setOmitted.code, 'unicode_input_unsupported');
  assert.equal(setOmitted.capabilities.vdagentConfigured, false);
  assert.equal(setOmitted.capabilities.vdagentConnected, false);
  assert.equal(rfbExecuteCalls.length, 0);

  // Scenario (b): vdagentConfigured=true, vdagentConnected=false (guest spice-vdagent not running)
  pveStatusPayload = {
    vmid: 103,
    vmStatus: 'running',
    running: true,
    vmName: 'legacy-cad-xp',
    width: 160,
    height: 120,
    vdagentConfigured: true,
    vdagentConnected: false,
  };
  qgaAvailable = false;
  rfbExecuteCalls.length = 0;

  const setBNoQga = await uuService.controlSession({
    sessionId: 'pve:pve-lab-node:103',
    action: 'clipboard_set',
    text: '未连vdagent',
  });
  assert.equal(setBNoQga.ok, false);
  assert.equal(setBNoQga.code, 'unicode_input_unsupported');
  assert.equal(setBNoQga.capabilities.rfbExtendedClipboardNegotiated, true);
  assert.equal(setBNoQga.capabilities.vdagentConfigured, true);
  assert.equal(setBNoQga.capabilities.vdagentConnected, false);
  assert.equal(setBNoQga.capabilities.unicodeClipboard, false);
  assert.equal(setBNoQga.capabilities.clipboard, false);
  assert.equal(rfbExecuteCalls.length, 0, 'Must NOT call RFB clipboard_set when vdagent frontend-open is false');

  // Scenario (b2): vdagentConfigured=true, vdagentConnected=false, WITH QGA available -> falls back to QGA cleanly
  qgaAvailable = true;
  qgaSetCalls.length = 0;
  rfbExecuteCalls.length = 0;
  const setBQga = await uuService.controlSession({
    sessionId: 'pve:pve-lab-node:103',
    action: 'clipboard_set',
    text: '走QGA兜底',
  });
  assert.equal(setBQga.ok, true);
  assert.equal(setBQga.results[0].mode, 'qga_guest_exec');
  assert.deepEqual(qgaSetCalls, ['走QGA兜底']);
  assert.equal(rfbExecuteCalls.length, 0, 'QGA clipboard_set must not invoke RFB');

  const typeBQga = await uuService.controlSession({
    sessionId: 'pve:pve-lab-node:103',
    action: 'type',
    text: '粘贴中文',
    submit: true,
  });
  assert.equal(typeBQga.ok, true);
  assert.equal(typeBQga.results[0].mode, 'qga_clipboard_paste');
  assert.deepEqual(qgaSetCalls, ['走QGA兜底', '粘贴中文']);
  // Only Ctrl+v + Enter keys were sent over RFB, never clipboard_set
  assert.ok(rfbExecuteCalls.every((c) => c.kind === 'key'));

  // Cached QGA availability is now surfaced on screenshot capabilities (guestAgent=true, clipboard=true, unicodeClipboard=false)
  const shotBQga = await uuService.controlSession({ sessionId: 'pve:pve-lab-node:103', action: 'screenshot' });
  assert.equal(shotBQga.capabilities.unicodeClipboard, false);
  assert.equal(shotBQga.capabilities.guestAgent, true);
  assert.equal(shotBQga.capabilities.clipboard, true);

  // Scenario (c): vdagentConfigured=true, vdagentConnected=true -> normal RFB extended_clipboard_utf8
  pveStatusPayload = {
    vmid: 103,
    vmStatus: 'running',
    running: true,
    vmName: 'legacy-cad-xp',
    width: 160,
    height: 120,
    vdagentConfigured: true,
    vdagentConnected: true,
  };
  qgaAvailable = false;
  qgaProbeCalls = 0;
  rfbExecuteCalls.length = 0;

  // Reconnect clears stale QGA cache
  await uuService.launchAction({ action: 'connect', pveHost: 'pve-lab-node', vmid: 103 });
  const setC = await uuService.controlSession({
    sessionId: 'pve:pve-lab-node:103',
    action: 'clipboard_set',
    text: '正常走RFB剪贴板',
  });
  assert.equal(setC.ok, true);
  assert.equal(setC.results[0].mode, 'extended_clipboard_utf8');
  assert.equal(qgaProbeCalls, 0, 'Connected vdagent must not fall back to QGA');
  assert.equal(rfbExecuteCalls.length, 1);
  assert.equal(rfbExecuteCalls[0].kind, 'clipboard_set');

  const typeC = await uuService.controlSession({
    sessionId: 'pve:pve-lab-node:103',
    action: 'type',
    text: '你好世界',
  });
  assert.equal(typeC.ok, true);
  assert.equal(typeC.results[0].mode, 'extended_clipboard_paste');
  assert.equal(qgaProbeCalls, 0);

  const shotC = await uuService.controlSession({ sessionId: 'pve:pve-lab-node:103', action: 'screenshot' });
  assert.equal(shotC.capabilities.rfbExtendedClipboardNegotiated, true);
  assert.equal(shotC.capabilities.vdagentConfigured, true);
  assert.equal(shotC.capabilities.vdagentConnected, true);
  assert.equal(shotC.capabilities.unicodeClipboard, true);
  assert.equal(shotC.capabilities.clipboard, true);

  // Direct VNC target (runs inside Guest OS) is NOT gated by vdagentConnected
  const vncConn = await uuService.launchAction({ action: 'connect', vncHost: '127.0.0.1', vncPort: 5909 });
  assert.equal(vncConn.ok, true);
  rfbExecuteCalls.length = 0;
  const vncSet = await uuService.controlSession({
    sessionId: 'vnc:127.0.0.1:5909',
    action: 'clipboard_set',
    text: '直连VNC剪贴板',
  });
  assert.equal(vncSet.ok, true);
  assert.equal(vncSet.results[0].mode, 'extended_clipboard_utf8');
  assert.equal(rfbExecuteCalls.length, 1);
  const vncShot = await uuService.controlSession({ sessionId: 'vnc:127.0.0.1:5909', action: 'screenshot' });
  assert.equal(vncShot.capabilities.unicodeClipboard, true);
  assert.equal(vncShot.capabilities.clipboard, true);
  assert.equal(vncShot.capabilities.vdagentConnected, undefined);
});

test('v0.4.0: 0x02 dirty-rect + CopyRect zlib binary stream (<25 KB incremental) + frameSeq requestKeyframe recovery + 0x50/0x57/0x4b live input', async (t) => {
  // 1. Pack & unpack 1024x768 incremental dirty rect (<25 KB) + 13-byte CopyRect
  const rectW = 120;
  const rectH = 80;
  const rgba = Buffer.alloc(rectW * rectH * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 0x2c;
    rgba[i + 1] = 0x5e;
    rgba[i + 2] = 0x4f;
    rgba[i + 3] = 0xff;
  }
  const deltaPkt = packDirtyRectFrame({
    fbWidth: 1024,
    fbHeight: 768,
    frameSeq: 7,
    keyFrame: false,
    takeoverActive: true,
    rects: [
      { encoding: RECT_DEFLATE_RGBA, x: 40, y: 60, width: rectW, height: rectH, rgba },
      { encoding: RECT_COPYRECT, x: 200, y: 60, width: rectW, height: rectH, srcX: 40, srcY: 60 },
    ],
  });
  assert.equal(deltaPkt[0], DIRTY_FRAME_MAGIC);
  assert.ok(deltaPkt.length < 25 * 1024, `Expected <25 KB incremental packet, got ${deltaPkt.length} B`);

  const unpacked = unpackDirtyRectFrame(deltaPkt);
  assert.equal(unpacked.keyFrame, false);
  assert.equal(unpacked.takeoverActive, true);
  assert.equal(unpacked.frameSeq, 7);
  assert.equal(unpacked.fbWidth, 1024);
  assert.equal(unpacked.fbHeight, 768);
  assert.equal(unpacked.rects.length, 2);
  assert.equal(unpacked.rects[0].encoding, RECT_DEFLATE_RGBA);
  assert.deepEqual(unpacked.rects[0].rgba, rgba);
  assert.equal(unpacked.rects[1].encoding, RECT_COPYRECT);
  assert.equal(unpacked.rects[1].srcX, 40);
  assert.equal(unpacked.rects[1].srcY, 60);

  const copyOnly = packDirtyRectFrame({
    fbWidth: 1024,
    fbHeight: 768,
    frameSeq: 8,
    keyFrame: false,
    takeoverActive: false,
    rects: [{ encoding: RECT_COPYRECT, x: 10, y: 20, width: 300, height: 400, srcX: 10, srcY: 80 }],
  });
  assert.equal(copyOnly.length, 12 + 13);

  // 2. DOM KeyboardEvent.code -> AT Set-1 XT scancode mapping for Guest IME (Ctrl+Space, letters, digits)
  assert.equal(resolveDomCodeOrKey({ code: 'ControlLeft', key: 'Control' }).xtScancode, 0x1d);
  assert.equal(resolveDomCodeOrKey({ code: 'Space', key: ' ' }).xtScancode, 0x39);
  assert.equal(resolveDomCodeOrKey({ code: 'KeyN', key: 'n' }).xtScancode, 0x31);
  assert.equal(resolveDomCodeOrKey({ code: 'Digit1', key: '!', shiftKey: true }).xtScancode, 0x02);
  assert.equal(resolveDomCodeOrKey({ code: 'Digit1', key: '!', shiftKey: true }).keysym, 0x21);

  // 3. Binary client input packet round-trip (0x50 pointer, 0x57 wheel, 0x4b raw key)
  const ptrBuf = Buffer.alloc(8);
  ptrBuf[0] = CLIENT_POINTER_MAGIC;
  ptrBuf[1] = 0; // hover move
  ptrBuf[2] = 0;
  ptrBuf[3] = 0;
  ptrBuf.writeUInt16BE(512, 4);
  ptrBuf.writeUInt16BE(384, 6);
  assert.deepEqual(decodeClientBinaryInput(ptrBuf), {
    type: 'pointer',
    op: 0,
    buttonsMask: 0,
    clickCount: 1,
    norm1000X: 512,
    norm1000Y: 384,
    engageTakeover: false,
  });

  const wheelBuf = Buffer.alloc(10);
  wheelBuf[0] = CLIENT_WHEEL_MAGIC;
  wheelBuf.writeUInt16BE(400, 2);
  wheelBuf.writeUInt16BE(300, 4);
  wheelBuf.writeInt16BE(0, 6);
  wheelBuf.writeInt16BE(-120, 8);
  assert.deepEqual(decodeClientBinaryInput(wheelBuf), {
    type: 'wheel',
    norm1000X: 400,
    norm1000Y: 300,
    deltaX: 0,
    deltaY: -120,
    engageTakeover: true,
  });

  const codeBytes = Buffer.from('ControlLeft', 'utf8');
  const keyBytes = Buffer.from('Control', 'utf8');
  const keyBuf = Buffer.alloc(5 + codeBytes.length + keyBytes.length);
  keyBuf[0] = CLIENT_RAW_KEY_MAGIC;
  keyBuf[1] = 1; // keydown
  keyBuf[2] = 0;
  keyBuf[3] = codeBytes.length;
  codeBytes.copy(keyBuf, 4);
  keyBuf[4 + codeBytes.length] = keyBytes.length;
  keyBytes.copy(keyBuf, 5 + codeBytes.length);
  assert.deepEqual(decodeClientBinaryInput(keyBuf), {
    type: 'key',
    down: true,
    shiftKey: false,
    code: 'ControlLeft',
    key: 'Control',
    engageTakeover: true,
  });

  // 4. End-to-end live RFB server + previewService 0x02 stream + requestKeyframe + live input
  const serverFb = Buffer.alloc(64 * 48 * 4, 0x20);
  let lastPointerEvt = null;
  const receivedKeyEvts = [];
  let activeServerClient = null;
  const openSockets = new Set();
  const server = createRfbServer(
    { width: 64, height: 48, name: 'dirty-stream-vm', pixelFormat: RFB_PIXEL_FORMATS.bgrx },
    (conn) => {
      activeServerClient = conn;
      conn.on('updateRequest', (req) => {
        if (!req.incremental) {
          conn.sendUpdate([
            { type: 'pixels', x: 0, y: 0, width: 64, height: 48, data: serverFb },
          ]);
        }
      });
      conn.on('pointer', (ev) => {
        lastPointerEvt = ev;
      });
      conn.on('key', (ev) => {
        receivedKeyEvts.push(ev);
      });
      conn.on('error', () => {});
    },
  );
  server.on('connection', (sock) => {
    openSockets.add(sock);
    sock.once('close', () => openSockets.delete(sock));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => new Promise((resolve) => {
    for (const s of openSockets) s.destroy();
    server.close(() => resolve());
  }));

  const stateDir = await makeTempDir(t, 'v040-stream-');
  const mockSys = createMockDriverFixture();
  mockSys.state.sessions = [];
  const rfbDriver = createRfbDriver();
  t.after(() => rfbDriver.dispose());
  const uuService = createUuRemoteService({
    stateDir,
    systemDriver: mockSys.driver,
    cliClient: { listDevices: async () => ({ ok: false, devices: [] }) },
    rfbDriver,
  });
  t.after(() => uuService.dispose());
  const preview = createUuPreviewService({ uuService });
  t.after(() => preview.dispose());

  const conn = await uuService.launchAction({ action: 'connect', vncHost: '127.0.0.1', vncPort: port });
  assert.equal(conn.ok, true);

  const binaryFrames = [];
  let onTextCb = null;
  let onBinaryCb = null;
  let closeCb = null;
  const hs = await preview.openPanelStream(
    'screen',
    { sessionId: `vnc:127.0.0.1:${port}`, fps: 30 },
    {
      sendBinary: (buf) => {
        binaryFrames.push(Buffer.from(buf));
        return true;
      },
      sendText: () => true,
      bufferedAmount: () => 0,
      onText: (fn) => { onTextCb = fn; },
      onBinary: (fn) => { onBinaryCb = fn; },
      onClose: (fn) => { closeCb = fn; },
    },
  );
  assert.equal(hs.dirtyRectSupported, true);
  assert.equal(hs.sessionId, `vnc:127.0.0.1:${port}`);

  // Wait for initial 0x02 keyframe
  for (let i = 0; i < 40 && binaryFrames.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(binaryFrames.length >= 1, 'Expected initial 0x02 keyframe');
  const kf0 = unpackDirtyRectFrame(binaryFrames[0]);
  assert.equal(kf0.keyFrame, true);
  assert.equal(kf0.fbWidth, 64);
  assert.equal(kf0.fbHeight, 48);

  // Push small dirty rect from RFB server -> should stream incremental 0x02 frame
  const patch = Buffer.alloc(10 * 10 * 4, 0xdd);
  activeServerClient.sendUpdate([{ type: 'pixels', x: 8, y: 12, width: 10, height: 10, data: patch }]);
  for (let i = 0; i < 40 && binaryFrames.length < 2; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(binaryFrames.length >= 2, 'Expected incremental 0x02 dirty-rect frame');
  const inc1 = unpackDirtyRectFrame(binaryFrames[1]);
  assert.equal(inc1.keyFrame, false);
  assert.equal(inc1.frameSeq, (kf0.frameSeq + 1) >>> 0);
  assert.equal(inc1.rects[0].x, 8);
  assert.equal(inc1.rects[0].y, 12);

  // Simulate sequence gap recovery via requestKeyframe
  const countBeforeKf = binaryFrames.length;
  onTextCb(JSON.stringify({ type: 'requestKeyframe' }));
  for (let i = 0; i < 40 && binaryFrames.length <= countBeforeKf; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const recoveredKf = unpackDirtyRectFrame(binaryFrames[binaryFrames.length - 1]);
  assert.equal(recoveredKf.keyFrame, true);

  // Send live 0x50 hover move and 0x4b raw key over stream binary channel
  onBinaryCb(ptrBuf);
  onBinaryCb(keyBuf);
  for (let i = 0; i < 30 && (!lastPointerEvt || receivedKeyEvts.length === 0); i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(lastPointerEvt, 'RFB server should receive live pointer hover move');
  assert.equal(lastPointerEvt.x, Math.round(0.512 * 63));
  assert.equal(lastPointerEvt.y, Math.round(0.384 * 47));
  assert.ok(receivedKeyEvts.length >= 1, 'RFB server should receive live raw keydown');

  closeCb?.();
});

test('v0.4.0: pve-qmp-driver uses mshta clipboard bridge on legacy Windows XP (NT 5.x) and uu-service avoids per-call disk readFile', async (t) => {
  // Verify Python bridge embeds mshta.exe fallback for Windows NT 5.x (XP/2003)
  assert.match(REMOTE_PYTHON_BRIDGE, /isLegacyNt5/);
  assert.match(REMOTE_PYTHON_BRIDGE, /mshta\.exe/);
  assert.match(REMOTE_PYTHON_BRIDGE, /windows_mshta_clipboard_set/);
  assert.match(REMOTE_PYTHON_BRIDGE, /windows_mshta_clipboard_get/);

  // Verify uu-service reads state files once during initial sync and does zero readFile on subsequent hot calls
  const stateDir = await makeTempDir(t, 'ram-state-');
  let diskReadCount = 0;
  const wrappedFs = {
    mkdir,
    writeFile,
    readFile: async (...args) => {
      diskReadCount += 1;
      return readFile(...args);
    },
  };

  const mockFixture = createMockDriverFixture();
  const svc = createUuRemoteService({
    stateDir,
    fsModule: wrappedFs,
    systemDriver: mockFixture.driver,
    cliClient: { listDevices: async () => ({ ok: true, devices: [] }) },
  });
  t.after(() => svc.dispose());

  await svc.manageSessions({ action: 'list' });
  const readsAfterWarm = diskReadCount;

  // Run 10 consecutive hot input calls — diskReadCount must remain unchanged (0 new fs.readFile calls!)
  for (let i = 0; i < 10; i += 1) {
    const res = await svc.controlSession({
      sessionId: 'uu:24780134',
      action: 'key',
      key: 'Enter',
    });
    assert.equal(res.ok, true);
  }
  assert.equal(diskReadCount, readsAfterWarm, 'Hot controlSession calls must not re-read state JSON from disk');
});

test('v0.4.1 SWR topology/device cache, fast listState + stateUpdated, in-place selectSession, and active RFB dirtyBounds coalescing', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'kiki-uu-v041-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  // 1. uuyc-cli listDevices SWR cache & invalidation
  let cliListCalls = 0;
  const cli = createUuycCliClient({
    fileExists: (p) => String(p).includes('uuyc-cli'),
    executeFile: async (_bin, args) => {
      if (args[0] === 'device' && args[1] === 'list') {
        cliListCalls += 1;
        return {
          stdout: JSON.stringify({ devices: [{ id: 'dev-1', name: 'Rig-A', online: true }] }),
          stderr: '',
        };
      }
      if (args[0] === 'device' && args[1] === 'status') {
        return { stdout: JSON.stringify({ connections: [] }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    },
  });
  const cliSettings = { cliPath: 'C:\\mock\\uuyc-cli.exe' };
  const list1 = await cli.listDevices(cliSettings);
  const list2 = await cli.listDevices(cliSettings);
  assert.equal(list1.ok, true);
  assert.equal(list2.ok, true);
  assert.equal(cliListCalls, 1, 'listDevices must reuse fresh SWR cache');
  cli.invalidateDeviceCache();
  await cli.listDevices(cliSettings);
  assert.equal(cliListCalls, 2, 'invalidateDeviceCache must force fresh CLI query');

  // 2. SWR topology cache, fast listState + stateUpdated broadcast, in-place selectSession, active RFB rects:null dirtyBounds flush & nudge
  let topoInspectCalls = 0;
  let immediateUpdateCalls = 0;
  let dirtyListener = null;
  let activeColor = [30, 80, 160];
  let fakeNow = 2_000_000;

  const mockFixture = createMockDriverFixture();
  const baseInspect = mockFixture.driver.inspectTopology;
  mockFixture.driver.inspectTopology = async () => {
    topoInspectCalls += 1;
    await new Promise((r) => setTimeout(r, 25));
    return baseInspect();
  };

  let coalescedPacketCalls = 0;
  const mockRfbDriver = {
    onResize() {},
    setVncPassword() {},
    clearVncPassword() {},
    requestImmediateUpdate() {
      immediateUpdateCalls += 1;
      return true;
    },
    subscribeUpdates(_id, fn) {
      dirtyListener = fn;
      return () => { dirtyListener = null; };
    },
    async ensureConnected() {
      return { client: { name: 'MockRFB', width: 128, height: 96 }, framebuffer: { width: 128, height: 96 } };
    },
    async getSessionCapabilities() {
      return { connected: true, unicodeClipboard: true, extendedClipboard: true, qemuExtendedKeyEvent: true, width: 128, height: 96, name: 'MockRFB' };
    },
    async captureRgba(target) {
      const id = typeof target === 'string' ? target : target?.id;
      const color = id === 'vnc:10.0.0.11:5902' ? [12, 180, 90] : activeColor;
      const data = new Uint8Array(128 * 96 * 4);
      for (let i = 0; i < 128 * 96; i += 1) {
        data[i * 4] = color[0];
        data[i * 4 + 1] = color[1];
        data[i * 4 + 2] = color[2];
        data[i * 4 + 3] = 255;
      }
      return { width: 128, height: 96, data, image: { width: 128, height: 96, data }, frameSeq: 1, stageBounds: { x: 0, y: 0, width: 128, height: 96 } };
    },
    async buildKeyframePacket() {
      const pkt = Buffer.alloc(16);
      pkt[0] = DIRTY_FRAME_MAGIC;
      pkt[1] = 1; // keyframe flag
      pkt.writeUInt16BE(128, 6);
      pkt.writeUInt16BE(96, 8);
      return { packet: pkt, width: 128, height: 96, frameSeq: 1 };
    },
    buildCoalescedBoundsPacket(_target, bounds) {
      coalescedPacketCalls += 1;
      const pkt = Buffer.alloc(16);
      pkt[0] = DIRTY_FRAME_MAGIC;
      pkt[1] = 0;
      pkt.writeUInt16BE(bounds.width || 1, 6);
      return pkt;
    },
    async executeActions() {
      return { ok: true, executed: 0, results: [] };
    },
    async disconnectTarget() {},
    async dispose() {},
  };

  const svc = createUuRemoteService({
    stateDir,
    systemDriver: mockFixture.driver,
    rfbDriver: mockRfbDriver,
    cliClient: {
      listDevices: async () => ({ ok: true, devices: [] }),
      getVersion: async () => ({ available: true, path: 'uuyc-cli.exe', version: '1.0.0' }),
    },
    nowFn: () => fakeNow,
  });
  const previewService = createUuPreviewService({
    uuService: svc,
    nowFn: () => fakeNow,
  });
  t.after(async () => {
    await previewService.dispose();
    await svc.dispose();
  });

  // Seed two VNC targets via previewService connectVnc
  await previewService.performAction({ action: 'connectVnc', vncHost: '10.0.0.10', vncPort: 5901, label: 'VNC-One' });
  await previewService.performAction({ action: 'connectVnc', vncHost: '10.0.0.11', vncPort: 5902, label: 'VNC-Two' });

  // Verify SWR topology cache deduplicates rapid list calls
  const beforeTopo = topoInspectCalls;
  await svc.manageSessions({ action: 'list' });
  await svc.manageSessions({ action: 'list' });
  assert.equal(topoInspectCalls - beforeTopo, 1, 'inspectCombinedTopology must reuse fresh SWR cache');

  // Open stream for VNC-One directly -> zero extra topology inspections
  const binaryPackets = [];
  const textMsgs = [];
  let onTextCb = null;
  let closeStream = null;

  await previewService.openPanelStream(
    'screen',
    { sessionId: 'vnc:10.0.0.10:5901', fps: 24, maxWidth: 1280 },
    {
      sendBinary(buf) { binaryPackets.push(Buffer.from(buf)); },
      sendText(txt) { textMsgs.push(JSON.parse(txt)); },
      onClose(fn) { closeStream = fn; },
      onText(fn) { onTextCb = fn; },
    },
    {},
  );

  // Wait for initial keyframe
  const dl1 = Date.now() + 1000;
  while (binaryPackets.length < 1 && Date.now() < dl1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(binaryPackets.length, 1);

  // Simulate active RFB updates where rects is null (>128 rects or CopyRect) with dirtyBounds
  // Must flush via coalescedBounds at stream cadence (NOT wait 2000ms heartbeat)
  activeColor = [240, 120, 40];
  dirtyListener?.({
    targetId: 'vnc:10.0.0.10:5901',
    frameSeq: 2,
    width: 128,
    height: 96,
    rects: null,
    dirtyBounds: { x: 10, y: 12, width: 64, height: 48 },
    resized: false,
  });
  const dl2 = Date.now() + 400;
  while (binaryPackets.length < 2 && Date.now() < dl2) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(binaryPackets.length >= 2, 'RFB evt with rects:null + dirtyBounds must flush promptly instead of stalling for 2s heartbeat');
  assert.ok(coalescedPacketCalls >= 1, 'RFB evt with rects:null + dirtyBounds must invoke buildCoalescedBoundsPacket');

  // Nudge must trigger requestImmediateUpdate on RFB driver
  const beforeImmediate = immediateUpdateCalls;
  onTextCb?.(JSON.stringify({ type: 'nudge' }));
  assert.ok(immediateUpdateCalls > beforeImmediate, 'nudge must call requestImmediateUpdate on RFB driver');

  // In-place selectSession switches stream from VNC-One to VNC-Two without closing WebSocket
  const countBeforeSwitch = binaryPackets.length;
  onTextCb?.(JSON.stringify({ type: 'selectSession', sessionId: 'vnc:10.0.0.11:5902' }));
  const dl3 = Date.now() + 1000;
  while (binaryPackets.length <= countBeforeSwitch && Date.now() < dl3) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(binaryPackets.length > countBeforeSwitch, 'selectSession must stream new session in-place');
  assert.ok(
    textMsgs.some((m) => m.type === 'telemetry' && m.sessionId === 'vnc:10.0.0.11:5902'),
    'selectSession must emit telemetry metadata for the new target',
  );

  // Fast listState returns stale/cached immediately and triggers background stateUpdated broadcast
  fakeNow += 10_000; // exceed 5s fresh TTL, within 60s stale TTL
  const fastState = await previewService.listState({ fast: true });
  assert.equal(fastState.ok, true);
  const dl4 = Date.now() + 1000;
  while (!textMsgs.some((m) => m.type === 'stateUpdated') && Date.now() < dl4) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(textMsgs.some((m) => m.type === 'stateUpdated'), 'fast listState background refresh must broadcast stateUpdated to open panel streams');

  closeStream?.();
});

test('v0.4.1 F1 regression: selectSession during in-flight buildRfbKeyframePacket discards stale A keyframe, keeps subscription on B, and immediately streams B', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'kiki-uu-f1-race-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const SESSION_A = 'vnc:10.0.0.20:5901';
  const SESSION_B = 'vnc:10.0.0.21:5902';

  let resolveKeyframeA = null;
  let startedKeyframeAResolve = null;
  const startedKeyframeA = new Promise((resolve) => { startedKeyframeAResolve = resolve; });
  let signalAAborted = false;
  let keyframeASettled = false;

  const activeSubscribers = new Map();
  const coalescedTargets = [];

  const mockFixture = createMockDriverFixture();
  const mockRfbDriver = {
    onResize() {},
    setVncPassword() {},
    clearVncPassword() {},
    requestImmediateUpdate() { return true; },
    subscribeUpdates(targetOrId, fn) {
      const id = typeof targetOrId === 'string' ? targetOrId : targetOrId?.id;
      activeSubscribers.set(id, fn);
      return () => {
        if (activeSubscribers.get(id) === fn) activeSubscribers.delete(id);
      };
    },
    async ensureConnected() {
      return { client: { name: 'RaceRFB', width: 128, height: 96 }, framebuffer: { width: 128, height: 96 } };
    },
    async getSessionCapabilities(target) {
      const id = typeof target === 'string' ? target : target?.id;
      return { connected: true, unicodeClipboard: true, extendedClipboard: true, qemuExtendedKeyEvent: true, width: id === SESSION_B ? 320 : 128, height: 96, name: id };
    },
    async buildKeyframePacket(target, opts = {}) {
      const id = typeof target === 'string' ? target : target?.id;
      if (id === SESSION_A) {
        opts?.signal?.addEventListener?.('abort', () => { signalAAborted = true; }, { once: true });
        startedKeyframeAResolve?.();
        await new Promise((resolve) => { resolveKeyframeA = resolve; });
        keyframeASettled = true;
        const pktA = Buffer.alloc(16);
        pktA[0] = DIRTY_FRAME_MAGIC;
        pktA[1] = 1;
        pktA.writeUInt16BE(128, 6);
        pktA.writeUInt16BE(96, 8);
        return { packet: pktA, width: 128, height: 96, frameSeq: 1 };
      }
      const pktB = Buffer.alloc(16);
      pktB[0] = DIRTY_FRAME_MAGIC;
      pktB[1] = 1;
      pktB.writeUInt16BE(320, 6);
      pktB.writeUInt16BE(96, 8);
      return { packet: pktB, width: 320, height: 96, frameSeq: 1 };
    },
    buildCoalescedBoundsPacket(target, bounds) {
      const id = typeof target === 'string' ? target : target?.id;
      coalescedTargets.push(id);
      const pkt = Buffer.alloc(16);
      pkt[0] = DIRTY_FRAME_MAGIC;
      pkt[1] = 0;
      pkt.writeUInt16BE(bounds.width || 1, 6);
      return pkt;
    },
    async captureRgba() {
      const data = new Uint8Array(128 * 96 * 4);
      return { width: 128, height: 96, data, image: { width: 128, height: 96, data }, frameSeq: 1, stageBounds: { x: 0, y: 0, width: 128, height: 96 } };
    },
    async executeActions() { return { ok: true, executed: 0, results: [] }; },
    async disconnectTarget() {},
    async dispose() {},
  };

  const svc = createUuRemoteService({
    stateDir,
    systemDriver: mockFixture.driver,
    rfbDriver: mockRfbDriver,
    cliClient: {
      listDevices: async () => ({ ok: true, devices: [] }),
      getVersion: async () => ({ available: true, path: 'uuyc-cli.exe', version: '1.0.0' }),
    },
  });
  const previewService = createUuPreviewService({ uuService: svc });
  t.after(async () => {
    await previewService.dispose();
    await svc.dispose();
  });

  await previewService.performAction({ action: 'connectVnc', vncHost: '10.0.0.20', vncPort: 5901, label: 'Session A' });
  await previewService.performAction({ action: 'connectVnc', vncHost: '10.0.0.21', vncPort: 5902, label: 'Session B' });

  const binaryPackets = [];
  const textMsgs = [];
  let onTextCb = null;
  let closeStream = null;

  await previewService.openPanelStream(
    'screen',
    { sessionId: SESSION_A, fps: 24, maxWidth: 1280 },
    {
      sendBinary(buf) { binaryPackets.push(Buffer.from(buf)); },
      sendText(txt) { textMsgs.push(JSON.parse(txt)); },
      onClose(fn) { closeStream = fn; },
      onText(fn) { onTextCb = fn; },
    },
    {},
  );

  // Wait until Session A is suspended inside buildRfbKeyframePacket
  await startedKeyframeA;
  assert.equal(binaryPackets.length, 0);

  // Mid-flight selectSession to Session B BEFORE A resolves
  onTextCb?.(JSON.stringify({ type: 'selectSession', sessionId: SESSION_B }));

  // B's keyframe (width=320) must arrive immediately even while A is still unresolved
  const dlB = Date.now() + 800;
  while (binaryPackets.length < 1 && Date.now() < dlB) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(signalAAborted, true, 'Switching sessions must abort in-flight Session A capture signal');
  assert.equal(binaryPackets.length, 1, 'Session B keyframe must arrive promptly while A is still pending');
  assert.equal(binaryPackets[0].readUInt16BE(6), 320, 'First binary packet must be Session B (width 320), not A');
  assert.ok(textMsgs.some((m) => m.type === 'telemetry' && m.sessionId === SESSION_B));
  assert.equal(textMsgs.some((m) => m.sessionId === SESSION_A), false, 'Stale Session A must not emit telemetry');

  // Now resolve Session A's late promise -> must be completely discarded without overwriting B's subscription or sending A's packet!
  resolveKeyframeA?.();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(keyframeASettled, true);
  assert.equal(binaryPackets.length, 1, 'Late-resolving Session A keyframe must NEVER be sent after switching to B');
  assert.equal(textMsgs.some((m) => m.sessionId === SESSION_A), false, 'Late-resolving Session A must NEVER emit telemetry');
  assert.equal(activeSubscribers.has(SESSION_A), false, 'RFB subscription must NOT be rebound to stale Session A');
  assert.equal(activeSubscribers.has(SESSION_B), true, 'RFB subscription must remain bound to Session B');

  // Confirm live dirty updates on Session B continue flowing cleanly
  activeSubscribers.get(SESSION_B)?.({
    targetId: SESSION_B,
    frameSeq: 2,
    width: 320,
    height: 96,
    rects: null,
    dirtyBounds: { x: 0, y: 0, width: 64, height: 64 },
    resized: false,
  });
  const dlDirtyB = Date.now() + 400;
  while (binaryPackets.length < 2 && Date.now() < dlDirtyB) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(binaryPackets.length >= 2, 'Session B dirty updates must keep streaming after stale A resolves');
  assert.ok(coalescedTargets.includes(SESSION_B));

  closeStream?.();
});

test('Track 2 H2, M1, L3: RFB oversized framebuffer rejected before alloc, dispose() aborts in-flight connects, and mshta clipboard uses hex encoding', async (t) => {
  const net = await import('node:net');
  const { Framebuffer } = await import('../vendor/rfb2/dist/framebuffer.js');
  const { createRfbDriver, assertSafeRfbDimensions } = await import('../lib/rfb-driver.mjs');

  // H2: Oversized dimensions rejected before Buffer.alloc
  assert.throws(() => new Framebuffer(32768, 32768), /exceeds safe limit/);
  assert.throws(() => new Framebuffer(9000, 100), /exceeds safe limit/);
  assert.throws(() => new Framebuffer(8192, 8192), /exceeds safe limit/); // 67M px > 33.5M cap
  assert.throws(() => assertSafeRfbDimensions(8193, 100, 'vnc:test'), /exceeds safe limits/);
  const okFb = new Framebuffer(16, 16);
  assert.throws(() => okFb.resize(8192, 8192), /exceeds safe limit/);

  // Real malicious RFB 3.8 server advertising 32768x32768 framebuffer must be rejected during handshake without OOM
  const evilSockets = new Set();
  const evilServer = net.createServer((socket) => {
    evilSockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => evilSockets.delete(socket));
    socket.write('RFB 003.008\n');
    let rx = Buffer.alloc(0);
    let sentSec = false;
    let sentOk = false;
    let sentInit = false;
    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      if (!sentSec && rx.length >= 12) {
        sentSec = true;
        socket.write(Buffer.from([1, 1])); // 1 security type: None (1)
      }
      if (sentSec && !sentOk && rx.length >= 13) {
        sentOk = true;
        socket.write(Buffer.from([0, 0, 0, 0])); // SecurityResult: OK
      }
      if (sentOk && !sentInit && rx.length >= 14) {
        sentInit = true;
        // ServerInit: width=32768, height=32768, 16-byte pixelFormat, nameLength=0
        const init = Buffer.alloc(24);
        init.writeUInt16BE(32768, 0);
        init.writeUInt16BE(32768, 2);
        init[4] = 32; // bpp
        init[5] = 24; // depth
        init[7] = 1; // trueColor
        init.writeUInt16BE(255, 8);
        init.writeUInt16BE(255, 10);
        init.writeUInt16BE(255, 12);
        init[14] = 16;
        init[15] = 8;
        init[16] = 0;
        socket.write(init);
      }
    });
  });
  await new Promise((resolve) => evilServer.listen(0, '127.0.0.1', resolve));
  const evilPort = evilServer.address().port;
  t.after(() => new Promise((resolve) => {
    for (const s of evilSockets) s.destroy();
    evilServer.close(resolve);
  }));
  const rfbH2 = createRfbDriver({ connectTimeoutMs: 3000 });
  t.after(() => rfbH2.dispose());
  await assert.rejects(
    () => rfbH2.ensureConnected(`vnc:127.0.0.1:${evilPort}`),
    /exceeds safe limit/,
  );

  // M1: dispose() aborts in-flight connectFlights and closes server-side sockets without leaking sessions
  const slowSockets = new Set();
  const slowServer = net.createServer((socket) => {
    slowSockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => { slowSockets.delete(socket); });
    socket.resume();
    // Intentionally stall after sending RFB banner so connect remains in-flight
    socket.write('RFB 003.008\n');
  });
  await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
  const slowPort = slowServer.address().port;
  t.after(() => new Promise((resolve) => {
    for (const s of slowSockets) s.destroy();
    slowServer.close(resolve);
  }));

  const rfbM1 = createRfbDriver({ connectTimeoutMs: 5000 });
  const targetId = `vnc:127.0.0.1:${slowPort}`;
  const inFlight = rfbM1.ensureConnected(targetId);
  await new Promise((r) => setTimeout(r, 80));
  await rfbM1.dispose();
  await assert.rejects(() => inFlight, /aborted|disposed|RFB connect failed/i);
  const deadline = Date.now() + 800;
  while (slowSockets.size > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(slowSockets.size, 0, 'Server-side TCP socket must close when dispose() aborts in-flight connect');
  const capsAfterDispose = await rfbM1.getSessionCapabilities(targetId);
  assert.equal(capsAfterDispose.connected, false);

  // L3: windows_mshta_clipboard_set uses pure hex-encoded UTF-16LE instead of json.dumps in javascript: URL
  assert.match(REMOTE_PYTHON_BRIDGE, /encode\("utf-16le"\)\.hex\(\)/);
  assert.doesNotMatch(REMOTE_PYTHON_BRIDGE, /window\.clipboardData\.setData\('Text',\{js_str\}\)/);
});

test('v0.4.3 F1: takeover holder stripping, disconnect lock guard, explicit preview privilege, failed summary suppression, and slots error status', async (t) => {
  const dir = await makeTempDir(t, 'audit-f1-');
  const busDir = path.join(dir, 'bus');
  const { driver, state } = createMockDriverFixture();

  let rfbDisconnects = 0;
  let pveDisconnects = 0;
  const mockRfb = {
    onResize() {},
    setVncPassword() {},
    clearVncPassword() {},
    subscribeUpdates() { return () => {}; },
    async ensureConnected(target) {
      return { targetId: target.id, framebuffer: { width: 320, height: 240 }, client: { connected: true, name: 'VNC-Lock' } };
    },
    async getSessionCapabilities() {
      return { connected: true, unicodeClipboard: false, width: 320, height: 240, name: 'VNC-Lock' };
    },
    async captureRgba() {
      const data = new Uint8Array(320 * 240 * 4).fill(200);
      return { width: 320, height: 240, data, image: { width: 320, height: 240, data }, frameSeq: 1, stageBounds: { x: 0, y: 0, width: 320, height: 240 } };
    },
    async executeActions() {
      const err = new Error('no clipboard');
      err.code = 'unicode_input_unsupported';
      throw err;
    },
    async releaseAllInputs() { return { ok: true }; },
    async disconnectTarget() { rfbDisconnects += 1; },
    async dispose() {},
  };
  const mockPve = {
    async probeStatus(target) {
      return { vmid: target.vmid, vmStatus: 'running', running: true, vmName: 'vm-lock', width: 320, height: 240, vdagentConfigured: false, vdagentConnected: false };
    },
    async probeQga() { return { available: false }; },
    async disconnectHost() { pveDisconnects += 1; },
    async dispose() {},
  };

  const uuService = createUuRemoteService({
    systemDriver: driver,
    pveDriver: mockPve,
    rfbDriver: mockRfb,
    stateDir: dir,
  });
  const previewService = createUuPreviewService({ uuService });
  const slots = createUuSlotHandlers(previewService);
  const bridge = createCuaProviderBridge({
    uuService,
    env: { KIKI_CUA_BUS_DIR: busDir },
    heartbeatMs: 0,
  });
  t.after(async () => {
    await bridge.stop();
    await previewService.dispose();
    await uuService.dispose();
  });

  const leaseInfo = await bridge.start({});
  const lease = JSON.parse(await readFile(leaseInfo.leasePath, 'utf8'));
  const agentHeaders = {
    Authorization: `Bearer ${lease.authToken}`,
    'Content-Type': 'application/json',
  };

  // 1. Bridge POST /v1/takeover strips untrusted holder and derives controlledBy='human'
  const spoofLockRes = await fetch(`${lease.endpoint}/v1/takeover`, {
    method: 'POST',
    headers: agentHeaders,
    body: JSON.stringify({ targetId: 'uu:24780134', active: true, holder: 'custom_spoof', reason: 'Agent lock' }),
  });
  assert.equal(spoofLockRes.status, 200);
  const spoofLock = await spoofLockRes.json();
  assert.equal(spoofLock.takeoverActive, true);
  assert.equal(spoofLock.controlledBy, 'human', 'Caller-supplied holder must be stripped');

  // Agent cannot downgrade controlledBy or release active human lock via /v1/takeover
  const downgradeRes = await fetch(`${lease.endpoint}/v1/takeover`, {
    method: 'POST',
    headers: agentHeaders,
    body: JSON.stringify({ targetId: 'uu:24780134', active: true, holder: 'agent_bypass', reason: 'Overwrite attempt' }),
  });
  assert.equal(downgradeRes.status, 200);
  const downgradeBody = await downgradeRes.json();
  assert.equal(downgradeBody.controlledBy, 'human');
  assert.equal(uuService.getTakeoverEntry('uu:24780134').reason, 'Agent lock', 'Agent must not overwrite active human lock reason');

  const releaseDeniedRes = await fetch(`${lease.endpoint}/v1/takeover`, {
    method: 'POST',
    headers: agentHeaders,
    body: JSON.stringify({ targetId: 'uu:24780134', active: false, holder: 'agent' }),
  });
  assert.equal(releaseDeniedRes.status, 409);
  assert.equal((await releaseDeniedRes.json()).code, 'human_takeover_active');

  // 2. Direct previewService.performAction without trusted options:{fromHumanPanel:true} is NEVER human-privileged (even if payload sets fromHumanPanel:true)
  const unprivRelease = await previewService.performAction({ action: 'takeover', sessionId: 'uu:24780134', active: false });
  assert.equal(unprivRelease.ok, false);
  assert.equal(unprivRelease.code, 'human_takeover_active');

  const payloadSpoofRelease = await previewService.performAction({
    action: 'takeover',
    sessionId: 'uu:24780134',
    active: false,
    fromHumanPanel: true,
  });
  assert.equal(payloadSpoofRelease.ok, false);
  assert.equal(payloadSpoofRelease.code, 'human_takeover_active', 'Payload fromHumanPanel:true without trusted options must NOT escalate privilege');

  const unprivClip = await previewService.performAction({ action: 'clipboardGet', sessionId: 'uu:24780134' });
  assert.equal(unprivClip.ok, false);
  assert.equal(unprivClip.code, 'human_takeover_active');

  const unprivInput = await previewService.performAction({
    action: 'input',
    sessionId: 'uu:24780134',
    subAction: 'click',
    x: 200,
    y: 200,
  });
  assert.equal(unprivInput.ok, false);
  assert.equal(unprivInput.code, 'human_takeover_active');
  assert.equal(uuService.getLastHumanSummary('uu:24780134').length, 0, 'Rejected input must never be recorded in human summary');

  // Verify missing/zero executed never populates humanSummaryBySession
  const zeroExecPreview = createUuPreviewService({
    uuService: {
      getTakeoverEntry: () => ({ active: true, controlledBy: 'human' }),
      setTakeover: async () => ({ ok: true }),
      controlSession: async () => ({ ok: true, sessionId: 'uu:24780134' }), // missing executed
      recordHumanPanelAction: () => { throw new Error('Must NOT record human summary when executed is missing/0'); },
    },
  });
  await zeroExecPreview.handlePanelRequest('action', { action: 'input', sessionId: 'uu:24780134', subAction: 'click', x: 10, y: 10 });
  await zeroExecPreview.dispose();

  // 3. Slots /preview/action propagates structured HTTP status codes
  const slotDenied = await slots['E12:server-gui-slots'](
    {
      kind: 'http-route',
      method: 'POST',
      subpath: '/preview/action',
      body: { action: 'input', sessionId: 'uu:24780134', subAction: 'click', x: 100, y: 100, fromHumanPanel: false },
    },
    {},
  );
  assert.equal(slotDenied.status, 409);
  assert.equal(slotDenied.data.ok, false);
  assert.equal(slotDenied.data.code, 'human_takeover_active');
  assert.equal('status' in slotDenied.data, false);

  // 4. Register VNC & PVE targets, lock Human Takeover, verify agent disconnect is refused 409 and lock survives
  const vncConn = await uuService.launchAction({ action: 'connect', vncHost: '10.9.0.1', vncPort: 5901 });
  const pveConn = await uuService.launchAction({ action: 'connect', pveHost: 'pve-lock', vmid: 201 });
  await uuService.setTakeover({ sessionId: vncConn.sessionId, active: true, reason: 'Human editing VNC', source: 'panel' });
  await uuService.setTakeover({ sessionId: pveConn.sessionId, active: true, reason: 'Human editing PVE', source: 'panel' });

  const vncDiscAgent = await uuService.launchAction({ action: 'disconnect', deviceId: vncConn.sessionId });
  assert.equal(vncDiscAgent.ok, false);
  assert.equal(vncDiscAgent.status, 409);
  assert.equal(vncDiscAgent.code, 'human_takeover_active');
  assert.equal(uuService.getTakeoverEntry(vncConn.sessionId).active, true, 'Refused VNC disconnect must NOT wipe takeover lock');
  assert.equal(rfbDisconnects, 0);

  const pveDiscAgent = await uuService.launchAction({ action: 'disconnect_device', deviceId: pveConn.sessionId });
  assert.equal(pveDiscAgent.ok, false);
  assert.equal(pveDiscAgent.status, 409);
  assert.equal(pveDiscAgent.code, 'human_takeover_active');
  assert.equal(uuService.getTakeoverEntry(pveConn.sessionId).active, true, 'Refused PVE disconnect must NOT wipe takeover lock');
  assert.equal(pveDisconnects, 0);

  // 5. Failed human panel input (unicode_input_unsupported) must NOT record human summary
  const failedHumanType = await previewService.handlePanelRequest('action', {
    action: 'input',
    sessionId: vncConn.sessionId,
    subAction: 'paste',
    text: '中文失败不该入账',
    fromHumanPanel: true,
  });
  assert.equal(failedHumanType.ok, false);
  assert.equal(failedHumanType.code, 'unicode_input_unsupported');
  assert.equal(uuService.getLastHumanSummary(vncConn.sessionId).length, 0, 'Failed panel action must NOT populate humanSummaryBySession');

  const slotUnicode = await slots['E12:server-gui-slots'](
    {
      kind: 'http-route',
      method: 'POST',
      subpath: '/preview/action',
      body: { action: 'input', sessionId: vncConn.sessionId, subAction: 'paste', text: '中文' },
    },
    {},
  );
  assert.equal(slotUnicode.status, 422);
  assert.equal(slotUnicode.data.code, 'unicode_input_unsupported');

  // 6. Panel-authorized disconnectTarget succeeds even while takeover is active
  const vncDiscPanel = await previewService.handlePanelRequest('action', { action: 'disconnectTarget', sessionId: vncConn.sessionId });
  assert.equal(vncDiscPanel.ok, true);
  assert.equal(vncDiscPanel.removed, true);
  const pveDiscPanel = await previewService.handlePanelRequest('action', { action: 'disconnectTarget', sessionId: pveConn.sessionId });
  assert.equal(pveDiscPanel.ok, true);
  assert.equal(pveDiscPanel.removed, true);
  assert.equal(state.sentBatches.length, 0);
});

test('v0.4.3 F4/F3: Win32 focus failure aborts before SendInput and propagates window_focus_failed through driver, service, and bridge', async (t) => {
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');

  const psSource = await readFile(path.join(PLUGIN_ROOT, 'lib', 'win32-worker.ps1'), 'utf8');
  assert.match(psSource, /\$focused\s*=\s*\[UuWin32Bridge\]::FocusWindowReliable\(\$hwndTop,\s*\$false\)/);
  assert.match(psSource, /code\s*=\s*'window_focus_failed'/);
  assert.match(psSource, /lost focus mid-batch/);
  assert.match(psSource, /lost focus before clipboard paste/);
  assert.match(psSource, /\$script:HeldVks\.Add\(0x56\)/);

  // Mock Win32 PowerShell worker returning window_focus_failed on send_batch
  const receivedOps = [];
  const winDriver = createWin32SystemDriver({
    hostPlatform: 'win32',
    workerIdleMs: 0,
    spawnProcess: () => {
      const proc = new EventEmitter();
      proc.pid = 42424;
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => proc.emit('exit', 0, null);
      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const cmd = JSON.parse(line);
          receivedOps.push(cmd);
          if (cmd.op === 'send_batch') {
            proc.stdout.write(JSON.stringify({
              id: cmd.id,
              ok: false,
              code: 'window_focus_failed',
              error: `Failed to focus target window hwnd=${cmd.hwndTop} before input injection (foreground hwnd=99999).`,
              result: { ok: false, code: 'window_focus_failed', targetHwnd: cmd.hwndTop, foregroundHwnd: 99999 },
            }) + '\n');
          } else {
            proc.stdout.write(JSON.stringify({ id: cmd.id, ok: true, result: { ok: true } }) + '\n');
          }
        }
      });
      return proc;
    },
  });
  t.after(() => winDriver.dispose());

  await assert.rejects(
    () => winDriver.sendInputBatch({ hwnd: 24780134, steps: [{ op: 'vk_down', vk: 0x57 }, { op: 'vk_up', vk: 0x57 }] }),
    (err) => err.code === 'window_focus_failed' && err.foregroundHwnd === 99999,
  );
  assert.equal(receivedOps.length, 1);

  // End-to-end through uuService and CUA Provider Bridge
  const dir = await makeTempDir(t, 'audit-focus-');
  const busDir = path.join(dir, 'bus');
  const { driver: baseDriver } = createMockDriverFixture();
  const focusFailDriver = {
    ...baseDriver,
    async performWindowAction({ mode }) {
      if (mode === 'focus') return { focused: false };
      return baseDriver.performWindowAction({ hwnd: 24780134, mode });
    },
    async sendInputBatch(batch) {
      return winDriver.sendInputBatch(batch);
    },
  };
  const uuService = createUuRemoteService({ systemDriver: focusFailDriver, stateDir: dir });
  const bridge = createCuaProviderBridge({ uuService, env: { KIKI_CUA_BUS_DIR: busDir }, heartbeatMs: 0 });
  t.after(async () => {
    await bridge.stop();
    await uuService.dispose();
  });

  // Explicit action='focus' returning focused:false must fail closed with 409 window_focus_failed
  const explicitFocusFail = await uuService.controlSession({
    sessionId: 'uu:24780134',
    action: 'focus',
    observeAfter: false,
  });
  assert.equal(explicitFocusFail.ok, false);
  assert.equal(explicitFocusFail.status, 409);
  assert.equal(explicitFocusFail.code, 'window_focus_failed');

  const ctrlRes = await uuService.controlSession({
    sessionId: 'uu:24780134',
    action: 'click',
    x: 500,
    y: 500,
    observeAfter: false,
  });
  assert.equal(ctrlRes.ok, false);
  assert.equal(ctrlRes.status, 409);
  assert.equal(ctrlRes.code, 'window_focus_failed');
  assert.equal(ctrlRes.executed, 0);
  assert.equal(ctrlRes.foregroundHwnd, 99999);

  const leaseInfo = await bridge.start({});
  const lease = JSON.parse(await readFile(leaseInfo.leasePath, 'utf8'));
  const actResp = await fetch(`${lease.endpoint}/v1/act`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${lease.authToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetId: 'uu:24780134', actions: [{ kind: 'click', x: 500, y: 500 }] }),
  });
  assert.equal(actResp.status, 409);
  const actBody = await actResp.json();
  assert.equal(actBody.ok, false);
  assert.equal(actBody.code, 'window_focus_failed');
});

test('v0.4.3 F3: takeover aborts Win32 clipboard & cold QGA probe without cache poisoning, releases non-modifier hold_key, and blocks RFB->QMP mid-batch replay', async (t) => {
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');

  // Part A: Initial takeover refusal has executed:0 + Win32 clipboard_get/set honor AbortSignal and post-RPC takeover check
  const dirA = await makeTempDir(t, 'audit-f3-a-');
  const { driver: baseDriver } = createMockDriverFixture();
  let clipSignalReceived = null;
  let releaseClipGet;
  const clipDriver = {
    ...baseDriver,
    async getClipboardText(opts = {}) {
      clipSignalReceived = opts.signal || null;
      return new Promise((resolve) => {
        releaseClipGet = () => resolve('stale-secret-after-takeover');
      });
    },
    async setClipboardText(_text, opts = {}) {
      clipSignalReceived = opts.signal || null;
      return { ok: true };
    },
    async releaseAllInputs() { return { ok: true }; },
  };
  const serviceA = createUuRemoteService({ systemDriver: clipDriver, stateDir: dirA });
  t.after(() => serviceA.dispose());

  // Start clipboard_get, then engage takeover BEFORE it resolves (even if mock ignores signal!)
  const clipPromise = serviceA.controlSession({ sessionId: 'uu:24780134', action: 'clipboard_get' });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(clipSignalReceived, 'clipboard_get must receive batch AbortSignal');
  await serviceA.setTakeover({ sessionId: 'uu:24780134', active: true, reason: 'Human grabbed', source: 'panel' });
  assert.equal(clipSignalReceived.aborted, true, 'clipboard_get AbortSignal must abort on takeover');
  releaseClipGet?.();
  const clipOutcome = await clipPromise;
  assert.equal(clipOutcome.ok, false);
  assert.equal(clipOutcome.status, 409);
  assert.equal(clipOutcome.code, 'human_takeover_active');
  assert.equal(clipOutcome.executed, 0);

  // Initial takeover refusal explicitly includes executed: 0
  const initBlocked = await serviceA.controlSession({ sessionId: 'uu:24780134', action: 'click', x: 100, y: 100 });
  assert.equal(initBlocked.ok, false);
  assert.equal(initBlocked.status, 409);
  assert.equal(initBlocked.code, 'human_takeover_active');
  assert.equal(initBlocked.executed, 0);
  assert.deepEqual(initBlocked.results, []);

  // Part B: Non-modifier hold_key (VK 0x57 'W') tracked across worker kill and released via release_all extraVks
  const dirB = await makeTempDir(t, 'audit-f3-b-');
  const workerCalls = [];
  let spawnNum = 0;
  const holdDriver = createWin32SystemDriver({
    hostPlatform: 'win32',
    workerIdleMs: 0,
    spawnProcess: () => {
      spawnNum += 1;
      const mySpawn = spawnNum;
      const proc = new EventEmitter();
      proc.pid = 50000 + mySpawn;
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => proc.emit('exit', 1, 'SIGKILL');
      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const cmd = JSON.parse(line);
          workerCalls.push({ spawn: mySpawn, cmd });
          if (cmd.op === 'send_batch') {
            // Intentionally stall mid-hold until killed by takeover abort
            return;
          }
          if (cmd.op === 'release_all') {
            proc.stdout.write(JSON.stringify({ id: cmd.id, ok: true, result: { ok: true, released: true, releasedVks: cmd.extraVks || [] } }) + '\n');
          }
        }
      });
      return proc;
    },
  });
  const hybridDriverB = {
    ...baseDriver,
    sendInputBatch: (b) => holdDriver.sendInputBatch(b),
    releaseAllInputs: (opts) => holdDriver.releaseAllInputs(opts),
    dispose: () => holdDriver.dispose(),
  };
  const serviceB = createUuRemoteService({ systemDriver: hybridDriverB, stateDir: dirB });
  t.after(() => serviceB.dispose());

  const holdPromise = serviceB.controlSession({
    sessionId: 'uu:24780134',
    action: 'hold_key',
    key: 'w',
    durationMs: 5000,
    observeAfter: false,
  });
  await new Promise((r) => setTimeout(r, 30));
  await serviceB.setTakeover({ sessionId: 'uu:24780134', active: true, reason: 'Stop hold', source: 'panel' });
  const holdRes = await holdPromise;
  assert.equal(holdRes.ok, false);
  assert.equal(holdRes.code, 'human_takeover_active');
  const releaseCall = workerCalls.find((c) => c.cmd.op === 'release_all');
  assert.ok(releaseCall, 'release_all must be called after worker abort');
  assert.ok(
    Array.isArray(releaseCall.cmd.extraVks) && releaseCall.cmd.extraVks.includes(0x57),
    `release_all extraVks must include held non-modifier VK 0x57 (W), got ${JSON.stringify(releaseCall.cmd.extraVks)}`,
  );

  // Also verify clipboard_paste tracks VK 0x56 (V) across worker abort on takeover
  await serviceB.setTakeover({ sessionId: 'uu:24780134', active: false, source: 'panel' });
  workerCalls.length = 0;
  const pastePromise = serviceB.controlSession({
    sessionId: 'uu:24780134',
    action: 'type',
    text: 'paste-abort-test',
    mode: 'clipboard',
    observeAfter: false,
  });
  await new Promise((r) => setTimeout(r, 30));
  await serviceB.setTakeover({ sessionId: 'uu:24780134', active: true, reason: 'Stop paste', source: 'panel' });
  const pasteRes = await pastePromise;
  assert.equal(pasteRes.ok, false);
  assert.equal(pasteRes.code, 'human_takeover_active');
  const pasteReleaseCall = workerCalls.find((c) => c.cmd.op === 'release_all');
  assert.ok(
    Array.isArray(pasteReleaseCall?.cmd?.extraVks) && pasteReleaseCall.cmd.extraVks.includes(0x56),
    `release_all after clipboard_paste abort must include VK 0x56 (V), got ${JSON.stringify(pasteReleaseCall?.cmd?.extraVks)}`,
  );

  // Part C: Cold QGA probe abort must NOT poison cache and must return 409 human_takeover_active (never 500 or unicode_input_unsupported)
  const dirC = await makeTempDir(t, 'audit-f3-c-');
  let qgaProbeAttempt = 0;
  const pveDriverC = createPveQmpDriver({
    hostPlatform: 'linux',
    workerIdleMs: 0,
    spawnProcess: () => {
      const proc = new EventEmitter();
      proc.pid = 61000;
      proc.killed = false;
      proc.exitCode = null;
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => {
        proc.killed = true;
        proc.exitCode = 1;
        proc.emit('exit', 1, 'SIGTERM');
      };
      let firstLine = true;
      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          if (firstLine) {
            firstLine = false;
            continue;
          }
          const req = JSON.parse(line);
          if (req.op === 'status') {
            proc.stdout.write(JSON.stringify({
              id: req.id,
              ok: true,
              result: { vmid: req.vmid, vmStatus: 'running', running: true, vmName: 'vm-qga', width: 320, height: 240, vdagentConfigured: false, vdagentConnected: false },
            }) + '\n');
          } else if (req.op === 'qga_probe') {
            qgaProbeAttempt += 1;
            if (qgaProbeAttempt === 1) {
              // Hang on 1st cold probe so Human Takeover aborts it
              return;
            }
            proc.stdout.write(JSON.stringify({
              id: req.id,
              ok: true,
              result: { available: true, socketExists: true, osType: 'linux', osVersion: '24.04', isLegacyNt5: false },
            }) + '\n');
          } else if (req.op === 'qga_clipboard_set') {
            proc.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true, mode: 'qga_posix' } }) + '\n');
          }
        }
      });
      return proc;
    },
  });
  const mockRfbC = {
    onResize() {},
    subscribeUpdates() { return () => {}; },
    async ensureConnected(t0) { return { targetId: t0.id, framebuffer: { width: 320, height: 240 }, client: { connected: true } }; },
    async getSessionCapabilities() { return { connected: true, unicodeClipboard: true, width: 320, height: 240 }; },
    async executeActions(_t0, actions) { return { ok: true, executed: actions.length, results: actions.map((a) => ({ kind: a.kind })) }; },
    async releaseAllInputs() { return { ok: true }; },
    async disconnectTarget() {},
    async dispose() {},
  };
  const serviceC = createUuRemoteService({ systemDriver: baseDriver, pveDriver: pveDriverC, rfbDriver: mockRfbC, stateDir: dirC });
  t.after(() => serviceC.dispose());

  await serviceC.launchAction({ action: 'connect', pveHost: 'pve-qga', vmid: 301 });
  const coldTypePromise = serviceC.controlSession({
    sessionId: 'pve:pve-qga:301',
    action: 'type',
    text: '中文冷探测中断',
    observeAfter: false,
  });
  await new Promise((r) => setTimeout(r, 40));
  await serviceC.setTakeover({ sessionId: 'pve:pve-qga:301', active: true, reason: 'Human interrupted QGA probe', source: 'panel' });
  const coldAborted = await coldTypePromise;
  assert.equal(coldAborted.ok, false);
  assert.equal(coldAborted.status, 409);
  assert.equal(coldAborted.code, 'human_takeover_active', 'Aborted cold QGA probe must return 409 human_takeover_active, not unicode_input_unsupported');

  // Release takeover and verify QGA cache was NOT poisoned!
  await serviceC.setTakeover({ sessionId: 'pve:pve-qga:301', active: false, source: 'panel' });
  const retryType = await serviceC.controlSession({
    sessionId: 'pve:pve-qga:301',
    action: 'type',
    text: '中文恢复成功',
    observeAfter: false,
  });
  assert.equal(retryType.ok, true, 'QGA probe must succeed after prior abort (no negative cache poisoning)');
  assert.equal(retryType.results[0].mode, 'qga_clipboard_paste');
  assert.equal(qgaProbeAttempt, 2);

  // Part D: Cross-transport fallback replay guard: RFB action #2 failure must NOT replay batch on QMP!
  const dirD = await makeTempDir(t, 'audit-f3-d-');
  let qmpStepsSent = 0;
  let rfbExecCall = 0;
  const mockPveD = {
    async probeStatus(target) {
      return { vmid: target.vmid, vmStatus: 'running', running: true, vmName: 'vm-replay', width: 320, height: 240, vdagentConfigured: false, vdagentConnected: false };
    },
    async sendQmpSteps(_target, steps) {
      qmpStepsSent += steps.length;
      return { executed: steps.length };
    },
    async releaseAllInputs() { return { ok: true }; },
    async disconnectHost() {},
    async dispose() {},
  };
  const mockRfbD = {
    onResize() {},
    subscribeUpdates() { return () => {}; },
    async ensureConnected(t0) { return { targetId: t0.id, framebuffer: { width: 320, height: 240 }, client: { connected: true } }; },
    async getSessionCapabilities() { return { connected: true, unicodeClipboard: false, width: 320, height: 240 }; },
    async executeActions(_t0, actions) {
      rfbExecCall += 1;
      if (rfbExecCall === 1) {
        return { ok: true, executed: 1, results: [{ kind: actions[0].kind, point: { x: 10, y: 10, normX: 100, normY: 100 } }] };
      }
      // Action #2 fails before sending on RFB
      throw Object.assign(new Error('RFB socket dropped before action #2'), { failedBeforeSending: true });
    },
    async releaseAllInputs() { return { ok: true }; },
    async disconnectTarget() {},
    async dispose() {},
  };
  const serviceD = createUuRemoteService({ systemDriver: baseDriver, pveDriver: mockPveD, rfbDriver: mockRfbD, stateDir: dirD });
  t.after(() => serviceD.dispose());

  await serviceD.launchAction({ action: 'connect', pveHost: 'pve-replay', vmid: 401 });
  const partialFail = await serviceD.controlSession({
    sessionId: 'pve:pve-replay:401',
    actions: [
      { kind: 'click', x: 100, y: 100 },
      { kind: 'click', x: 200, y: 200 },
    ],
    observeAfter: false,
  });
  assert.equal(partialFail.ok, false);
  assert.equal(partialFail.code, 'non_idempotent_transport_failure');
  assert.equal(partialFail.replaySuppressed, true);
  assert.equal(partialFail.executed, 1, 'Must report exact 1 committed action');
  assert.equal(partialFail.results.length, 1);
  assert.equal(qmpStepsSent, 0, 'Must NEVER fall back and replay committed batch on QMP');

  // QGA-assisted paste failure after committed Action #1 must ALSO NEVER replay batch on QMP!
  const dirQgaReplay = await makeTempDir(t, 'audit-f3-qga-replay-');
  let qgaReplayQmpSteps = 0;
  let qgaReplayRfbCalls = 0;
  let qgaReplayClipSet = 0;
  const mockPveQgaReplay = {
    async probeStatus(target) {
      return { vmid: target.vmid, vmStatus: 'running', running: true, vmName: 'vm-qga-replay', width: 320, height: 240, vdagentConfigured: false, vdagentConnected: false };
    },
    async probeQga() { return { available: true, osType: 'linux' }; },
    async qgaClipboardSet(_t, text) { qgaReplayClipSet += 1; return { ok: true, length: text.length }; },
    async sendQmpSteps(_target, steps) { qgaReplayQmpSteps += steps.length; return { executed: steps.length }; },
    async releaseAllInputs() { return { ok: true }; },
    async disconnectHost() {},
    async dispose() {},
  };
  const mockRfbQgaReplay = {
    onResize() {},
    subscribeUpdates() { return () => {}; },
    async ensureConnected(t0) { return { targetId: t0.id, framebuffer: { width: 320, height: 240 }, client: { connected: true } }; },
    async getSessionCapabilities() { return { connected: true, unicodeClipboard: true, width: 320, height: 240 }; },
    async executeActions(_t0, actions) {
      qgaReplayRfbCalls += 1;
      if (qgaReplayRfbCalls === 1) {
        return { ok: true, executed: 1, results: [{ kind: actions[0].kind }] };
      }
      // Paste chord Ctrl+V from tryPveQgaClipboardOrType fails before sending!
      throw Object.assign(new Error('RFB dropped before QGA Ctrl+V paste'), { failedBeforeSending: true });
    },
    async releaseAllInputs() { return { ok: true }; },
    async disconnectTarget() {},
    async dispose() {},
  };
  const serviceQgaReplay = createUuRemoteService({
    systemDriver: baseDriver,
    pveDriver: mockPveQgaReplay,
    rfbDriver: mockRfbQgaReplay,
    stateDir: dirQgaReplay,
  });
  t.after(() => serviceQgaReplay.dispose());
  await serviceQgaReplay.launchAction({ action: 'connect', pveHost: 'pve-qga-replay', vmid: 403 });
  const qgaPasteFail = await serviceQgaReplay.controlSession({
    sessionId: 'pve:pve-qga-replay:403',
    actions: [
      { kind: 'click', x: 100, y: 100 },
      { kind: 'type', text: '中文粘贴断连不重放' },
    ],
    observeAfter: false,
  });
  assert.equal(qgaPasteFail.ok, false);
  assert.equal(qgaPasteFail.code, 'non_idempotent_transport_failure');
  assert.equal(qgaPasteFail.replaySuppressed, true);
  assert.equal(qgaPasteFail.executed, 1, 'Must preserve exact 1 committed action');
  assert.equal(qgaReplayClipSet, 1);
  assert.equal(qgaReplayQmpSteps, 0, 'QGA-assisted paste failure must NEVER replay committed batch on QMP');

  // Contrast: if action #1 itself fails before sending (executed === 0), fallback to QMP IS allowed
  const firstFailRfb = {
    ...mockRfbD,
    async executeActions() {
      throw Object.assign(new Error('RFB connect failed before first action'), { failedBeforeSending: true });
    },
  };
  const dirE = await makeTempDir(t, 'audit-f3-e-');
  const serviceE = createUuRemoteService({ systemDriver: baseDriver, pveDriver: mockPveD, rfbDriver: firstFailRfb, stateDir: dirE });
  t.after(() => serviceE.dispose());
  await serviceE.launchAction({ action: 'connect', pveHost: 'pve-replay', vmid: 402 });
  const fallbackOk = await serviceE.controlSession({
    sessionId: 'pve:pve-replay:402',
    actions: [{ kind: 'click', x: 100, y: 100 }],
    observeAfter: false,
  });
  assert.equal(fallbackOk.ok, true);
  assert.equal(fallbackOk.transport, 'pve-qmp');
  assert.ok(qmpStepsSent > 0, 'Zero-executed pre-send failure must fall back cleanly to QMP');
});

test('v0.4.3 F4: PVE vdagent freshness bypasses 5s status cache and Linux QGA clipboard read propagates tool failure vs empty', async (t) => {
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');

  // Part A: Stale 5s status cache says vdagentConnected=true, but live QMP now has vdagentConnected=false
  const dir = await makeTempDir(t, 'audit-f4-');
  const { driver: baseDriver } = createMockDriverFixture();
  let fakeNow = 1_770_000_000_000;
  let liveVdagentConnected = true;
  let statusCalls = 0;
  let rfbClipCalls = 0;
  let qgaSetCalls = 0;

  const pveDriver = createPveQmpDriver({
    hostPlatform: 'linux',
    workerIdleMs: 0,
    statusCacheTtlMs: 5_000,
    nowFn: () => fakeNow,
    spawnProcess: () => {
      const proc = new EventEmitter();
      proc.pid = 62000;
      proc.killed = false;
      proc.exitCode = null;
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => { proc.killed = true; proc.exitCode = 0; proc.emit('exit', 0, null); };
      let first = true;
      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          if (first) { first = false; continue; }
          const req = JSON.parse(line);
          if (req.op === 'status') {
            statusCalls += 1;
            proc.stdout.write(JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                vmid: req.vmid,
                vmStatus: 'running',
                running: true,
                vmName: 'vm-vd',
                width: 320,
                height: 240,
                vdagentConfigured: true,
                vdagentConnected: liveVdagentConnected,
              },
            }) + '\n');
          } else if (req.op === 'qga_probe') {
            proc.stdout.write(JSON.stringify({
              id: req.id,
              ok: true,
              result: { available: true, socketExists: true, osType: 'linux', osVersion: '24.04', isLegacyNt5: false },
            }) + '\n');
          } else if (req.op === 'qga_clipboard_set') {
            qgaSetCalls += 1;
            proc.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true, mode: 'qga_posix' } }) + '\n');
          }
        }
      });
      return proc;
    },
  });
  const mockRfb = {
    onResize() {},
    subscribeUpdates() { return () => {}; },
    async ensureConnected(t0) { return { targetId: t0.id, framebuffer: { width: 320, height: 240 }, client: { connected: true } }; },
    async getSessionCapabilities() { return { connected: true, unicodeClipboard: true, extendedClipboard: true, width: 320, height: 240 }; },
    async executeActions(_t0, actions) {
      if (actions.some((a) => a.kind === 'clipboard_set')) rfbClipCalls += 1;
      return { ok: true, executed: actions.length, results: actions.map((a) => ({ kind: a.kind })) };
    },
    async disconnectTarget() {},
    async dispose() {},
  };
  const service = createUuRemoteService({ systemDriver: baseDriver, pveDriver, rfbDriver: mockRfb, stateDir: dir, nowFn: () => fakeNow });
  t.after(() => service.dispose());

  // Connect populates 5s status cache with vdagentConnected=true
  await service.launchAction({ action: 'connect', pveHost: 'pve-vd', vmid: 501 });
  assert.equal(statusCalls, 1);

  // 1s later (still inside 5s TTL!), guest spice-vdagent disconnects
  fakeNow += 1_000;
  liveVdagentConnected = false;

  const clipRes = await service.controlSession({
    sessionId: 'pve:pve-vd:501',
    action: 'clipboard_set',
    text: '中文不应丢进黑洞',
    observeAfter: false,
  });
  assert.equal(clipRes.ok, true);
  assert.equal(clipRes.results[0].mode, 'qga_guest_exec', 'Fresh vdagent probe must detect disconnect and route to QGA');
  assert.equal(rfbClipCalls, 0, 'Must NEVER send clipboard_set to QEMU VNC after vdagent disconnected');
  assert.equal(qgaSetCalls, 1);
  assert.ok(statusCalls >= 2, 'Must have bypassed 5s status cache with forceRefresh');

  // Part B: Linux QGA clipboard read shell command must NOT mask tool failures with `| base64`
  assert.doesNotMatch(REMOTE_PYTHON_BRIDGE, /xsel --clipboard --output\)\s*\|\s*base64/);
  assert.match(REMOTE_PYTHON_BRIDGE, /No Linux clipboard tool succeeded/);

  // Execute handle_qga_clipboard_get runtime behavior in Python (tool failure vs genuine empty vs non-empty)
  // AND execute the exact POSIX sh -c snippet if sh is available
  const pyCheck = spawnSync(
    'python',
    [
      '-c',
      `import json, subprocess, sys, shutil, tempfile, os
src = sys.stdin.read()
ns = {}
exec(src.split('for raw_line in sys.stdin:')[0], ns)
real_run = subprocess.run

# 1. Tool/display failure (guest exitcode=1) MUST raise RuntimeError, NOT return empty
def fake_fail(cmd, **kw):
    return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"exitcode": 1, "err-data": "No Linux clipboard tool succeeded"}), stderr="")
ns['subprocess'].run = fake_fail
try:
    ns['handle_qga_clipboard_get']({"vmid": 501, "osType": "linux"})
    raise AssertionError("Expected RuntimeError on exitcode=1")
except RuntimeError as e:
    assert "No Linux clipboard tool succeeded" in str(e), str(e)

# 2. Genuine empty clipboard (guest exitcode=0, out-data="") returns empty textB64
def fake_empty(cmd, **kw):
    return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"exitcode": 0, "out-data": ""}), stderr="")
ns['subprocess'].run = fake_empty
empty_res = ns['handle_qga_clipboard_get']({"vmid": 501, "osType": "linux"})
assert empty_res["textB64"] == "", empty_res

# 3. Real POSIX sh execution check if sh, base64, and mktemp are installed
captured_cmd = []
def capture_cmd(cmd, **kw):
    captured_cmd.extend(cmd)
    return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"exitcode": 0, "out-data": ""}), stderr="")
ns['subprocess'].run = capture_cmd
ns['handle_qga_clipboard_get']({"vmid": 501, "osType": "linux"})
ns['subprocess'].run = real_run
sh_script = captured_cmd[captured_cmd.index('-c') + 1]
if shutil.which('sh') and shutil.which('base64') and shutil.which('mktemp'):
    with tempfile.TemporaryDirectory() as td:
        lf = chr(10)
        # Case A: all tools exit 1 (no display / missing tools) -> sh MUST exit non-zero
        for tool in ('wl-paste', 'xclip', 'xsel'):
            p = os.path.join(td, tool)
            with open(p, 'w', newline=lf) as f: f.write('#!/bin/sh' + lf + 'exit 1' + lf)
            os.chmod(p, 0o755)
        env = dict(os.environ, PATH=td + os.pathsep + os.environ.get('PATH', ''))
        r_fail = real_run(['sh', '-c', sh_script], capture_output=True, text=True, env=env)
        assert r_fail.returncode != 0, f"Expected non-zero on all-tool failure, got {r_fail.returncode}"
        # Case B: xsel succeeds with empty stdout -> sh exits 0 with empty stdout
        with open(os.path.join(td, 'xsel'), 'w', newline=lf) as f: f.write('#!/bin/sh' + lf + 'exit 0' + lf)
        r_empty = real_run(['sh', '-c', sh_script], capture_output=True, text=True, env=env)
        assert r_empty.returncode == 0 and r_empty.stdout.strip() == '', (r_empty.returncode, r_empty.stdout)
        # Case C: xsel outputs UTF-8 text -> sh exits 0 with exact base64
        with open(os.path.join(td, 'xsel'), 'w', newline=lf) as f: f.write('#!/bin/sh' + lf + 'printf "hello-clip"' + lf)
        r_val = real_run(['sh', '-c', sh_script], capture_output=True, text=True, env=env)
        assert r_val.returncode == 0 and r_val.stdout.strip() == 'aGVsbG8tY2xpcA==', (r_val.returncode, r_val.stdout)
print('OK')`,
    ],
    { input: REMOTE_PYTHON_BRIDGE, encoding: 'utf8' },
  );
  if (!pyCheck.error) {
    assert.equal(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);
  }
});

test('v0.4.3 F6: screenshotId uses matched entry geometry despite newer lastObservation and dedupe key includes cropBounds & overlay', async (t) => {
  const dir = await makeTempDir(t, 'audit-f6-');
  // Build 640x400 stage with 20px top/bottom bars -> 640x360 uniform-fill content so different crops have identical pixels!
  const uniformStagePng = buildSyntheticStagePng({
    width: 640,
    height: 400,
    topBar: 20,
    bottomBar: 20,
    fill: [88, 120, 164],
  });
  const { driver: baseDriver, state } = createMockDriverFixture();
  const customDriver = {
    ...baseDriver,
    async captureSessionStage({ hwnd }) {
      const hit = state.sessions.find((s) => s.hwnd === hwnd);
      return {
        pngBuffer: uniformStagePng,
        stageBounds: hit ? { ...hit.canvasBounds } : { x: 3826, y: -633, width: 640, height: 400 },
        outerBounds: hit ? { ...hit.outerBounds } : { x: 3826, y: -723, width: 667, height: 518 },
        cursor: { ...state.cursor },
      };
    },
  };
  const service = createUuRemoteService({ systemDriver: customDriver, stateDir: dir });
  t.after(() => service.dispose());

  // 1. Capture zoomed shot S1 in top-left quadrant (0..500, 0..500 -> cropBounds 0,0,320,180)
  const shot1 = await service.controlSession({
    sessionId: 'uu:24780134',
    action: 'screenshot',
    zoom: { x: 0, y: 0, width: 500, height: 500 },
    dedupeUnchanged: true,
  });
  assert.equal(shot1.ok, true);
  assert.equal(shot1.deduped, undefined);
  assert.deepEqual(shot1.cropBounds, { x: 0, y: 0, width: 320, height: 180 });

  // 2. Capture zoomed shot S2 in bottom-right quadrant (500..1000, 500..1000 -> cropBounds 320,180,320,180)
  // Pixels are IDENTICAL solid [88,120,164] so frameHash matches shot1, yet cropBounds differs!
  const shot2 = await service.controlSession({
    sessionId: 'uu:24780134',
    action: 'screenshot',
    zoom: { x: 500, y: 500, width: 500, height: 500 },
    dedupeUnchanged: true,
  });
  assert.equal(shot2.ok, true);
  assert.equal(shot2.frameHash, shot1.frameHash, 'Synthetic solid regions intentionally produce identical PNG frameHash');
  assert.equal(shot2.deduped, undefined, 'Different cropBounds must NEVER collide as unchanged:true');
  assert.ok(shot2.imageBase64, 'Fresh imageBase64 must be returned when cropBounds changed');

  // 3. Same crop as shot2 with overlay="grid" must NOT dedupe against overlay="none"
  const shot3 = await service.controlSession({
    sessionId: 'uu:24780134',
    action: 'screenshot',
    zoom: { x: 500, y: 500, width: 500, height: 500 },
    overlay: 'grid',
    dedupeUnchanged: true,
  });
  assert.equal(shot3.ok, true);
  assert.equal(shot3.deduped, undefined);
  assert.ok(shot3.imageBase64);

  // 4. Repeat exact same crop + overlay="grid" -> DOES dedupe
  const shot4 = await service.controlSession({
    sessionId: 'uu:24780134',
    action: 'screenshot',
    zoom: { x: 500, y: 500, width: 500, height: 500 },
    overlay: 'grid',
    dedupeUnchanged: true,
  });
  assert.equal(shot4.ok, true);
  assert.equal(shot4.unchanged, true);
  assert.equal(shot4.deduped, true);

  // 5. Overwrite lastObservation with a full-screen shot (cropBounds: null)
  const fullShot = await service.controlSession({
    sessionId: 'uu:24780134',
    action: 'screenshot',
  });
  assert.equal(fullShot.cropBounds, null);

  // 6. Click using shot1's screenshotId + zoomRelative:true MUST use shot1.cropBounds (0,0,320,180), NOT fullShot!
  const clickOnS1 = await service.controlSession({
    sessionId: 'uu:24780134',
    screenshotId: shot1.screenshotId,
    action: 'click',
    zoomRelative: true,
    x: 500,
    y: 500,
    observeAfter: false,
  });
  assert.equal(clickOnS1.ok, true);
  // Center of (0, 0, 320, 180) is ~(160, 90), NOT ~(320, 180)
  assert.ok(Math.abs(clickOnS1.lastPoint.x - 160) <= 1, `Expected x near 160 from shot1 cropBounds, got ${clickOnS1.lastPoint.x}`);
  assert.ok(Math.abs(clickOnS1.lastPoint.y - 90) <= 1, `Expected y near 90 from shot1 cropBounds, got ${clickOnS1.lastPoint.y}`);

  // 7. Click using shot2's screenshotId + coordinateMode='image_pixels' MUST map into shot2.cropBounds (320,180,320,180)
  const clickOnS2 = await service.controlSession({
    sessionId: 'uu:24780134',
    screenshotId: shot2.screenshotId,
    action: 'click',
    coordinateMode: 'image_pixels',
    x: 0,
    y: 0,
    observeAfter: false,
  });
  assert.equal(clickOnS2.ok, true);
  assert.equal(clickOnS2.lastPoint.x, 320, 'image_pixels (0,0) on shot2 must map to shot2.cropBounds.x=320');
  assert.equal(clickOnS2.lastPoint.y, 180, 'image_pixels (0,0) on shot2 must map to shot2.cropBounds.y=180');

  // 8. Same-size window move on desktop (x: 3826 -> 4126, size unchanged) MUST invalidate old screenshotId
  //    even WITHOUT manual invalidateTopologyCache(), proving warm topology cache is bypassed for screenshotId checks.
  state.sessions[0].canvasBounds = { x: 4126, y: -633, width: 640, height: 400 };
  const movedMismatch = await service.controlSession({
    sessionId: 'uu:24780134',
    screenshotId: shot1.screenshotId,
    action: 'click',
    x: 500,
    y: 500,
    observeAfter: false,
  });
  assert.equal(movedMismatch.ok, false);
  assert.equal(movedMismatch.status, 409);
  assert.equal(movedMismatch.code, 'capture_geometry_mismatch', 'Same-size desktop origin move must fail closed');

  // 9. Trimmed contentRect offset (y=20 inside 640x400 framebuffer) injects exact framebuffer y=20 on BOTH RFB and QMP!
  const { EventEmitter } = await import('node:events');
  const rfbPointerEvents = [];
  const rfbTrimDriver = createRfbDriver({
    heartbeatIntervalMs: 0,
    initialFrameTimeoutMs: 50,
    connectFn: async () => {
      const client = new EventEmitter();
      client.width = 640;
      client.height = 400;
      client.connected = true;
      client.pixelFormat = RFB_PIXEL_FORMATS.bgrx;
      client.colorMap = [];
      client.supports = { qemuExtendedKeyEvent: true, unicodeClipboard: false, continuousUpdates: false };
      client.requestUpdate = () => {};
      client.destroy = () => { client.connected = false; };
      client.pointerEvent = (x, y, mask) => { rfbPointerEvents.push({ x, y, mask }); };
      client.keyEvent = () => {};
      client.qemuKeyEvent = () => {};
      setTimeout(() => client.emit('update', { rects: [] }), 5);
      return client;
    },
  });
  t.after(() => rfbTrimDriver.dispose());
  await rfbTrimDriver.executeActions('vnc:10.0.0.9:5900', [{ kind: 'move', x: 0, y: 0 }], {
    coordinateMode: 'normalized_1000',
    lastObservation: {
      stageBounds: { x: 0, y: 0, width: 640, height: 400 },
      contentRect: { x: 10, y: 20, width: 620, height: 360 },
      logicalSize: { width: 620, height: 360 },
    },
  });
  assert.equal(rfbPointerEvents.length, 1);
  assert.equal(rfbPointerEvents[0].x, 10, 'RFB pointer must add trimmed contentRect.x offset');
  assert.equal(rfbPointerEvents[0].y, 20, 'RFB pointer must add trimmed contentRect.y offset');

  const qmpMapped = mapPointToQmpAbs({
    x: 0,
    y: 0,
    coordinateMode: 'normalized_1000',
    screenSize: { width: 620, height: 360 },
    lastObservation: {
      stageBounds: { x: 0, y: 0, width: 640, height: 400 },
      contentRect: { x: 10, y: 20, width: 620, height: 360 },
      logicalSize: { width: 620, height: 360 },
    },
  });
  assert.equal(qmpMapped.absX, Math.round((10 / 639) * 32767), 'QMP absX must map trimmed contentRect.x into full framebuffer');
  assert.equal(qmpMapped.absY, Math.round((20 / 399) * 32767), 'QMP absY must map trimmed contentRect.y into full framebuffer');
});

test('v0.4.3 F5 + F7: sendBinary()===false backpressure preserves dirty-rect/PNG baseline, pause suppresses in-flight capture, and panel epoch/session guards async decode', async (t) => {
  const vm = await import('node:vm');

  // Part A: Dirty-rect stream where sendBinary() ALWAYS returns false (socket backpressure) stays in dirty-rect mode
  const dirA = await makeTempDir(t, 'audit-f5-dirty-');
  const { driver: baseDriver } = createMockDriverFixture();
  let fakeNow = 1_775_000_000_000;
  let dirtyListener = null;
  let keyframeCalls = 0;
  let observeCalls = 0;
  const rgbaFull = Buffer.alloc(64 * 64 * 4, 0x55);
  const rgbaPatch = Buffer.alloc(16 * 16 * 4, 0xaa);

  const rfbMock = {
    onResize() {},
    setVncPassword() {},
    clearVncPassword() {},
    subscribeUpdates(_sid, fn) {
      dirtyListener = fn;
      return () => { if (dirtyListener === fn) dirtyListener = null; };
    },
    async ensureConnected(target) {
      return { targetId: target.id, framebuffer: { width: 64, height: 64 }, client: { connected: true, name: 'BP-VNC' } };
    },
    async getSessionCapabilities() {
      return { connected: true, unicodeClipboard: false, width: 64, height: 64, name: 'BP-VNC' };
    },
    async buildKeyframePacket() {
      keyframeCalls += 1;
      return {
        packet: packDirtyRectFrame({
          frameSeq: 0,
          fbWidth: 64,
          fbHeight: 64,
          keyFrame: true,
          rects: [{ x: 0, y: 0, width: 64, height: 64, rgba: rgbaFull }],
        }),
        width: 64,
        height: 64,
      };
    },
    buildCoalescedBoundsPacket(_t, bounds) {
      return packDirtyRectFrame({
        frameSeq: 0,
        fbWidth: 64,
        fbHeight: 64,
        keyFrame: false,
        rects: [{ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, rgba: rgbaPatch }],
      });
    },
    async captureRgba() {
      observeCalls += 1;
      return { width: 64, height: 64, data: new Uint8Array(rgbaFull), image: { width: 64, height: 64, data: new Uint8Array(rgbaFull) }, frameSeq: 1, stageBounds: { x: 0, y: 0, width: 64, height: 64 } };
    },
    async disconnectTarget() {},
    async dispose() {},
  };

  const uuServiceA = createUuRemoteService({ systemDriver: baseDriver, rfbDriver: rfbMock, stateDir: dirA, nowFn: () => fakeNow });
  const previewA = createUuPreviewService({ uuService: uuServiceA, nowFn: () => fakeNow });
  t.after(async () => {
    await previewA.dispose();
    await uuServiceA.dispose();
  });

  const conn = await previewA.performAction({ action: 'connectVnc', vncHost: '10.10.0.1', vncPort: 5901, label: 'BP-1' });
  const conn2 = await previewA.performAction({ action: 'connectVnc', vncHost: '10.10.0.2', vncPort: 5902, label: 'BP-2' });

  const sentPackets = [];
  const sentTexts = [];
  let onTextCb = null;
  let closeCb = null;

  const openInfo = await previewA.openPanelStream(
    'screen',
    { sessionId: conn.sessionId, fps: 20 },
    {
      bufferedAmount: () => 0,
      sendBinary(buf) {
        sentPackets.push(Buffer.from(buf));
        return false; // Simulate normal Kiki Host socket backpressure (> 16 KiB)
      },
      sendText(txt) { sentTexts.push(JSON.parse(txt)); },
      onText(fn) { onTextCb = fn; },
      onClose(fn) { closeCb = fn; },
    },
    {},
  );
  assert.equal(openInfo.streamEpoch, 0);

  const dl1 = Date.now() + 800;
  while (sentPackets.length < 1 && Date.now() < dl1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(sentPackets.length, 1, 'Keyframe must be sent once despite sendBinary()===false');
  assert.equal(sentPackets[0][0], DIRTY_FRAME_MAGIC, 'Must stay in 0x02 dirty-rect mode and NOT fall back to PNG');
  assert.equal(observeCalls, 0, 'Must NOT fall through to observeSession PNG capture');
  const kfUnpacked = unpackDirtyRectFrame(sentPackets[0]);
  assert.equal(kfUnpacked.keyFrame, true);
  assert.equal(kfUnpacked.streamEpoch, 0);

  // Advance past backoff window and fire dirty rect update -> must emit incremental delta (keyFrame=false), NOT a second keyframe!
  fakeNow += 200;
  dirtyListener?.({
    targetId: conn.sessionId,
    frameSeq: 2,
    width: 64,
    height: 64,
    rects: [{ x: 0, y: 0, width: 16, height: 16, rgba: rgbaPatch }],
    dirtyBounds: { x: 0, y: 0, width: 16, height: 16 },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sentPackets.length, 2, 'Incremental dirty-rect delta must emit');
  const deltaUnpacked = unpackDirtyRectFrame(sentPackets[1]);
  assert.equal(deltaUnpacked.keyFrame, false, 'sendBinary()===false must preserve dirty-rect baseline');
  assert.equal(deltaUnpacked.frameSeq, kfUnpacked.frameSeq + 1);
  assert.equal(keyframeCalls, 1);

  // Switch session in-place with streamEpoch=1 -> emitted sessionSwitched + next keyframe carries epoch 1
  onTextCb?.(JSON.stringify({ type: 'selectSession', sessionId: conn2.sessionId, streamEpoch: 1 }));
  const dl2 = Date.now() + 800;
  while (sentPackets.length < 3 && Date.now() < dl2) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(sentTexts.some((m) => m.type === 'sessionSwitched' && m.sessionId === conn2.sessionId && m.streamEpoch === 1));
  const kfB = unpackDirtyRectFrame(sentPackets[2]);
  assert.equal(kfB.keyFrame, true);
  assert.equal(kfB.streamEpoch, 1, 'Switched session frame must carry updated streamEpoch=1');

  // Resize while paused must NOT emit a keyframe until stream is resumed!
  onTextCb?.(JSON.stringify({ type: 'configure', paused: true }));
  const packetsBeforePausedResize = sentPackets.length;
  dirtyListener?.({ targetId: conn2.sessionId, resized: true, width: 128, height: 96 });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(sentPackets.length, packetsBeforePausedResize, 'Resize while paused must NOT emit keyframe until resume');
  onTextCb?.(JSON.stringify({ type: 'configure', paused: false }));
  const dlResume = Date.now() + 800;
  while (sentPackets.length <= packetsBeforePausedResize && Date.now() < dlResume) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(sentPackets.length > packetsBeforePausedResize, 'Resuming stream must flush pending resize keyframe');
  closeCb?.();

  // Part B: PNG stream with sendBinary()===false advances lastSentFrameHash (no duplicate spam) AND pause mid-capture suppresses emission
  const dirB = await makeTempDir(t, 'audit-f5-png-');
  const pngPackets = [];
  let pauseOnText = null;
  let pauseClose = null;
  let captureGateResolve = null;
  let captureCount = 0;

  const slowCaptureDriver = {
    ...baseDriver,
    async captureSessionStage(args) {
      captureCount += 1;
      if (captureCount === 2) {
        await new Promise((resolve) => { captureGateResolve = resolve; });
      }
      return baseDriver.captureSessionStage(args);
    },
  };
  const uuServiceB = createUuRemoteService({ systemDriver: slowCaptureDriver, stateDir: dirB, nowFn: () => fakeNow });
  const previewB = createUuPreviewService({ uuService: uuServiceB, nowFn: () => fakeNow });
  t.after(async () => {
    await previewB.dispose();
    await uuServiceB.dispose();
  });

  await previewB.openPanelStream(
    'screen',
    { sessionId: 'uu:24780134', fps: 20, protocol: 'uu-png-stream-v1' },
    {
      bufferedAmount: () => 0,
      sendBinary(buf) {
        pngPackets.push(Buffer.from(buf));
        return false; // Backpressure on > 16 KiB PNG
      },
      sendText() {},
      onText(fn) { pauseOnText = fn; },
      onClose(fn) { pauseClose = fn; },
    },
    {},
  );

  // Wait for 1st PNG frame
  const dlPng = Date.now() + 800;
  while (pngPackets.length < 1 && Date.now() < dlPng) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(pngPackets.length, 1);
  assert.equal(pngPackets[0][3], 0, 'PNG header byte 3 carries streamEpoch=0');

  // Wait for 2nd capture to enter flight, then pause stream before it resolves
  const dlCap2 = Date.now() + 800;
  while (!captureGateResolve && Date.now() < dlCap2) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(captureGateResolve, 'Second capture should be in flight');
  pauseOnText?.(JSON.stringify({ type: 'configure', paused: true }));
  captureGateResolve();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(pngPackets.length, 1, 'Paused stream must NOT emit a frame after async capture completes, and identical hash must not re-send');
  pauseClose?.();

  // Part C: Panel async decode (createImageBitmap) + epoch guard verified directly against panel.html code
  const panelHtml = await readFile(path.join(PLUGIN_ROOT, 'panel.html'), 'utf8');
  assert.match(panelHtml, /function captureFrameGuard\(/);
  assert.match(panelHtml, /function isFrameGuardCurrent\(/);

  // Execute panel.html's exact guard + paintPngBytes logic in a sandboxed VM with deferred createImageBitmap
  const scriptMatch = panelHtml.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, 'panel.html must contain inline script');
  const scriptText = scriptMatch[1];
  const guardStart = scriptText.indexOf('function captureFrameGuard(');
  const guardEnd = scriptText.indexOf('async function inflateZlibBytes(');
  assert.ok(guardStart > 0 && guardEnd > guardStart);
  const paintSnippet = scriptText.slice(guardStart, guardEnd);

  const draws = [];
  const closedBmps = [];
  const pendingBitmaps = [];
  const mockState = { streamGen: 1, streamEpoch: 0, paintSeq: 0, lastPngPaintSeq: 0, selectedSessionId: 'vnc:a:5901' };
  const sandbox = {
    state: mockState,
    currentSession: () => ({ id: mockState.selectedSessionId }),
    el: { screenCanvas: { width: 0, height: 0 } },
    ctx: {
      drawImage(bmp) { draws.push(bmp.tag); },
    },
    magnifier: { refresh() {} },
    recordFps() {},
    Blob: class { constructor(parts) { this.parts = parts; } },
    createImageBitmap: (blob) => new Promise((resolve) => {
      const tag = Buffer.from(blob.parts[0]).toString('utf8');
      pendingBitmaps.push(() => resolve({ width: 100, height: 80, tag, close() { closedBmps.push(tag); } }));
    }),
  };
  vm.runInNewContext(
    `${paintSnippet}; this.captureFrameGuard = captureFrameGuard; this.paintPngBytes = paintPngBytes;`,
    sandbox,
  );

  // Start decoding Session A frame (epoch 0)
  const guardA = sandbox.captureFrameGuard('vnc:a:5901');
  const paintA = sandbox.paintPngBytes(Buffer.from('FRAME_A'), guardA);
  // Switch session to B (epoch 1) BEFORE Session A's createImageBitmap resolves!
  mockState.selectedSessionId = 'vnc:b:5902';
  mockState.streamEpoch = 1;
  mockState.paintSeq += 1;
  // Start decoding Session B frame (epoch 1)
  const guardB = sandbox.captureFrameGuard('vnc:b:5902');
  const paintB = sandbox.paintPngBytes(Buffer.from('FRAME_B'), guardB);

  // Resolve Session B first, then stale Session A
  pendingBitmaps[1]();
  pendingBitmaps[0]();
  const [resA, resB] = await Promise.all([paintA, paintB]);
  assert.equal(resA, false, 'Stale Session A frame must be discarded after async createImageBitmap');
  assert.equal(resB, true, 'Current Session B frame must paint');
  assert.deepEqual(draws, ['FRAME_B'], 'Session A must NEVER paint onto Session B canvas');
  assert.ok(closedBmps.includes('FRAME_A') && closedBmps.includes('FRAME_B'), 'All ImageBitmaps must be closed');

  // Same-epoch PNG-vs-dirty-rect ordering: slow PNG starts, newer dirty-rect advances paintSeq -> slow PNG MUST NOT overwrite dirty-rect!
  const guardSlowPng = sandbox.captureFrameGuard('vnc:b:5902');
  const paintSlowPng = sandbox.paintPngBytes(Buffer.from('SLOW_FALLBACK_PNG'), guardSlowPng);
  // Newer dirty-rect frame arrives on same session & epoch and advances state.paintSeq
  mockState.paintSeq += 1;
  pendingBitmaps[2]();
  const slowPngRes = await paintSlowPng;
  assert.equal(slowPngRes, false, 'Slow PNG decode must be discarded once a newer dirty-rect frame advances paintSeq');
  assert.deepEqual(draws, ['FRAME_B'], 'Slow fallback PNG must NEVER overwrite newer dirty-rect frame');
});

test('v0.4.3 P2: CUA provider bridge returns 400 JSON on malformed URL and clean HTTP 413 JSON with Connection: close on >1 MiB body', async (t) => {
  const http = await import('node:http');
  const net = await import('node:net');

  const dir = await makeTempDir(t, 'audit-p2-bridge-');
  const busDir = path.join(dir, 'bus');
  const { driver } = createMockDriverFixture();
  const uuService = createUuRemoteService({ systemDriver: driver, stateDir: dir });
  const bridge = createCuaProviderBridge({
    uuService,
    env: { KIKI_CUA_BUS_DIR: busDir },
    heartbeatMs: 0,
  });
  t.after(async () => {
    await bridge.stop();
    await uuService.dispose();
  });

  const leaseInfo = await bridge.start({});
  const lease = JSON.parse(await readFile(leaseInfo.leasePath, 'utf8'));
  const port = Number(new URL(lease.endpoint).port);

  // 1. Malformed / non-origin-form URL returns structured 400 JSON without unhandled exception
  const rawBadUrlResp = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        `GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${lease.authToken}\r\nConnection: close\r\n\r\n`,
      );
    });
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
  });
  assert.match(rawBadUrlResp, /^HTTP\/1\.1 400 /);
  const badUrlJson = JSON.parse(rawBadUrlResp.split('\r\n\r\n')[1]);
  assert.equal(badUrlJson.ok, false);
  assert.equal(badUrlJson.code, 'bad_request');

  // 2. Oversized (> 1 MiB) POST body returns clean HTTP 413 JSON with Connection: close
  const oversizedBody = JSON.stringify({ targetId: 'uu:24780134', padding: 'x'.repeat(1_200_000) });
  const res413 = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/observe',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${lease.authToken}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(oversizedBody),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
        });
      },
    );
    req.on('error', (err) => {
      // On Windows loopback, if server sends 413 + Connection: close while client still flushes, wait for response
      if (!req.res) reject(err);
    });
    req.end(oversizedBody);
  });
  assert.equal(res413.statusCode, 413);
  assert.equal(String(res413.headers.connection || '').toLowerCase(), 'close');
  assert.equal(res413.body.ok, false);
  assert.equal(res413.body.code, 'payload_too_large');

  // 3. POST /v1/act with missing or empty actions returns structured 400 JSON (not 500)
  for (const badBody of [{ targetId: 'uu:24780134' }, { targetId: 'uu:24780134', actions: [] }]) {
    const badActRes = await fetch(`${lease.endpoint}/v1/act`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${lease.authToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(badBody),
    });
    assert.equal(badActRes.status, 400);
    const badActJson = await badActRes.json();
    assert.equal(badActJson.ok, false);
    assert.equal(badActJson.code, 'bad_request');
  }

  // 4. Bridge remains healthy after malformed URL, 400, & 413 errors
  const healthRes = await fetch(`${lease.endpoint}/v1/health`, {
    headers: { Authorization: `Bearer ${lease.authToken}` },
  });
  assert.equal(healthRes.status, 200);
  assert.equal((await healthRes.json()).ok, true);
});

test('E5 cold toolContext: suppresses routine session inventory, preserves minimal takeover alert, and withdraws on release', async (t) => {
  const dir = await makeTempDir(t, 'uu-e5-cold-');
  const { driver } = createMockDriverFixture();
  const uuService = createUuRemoteService({ systemDriver: driver, stateDir: dir });
  const previewService = createUuPreviewService({ uuService });
  t.after(() => previewService.dispose());
  const slots = createUuSlotHandlers(previewService);

  assert.deepEqual(await slots['E5:prompt-context']({ toolContext: 'cold' }, {}), { sections: [] });

  await uuService.manageSessions({ action: 'select', sessionId: 'uu:24780555' }, {});
  assert.deepEqual(await slots['E5:prompt-context']({ toolContext: 'cold' }, {}), { sections: [] });

  await uuService.setTakeover({ sessionId: 'uu:24780134', active: true, source: 'panel', reason: 'Manual review' }, {});
  const warned = await slots['E5:prompt-context']({ toolContext: 'cold' }, {});
  assert.equal(warned.sections.length, 1);
  assert.equal(warned.sections[0].id, 'uu-remote-sessions');
  assert.equal(warned.sections[0].title, 'UU Remote sessions');
  assert.match(warned.sections[0].content, /Human Takeover is ACTIVE on Remote Mac Studio \(id=uu:24780134, takeover=human\)/);
  assert.doesNotMatch(warned.sections[0].content, /uu:24780555/);
  assert.doesNotMatch(warned.sections[0].content, /640x400|1280x710/);
  assert.doesNotMatch(warned.sections[0].content, /Remote desktop sessions/);

  await uuService.setTakeover({ sessionId: 'uu:24780134', active: false, source: 'panel' }, {});
  assert.deepEqual(await slots['E5:prompt-context']({ toolContext: 'cold' }, {}), { sections: [] });
});

test('E5 active, omitted, and unknown toolContext: preserves full session inventory', async (t) => {
  const dir = await makeTempDir(t, 'uu-e5-active-');
  const { driver } = createMockDriverFixture();
  const uuService = createUuRemoteService({ systemDriver: driver, stateDir: dir });
  const previewService = createUuPreviewService({ uuService });
  t.after(() => previewService.dispose());
  const slots = createUuSlotHandlers(previewService);

  const baseline = await slots['E5:prompt-context']({}, {});
  const activeRes = await slots['E5:prompt-context']({ toolContext: 'active' }, {});
  const undefinedRes = await slots['E5:prompt-context']({ toolContext: undefined }, {});
  const unknownRes = await slots['E5:prompt-context']({ toolContext: 'warm' }, {});

  assert.equal(baseline.sections.length, 1);
  assert.equal(baseline.sections[0].id, 'uu-remote-sessions');
  assert.equal(baseline.sections[0].title, 'UU Remote sessions');
  assert.match(baseline.sections[0].content, /Remote desktop sessions \(2\):/);
  assert.match(baseline.sections[0].content, /Remote Mac Studio \(id=uu:24780134, uu-win32, active, 640x400, selected\)/);
  assert.match(baseline.sections[0].content, /Office Workstation \(id=uu:24780555, uu-win32, offscreen, 1280x710\)/);
  assert.deepEqual(activeRes, baseline);
  assert.deepEqual(undefinedRes, baseline);
  assert.deepEqual(unknownRes, baseline);
});

test('E5 probe failure propagates error instead of returning authoritative empty sections', async (t) => {
  const failingPeekSlots = createUuSlotHandlers({
    async peekState() {
      throw new Error('transient win32 probe failure');
    },
  });
  await assert.rejects(
    () => failingPeekSlots['E5:prompt-context']({ toolContext: 'active' }, {}),
    /transient win32 probe failure/,
  );
  await assert.rejects(
    () => failingPeekSlots['E5:prompt-context']({ toolContext: 'cold' }, {}),
    /transient win32 probe failure/,
  );

  const failingListSlots = createUuSlotHandlers({
    async listState() {
      throw new Error('listState probe failure');
    },
  });
  await assert.rejects(
    () => failingListSlots['E5:prompt-context']({}, {}),
    /listState probe failure/,
  );

  const dir = await makeTempDir(t, 'uu-e5-probe-err-');
  const { driver } = createMockDriverFixture();
  const origInspect = driver.inspectTopology.bind(driver);
  let failProbe = true;
  driver.inspectTopology = async (...args) => {
    if (failProbe) throw new Error('worker pipe broken');
    return origInspect(...args);
  };
  const uuService = createUuRemoteService({ systemDriver: driver, stateDir: dir });
  const previewService = createUuPreviewService({ uuService });
  t.after(() => previewService.dispose());
  const slots = createUuSlotHandlers(previewService);

  await assert.rejects(
    () => slots['E5:prompt-context']({ toolContext: 'active' }, {}),
    /worker pipe broken/,
  );

  failProbe = false;
  const recovered = await slots['E5:prompt-context']({ toolContext: 'active' }, {});
  assert.equal(recovered.sections.length, 1);
  assert.match(recovered.sections[0].content, /uu:24780134/);
});
