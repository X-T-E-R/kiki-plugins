import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import {
  activate,
  deactivate,
  definitions,
  errorPulseReportTool,
  errorPulseServiceForTests,
  handlePanelRequest,
  register,
} from '../entry.mjs';
import { buildErrorSignature, redactSecrets } from '../lib/signature.mjs';
import {
  MAX_SIGNATURES,
  SOFT_MAX_INDEX_BYTES,
  createEmptyIndex,
  pruneIndex,
  recordErrorSignatureInIndex,
  trimIndexUnderByteCap,
  writeIndexAtomic,
} from '../lib/store.mjs';

const pluginRoot = path.dirname(import.meta.dirname);
const repoRoot = path.resolve(pluginRoot, '..', '..');
const tmpBaseDir = path.join(repoRoot, '.tmp', 'error-pulse-suite');

async function withTempHome(fn) {
  await mkdir(tmpBaseDir, { recursive: true });
  const homeDir = await mkdtemp(path.join(tmpBaseDir, 'home-'));
  try {
    return await fn(homeDir);
  } finally {
    await rm(homeDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
}

function loopToolCall(toolCallId, name, args, time, extra = {}) {
  return JSON.stringify({
    type: 'context.append_loop_event',
    time,
    event: {
      type: 'tool.call',
      toolCallId,
      name,
      args,
      ...extra,
    },
  });
}

function loopToolResult(toolCallId, { output, isError = false, exitCode } = {}, time, extra = {}) {
  return JSON.stringify({
    type: 'context.append_loop_event',
    time,
    event: {
      type: 'tool.result',
      toolCallId,
      ...extra,
      result: {
        output,
        ...(isError ? { isError: true } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      },
    },
  });
}

test('manifest, sync-manifest, registration, icon budget, and zero-emoji panel contract', async () => {
  const manifestRaw = await readFile(path.join(pluginRoot, 'kimi.plugin.json'), 'utf8');
  const manifest = JSON.parse(manifestRaw);

  assert.equal(manifest.name, 'kiki-error-pulse');
  assert.equal(manifest['x-kiki'].activation, 'app');
  assert.equal(manifest['x-kiki'].engines.kiki, '>=0.4.1');
  assert.deepStrictEqual(manifest['x-kiki'].permissions, { fs: 'outside', uiPanel: true });
  assert.deepStrictEqual(manifest['x-kiki'].tools, definitions);

  const panel = manifest['x-kiki'].panels?.[0];
  assert.deepStrictEqual(panel, {
    schemaVersion: 1,
    id: 'pulse',
    label: '报错雷达',
    slot: 'workspace',
    path: './panel.html',
  });

  const props = manifest['x-kiki'].settings.schema.properties;
  assert.equal(props.autoScanEnabled.default, true);
  assert.equal(props.scanIntervalMinutes.type, 'number');
  assert.equal(props.scanIntervalMinutes.default, 30);
  assert.equal(props.maxScanMegabytesPerTick.type, 'number');
  assert.equal(props.maxScanMegabytesPerTick.default, 16);

  const syncCheck = spawnSync(
    process.execPath,
    [path.join(pluginRoot, 'scripts', 'sync-manifest.mjs'), '--check'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.equal(syncCheck.status, 0, syncCheck.stderr || syncCheck.stdout);

  const iconStat = await stat(path.join(pluginRoot, 'icon.svg'));
  assert.ok(iconStat.size > 0 && iconStat.size <= 4096, `icon.svg size ${iconStat.size} exceeds 4 KB`);

  const skillText = await readFile(path.join(pluginRoot, 'skills', 'error-pulse', 'SKILL.md'), 'utf8');
  assert.ok(skillText.includes('error_pulse_report'));

  const panelHtml = await readFile(path.join(pluginRoot, 'panel.html'), 'utf8');
  assert.equal(/\p{Extended_Pictographic}/u.test(panelHtml), false, 'panel.html must contain zero Emoji');
  assert.match(panelHtml, /--bg:\s*var\(--color-canvas,\s*#f6f4ef\)/);
  assert.match(panelHtml, /--accent:\s*var\(--color-accent,\s*#2c5e4f\)/);
  assert.match(panelHtml, /safeStorage/);
  assert.match(panelHtml, /execCommand\('copy'\)/);
  assert.match(panelHtml, /session\.sendMessage/);
  assert.match(panelHtml, /ArrowDown/);

  const registered = [];
  register({
    registerTool(def, fn) {
      registered.push({ def, fn });
    },
  });
  assert.equal(registered.length, 1);
  assert.deepStrictEqual(registered[0].def, errorPulseReportTool);
  assert.equal(typeof registered[0].fn, 'function');
});

test('activate never blocks or scans synchronously on cold start and cleans up on deactivate', async () => {
  await withTempHome(async (kikiHome) => {
    const sessionDir = path.join(kikiHome, 'sessions', 'ws_alpha', 'session_cold', 'agents', 'main');
    await mkdir(sessionDir, { recursive: true });
    const now = Date.now();
    await writeFile(
      path.join(sessionDir, 'wire.jsonl'),
      `${loopToolCall('c1', 'Read', { path: 'missing.txt' }, now)}\n${loopToolResult(
        'c1',
        { output: '<system>ERROR: Tool execution failed.</system>\nENOENT: missing.txt', isError: true },
        now + 5,
      )}\n`,
      'utf8',
    );

    const svc = errorPulseServiceForTests({
      kikiHome,
      startupDelayMs: 40,
      intervalMs: 10_000,
    });

    try {
      const t0 = performance.now();
      const act = await svc.activate({
        dataDir: path.join(kikiHome, 'plugins', 'data', 'kiki-error-pulse'),
        settings: { autoScanEnabled: true, scanIntervalMinutes: 30, maxScanMegabytesPerTick: 16 },
      });
      const elapsedMs = performance.now() - t0;

      assert.equal(act.ok, true);
      assert.ok(elapsedMs < 200, `activate took ${elapsedMs}ms`);

      // Immediately after activate(), cold summary must show indexed=false (zero synchronous disk scan).
      const beforeTimer = await svc.executeTool({ action: 'summary' });
      assert.equal(beforeTimer.indexed, false);
      assert.equal(beforeTimer.totals.calls, 0);

      // Wait for delayed startup scan to fire and persist index.
      let afterTimer = beforeTimer;
      const deadline = Date.now() + 2000;
      while (!afterTimer.indexed && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        afterTimer = await svc.executeTool({ action: 'summary' });
      }
      assert.equal(afterTimer.indexed, true);
      assert.equal(afterTimer.totals.calls, 1);
      assert.equal(afterTimer.totals.errors, 1);
    } finally {
      await svc.deactivate();
    }
  });
});

test('incremental byte cursor, O(1) unchanged skip, Bash exit extraction, streaks, lifecycle errors, and secret redaction', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.now();
    const mainSessionDir = path.join(kikiHome, 'sessions', 'bucket_1', 'session_01');
    const mainAgentDir = path.join(mainSessionDir, 'agents', 'main');
    const subAgentDir = path.join(mainSessionDir, 'agents', 'agent-2');
    await mkdir(mainAgentDir, { recursive: true });
    await mkdir(subAgentDir, { recursive: true });

    await writeFile(
      path.join(mainSessionDir, 'state.json'),
      JSON.stringify({ id: 'session_01', cwd: 'D:/work/acme-service' }),
      'utf8',
    );

    const fakeOpenAiKey = 'sk-proj_AbCdEfGhIjKlMnOpQr12345';
    const fakeGhToken = 'ghp_1234567890abcdefghijklmnop';
    const fakePat = 'github_pat_11AABBCCDDEE_secretvalue999';
    const fakeMdp = 'mdp_live_secret_token_987654321';
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

    const mainLines = [
      // Unrelated streaming text delta (should be skipped by substring pre-filter without JSON.parse)
      JSON.stringify({ type: 'context.append_loop_event', time: now - 5000, event: { type: 'content.part', part: { type: 'text', text: 'hello world' } } }),
      // Bash streak of 3 consecutive failures
      loopToolCall('b1', 'Bash', { command: `curl -H "Authorization: Bearer ${fakeJwt}" https://example.test` }, now - 4000),
      loopToolResult(
        'b1',
        {
          isError: true,
          output: `<system>ERROR: Tool execution failed.</system>\n$ echo running\nError: request denied with key ${fakeOpenAiKey} at D:/work/acme-service/src/client.mjs:44 (id 550e8400-e29b-41d4-a716-446655440000, addr 0x7ffee3b2a0, ts 1763290001234)\ndone echo\nExit code: 28\n<tool-result-appendix><system-reminder>ignore Error here</system-reminder></tool-result-appendix>`,
        },
        now - 3900,
      ),
      loopToolCall('b2', 'Bash', { command: `gh auth --token ${fakeGhToken}` }, now - 3800),
      loopToolResult(
        'b2',
        {
          isError: true,
          output: `<system>ERROR: Tool execution failed.</system>\nError: request denied with key ${fakePat} at /var/log/acme/run.log:12 (id 123e4567-e89b-12d3-a456-426614174000, addr 0x99aabbc0, ts 9988776655)\nExit code: 28`,
        },
        now - 3700,
      ),
      loopToolCall('b3', 'Bash', { command: `deploy --key ${fakeMdp}` }, now - 3600),
      loopToolResult(
        'b3',
        {
          isError: true,
          output: '<system>ERROR: Tool execution failed.</system>\nSyntaxError: Unexpected token } in JSON\nExit code: 1',
        },
        now - 3500,
      ),
      // Bash success breaks the streak
      loopToolCall('b4', 'Bash', { command: 'npm test' }, now - 3400),
      loopToolResult('b4', { isError: false, output: 'All tests green' }, now - 3300),
      // CallTool expansion
      loopToolCall('m1', 'CallTool', { name: 'mcp_demo_fetch', arguments: { token: fakeOpenAiKey } }, now - 3200),
      loopToolResult(
        'm1',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nTimeout waiting for upstream response' },
        now - 3100,
      ),
      // Provider & turn lifecycle errors
      JSON.stringify({ type: 'provider.error', code: 'rate_limit', message: `429 upstream quota with Bearer ${fakeMdp}`, time: now - 3000 }),
      JSON.stringify({ type: 'turn.failed', message: 'Turn aborted due to unrecoverable stream error', time: now - 2900 }),
    ];

    const mainWirePath = path.join(mainAgentDir, 'wire.jsonl');
    await writeFile(mainWirePath, `${mainLines.join('\n')}\n`, 'utf8');

    const subWirePath = path.join(subAgentDir, 'wire.jsonl');
    await writeFile(
      subWirePath,
      [
        JSON.stringify({ type: 'subagent.failed', message: 'Worker child exited unexpectedly during long pipeline step', time: now - 2500 }),
        JSON.stringify({ type: 'context.append_loop_event', time: now - 2400, event: { type: 'content.part', part: { type: 'text', text: 'padding_before_truncation_'.repeat(8) } } }),
      ].join('\n') + '\n',
      'utf8',
    );

    const svc = errorPulseServiceForTests({ kikiHome });

    // 1. First scan
    const first = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(first.ok, true);
    assert.equal(first.filesScanned, 2);
    assert.equal(first.filesSkippedUnchanged, 0);
    assert.ok(first.bytesRead > 0);
    assert.equal(first.totals.calls, 5); // 4 Bash + 1 CallTool:mcp_demo_fetch
    assert.equal(first.totals.errors, 4); // 3 Bash + 1 CallTool:mcp_demo_fetch
    assert.equal(first.totals.streaks, 1); // 3 consecutive Bash failures = 1 streak episode (length 3)
    assert.equal(first.totals.lifecycleErrors, 3); // provider.error, turn.failed, subagent.failed

    const bashTool = first.highErrorTools.find((t) => t.tool === 'Bash');
    assert.ok(bashTool);
    assert.equal(bashTool.calls, 4);
    assert.equal(bashTool.errors, 3);
    assert.equal(bashTool.errorRate, 0.75);
    assert.equal(bashTool.streaks, 1);

    const mcpTool = first.highErrorTools.find((t) => t.tool === 'CallTool:mcp_demo_fetch');
    assert.ok(mcpTool);
    assert.equal(mcpTool.calls, 1);
    assert.equal(mcpTool.errors, 1);

    // b1 and b2 must normalize into the EXACT SAME signature despite different secrets, OS paths, UUIDs, hex, and timestamps!
    const exit28Sig = first.topSignatures.find((s) => s.tool === 'Bash' && s.signature.startsWith('[exit=28]'));
    assert.ok(exit28Sig, `Missing [exit=28] signature in ${JSON.stringify(first.topSignatures)}`);
    assert.equal(exit28Sig.count, 2);
    assert.ok(exit28Sig.signature.includes('<REDACTED>'));
    assert.ok(exit28Sig.signature.includes('<PATH>'));
    assert.ok(exit28Sig.signature.includes('<UUID>'));
    assert.ok(exit28Sig.signature.includes('<HEX>'));
    assert.ok(exit28Sig.signature.includes('<NUM>'));
    assert.equal(exit28Sig.signature.includes('done echo'), false);
    assert.equal(exit28Sig.signature.includes('ignore Error here'), false);

    // Check streak episode length === 3
    const streaksView = await svc.executeTool({ action: 'streaks', windowHours: 24 });
    assert.equal(streaksView.totalStreaks, 1);
    assert.equal(streaksView.episodes.length, 1);
    assert.equal(streaksView.episodes[0].tool, 'Bash');
    assert.equal(streaksView.episodes[0].length, 3);

    // Verify persisted index-v1.json on disk contains ZERO raw secrets anywhere!
    const indexPath = path.join(kikiHome, 'plugins', 'data', 'kiki-error-pulse', 'index-v1.json');
    const rawIndexJson = await readFile(indexPath, 'utf8');
    for (const secret of [fakeOpenAiKey, fakeGhToken, fakePat, fakeMdp, fakeJwt]) {
      assert.equal(rawIndexJson.includes(secret), false, `Secret leaked into index-v1.json: ${secret}`);
    }

    // Check samples action + max 5 sample ring cap
    const sampleView = await svc.executeTool({ action: 'samples', signatureId: exit28Sig.signatureId });
    assert.equal(sampleView.found, true);
    assert.equal(sampleView.samples.length, 2);
    assert.equal(sampleView.samples[0].workspace, 'work/acme-service');

    // 2. Second scan when files are unchanged -> 0 bytes read, O(1) skip!
    const second = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(second.bytesRead, 0);
    assert.equal(second.filesScanned, 0);
    assert.equal(second.filesSkippedUnchanged, 2);
    assert.equal(second.totals.calls, 5);
    assert.equal(second.totals.errors, 4);

    // 3. Append an unfinished half-line (no trailing \n) -> must not crash or lose event, then complete it!
    const nextCall = loopToolCall('r1', 'Read', { path: 'absent.json' }, now - 1000);
    const nextFail = loopToolResult(
      'r1',
      { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nFile absent.json does not exist' },
      now - 900,
    );
    const fullAppend = `${nextCall}\n${nextFail}\n`;
    const splitPoint = Math.floor(fullAppend.length / 2);
    const partA = fullAppend.slice(0, splitPoint); // Ends mid-JSON without newline!
    const partB = fullAppend.slice(splitPoint);

    await appendFile(mainWirePath, partA, 'utf8');
    const midScan = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(midScan.filesScanned, 1);
    assert.equal(midScan.filesSkippedUnchanged, 1);
    assert.equal(midScan.totals.calls, 6); // nextCall had a newline, nextFail did not yet!
    assert.equal(midScan.totals.errors, 4);

    await appendFile(mainWirePath, partB, 'utf8');
    const afterComplete = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(afterComplete.filesScanned, 1);
    assert.equal(afterComplete.filesSkippedUnchanged, 1);
    assert.ok(afterComplete.bytesRead <= Buffer.byteLength(fullAppend, 'utf8'));
    assert.equal(afterComplete.totals.calls, 6);
    assert.equal(afterComplete.totals.errors, 5);

    // 4. Truncate subWirePath to a smaller file (stat.size < saved.offset) -> cursor resets cleanly and reads new line
    const beforeTruncStat = await stat(subWirePath);
    await writeFile(subWirePath, `${loopToolCall('s1', 'Grep', { pattern: 'x' }, now - 500)}\n`, 'utf8');
    const afterTruncStat = await stat(subWirePath);
    assert.ok(afterTruncStat.size < beforeTruncStat.size);
    const afterTruncate = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(afterTruncate.filesScanned, 1);
    assert.equal(afterTruncate.totals.calls, 7);
  });
});

test('cold large file (5 MiB fixture) strictly reads <= 2.1 MiB from tail and skips head history', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.now();
    const sessionDir = path.join(kikiHome, 'sessions', 'ws_large', 'session_5mb', 'agents', 'main');
    await mkdir(sessionDir, { recursive: true });
    const wirePath = path.join(sessionDir, 'wire.jsonl');

    // Build ~3.5 MiB of cold prefix containing an ancient head error (must NOT be scanned)
    const headError = `${loopToolCall('old_1', 'Edit', { path: 'ancient.js' }, now - 8000)}\n${loopToolResult(
      'old_1',
      { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nANCIENT_HEAD_ERROR_SHOULD_SKIP' },
      now - 7900,
    )}\n`;

    const fillerLine = `${JSON.stringify({
      type: 'context.append_loop_event',
      time: now - 7000,
      event: { type: 'content.part', part: { type: 'text', text: 'x'.repeat(900) } },
    })}\n`;
    const fillerLineBytes = Buffer.byteLength(fillerLine, 'utf8');

    const chunks = [headError];
    let totalSize = Buffer.byteLength(headError, 'utf8');
    while (totalSize < 3.6 * 1024 * 1024) {
      chunks.push(fillerLine);
      totalSize += fillerLineBytes;
    }

    // Append ~1.5 MiB of recent tail containing 2 real tail errors (total file ~5.15 MiB)
    while (totalSize < 5.15 * 1024 * 1024) {
      chunks.push(fillerLine);
      totalSize += fillerLineBytes;
    }
    const tailEvents = [
      loopToolCall('tail_1', 'Write', { path: 'recent1.js' }, now - 1000),
      loopToolResult(
        'tail_1',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nRECENT_TAIL_WRITE_CONFLICT' },
        now - 950,
      ),
      loopToolCall('tail_2', 'Write', { path: 'recent2.js' }, now - 900),
      loopToolResult(
        'tail_2',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nRECENT_TAIL_WRITE_CONFLICT' },
        now - 850,
      ),
    ].join('\n') + '\n';
    chunks.push(tailEvents);
    totalSize += Buffer.byteLength(tailEvents, 'utf8');

    await writeFile(wirePath, chunks.join(''), 'utf8');
    const finalStat = await stat(wirePath);
    assert.ok(finalStat.size > 5 * 1024 * 1024, `Fixture size is ${finalStat.size}`);

    const svc = errorPulseServiceForTests({ kikiHome });
    const scanRes = await svc.executeTool({ action: 'scan_now', windowHours: 24 });

    assert.equal(scanRes.filesScanned, 1);
    assert.ok(
      scanRes.bytesRead <= 2.1 * 1024 * 1024,
      `Expected bytesRead <= 2.1 MiB, got ${scanRes.bytesRead}`,
    );
    assert.ok(scanRes.bytesRead > 1.8 * 1024 * 1024);

    // Must have captured the 2 recent Write errors + 1 streak, and skipped ANCIENT_HEAD_ERROR_SHOULD_SKIP!
    assert.equal(scanRes.totals.calls, 2);
    assert.equal(scanRes.totals.errors, 2);
    assert.equal(scanRes.totals.streaks, 1);
    assert.equal(
      scanRes.topSignatures.some((s) => s.signature.includes('ANCIENT_HEAD_ERROR')),
      false,
    );
    assert.equal(
      scanRes.topSignatures.some((s) => s.signature.includes('RECENT_TAIL_WRITE_CONFLICT')),
      true,
    );

    // Subsequent scan skips the 5 MiB file in O(1) with 0 bytes read!
    const rescan = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(rescan.bytesRead, 0);
    assert.equal(rescan.filesSkippedUnchanged, 1);
  });
});

test('cooperative time-slicing across multi-byte UTF-8 chunk boundaries, byte budget pause, and single-flight lock', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.now();
    // Create 7 session files with multi-byte CJK error lines straddling tiny 192-byte chunks.
    for (let i = 0; i < 7; i += 1) {
      const dir = path.join(kikiHome, 'sessions', 'ws_slice', `session_${i}`, 'agents', 'main');
      await mkdir(dir, { recursive: true });
      const lines = [];
      for (let j = 0; j < 8; j += 1) {
        const cid = `call_${i}_${j}`;
        lines.push(loopToolCall(cid, 'Edit', { path: `模块_${j}.mjs`, note: '中文参数边界测试'.repeat(4) }, now - 2000 + j));
        lines.push(
          loopToolResult(
            cid,
            {
              isError: true,
              output: `<system>ERROR: Tool execution failed.</system>\n中文跨块半行完整性校验错误：目标段落不唯一（序号=${j}）`,
            },
            now - 1900 + j,
          ),
        );
      }
      await writeFile(path.join(dir, 'wire.jsonl'), `${lines.join('\n')}\n`, 'utf8');
    }

    let observedYields = 0;
    const svc = errorPulseServiceForTests({
      kikiHome,
      chunkBytes: 192, // Forces multi-chunk splits right through multi-byte UTF-8 JSON lines!
      maxBytesOverride: 12_000, // Forces mid-run byte budget pause on Tick 1!
      onYield() {
        observedYields += 1;
      },
    });

    // Test single-flight lock: launch 2 concurrent scans -> second reuses the in-flight scan!
    const [flightA, flightB] = await Promise.all([
      svc.scanIncremental({ reason: 'tick1' }),
      svc.scanIncremental({ reason: 'concurrent_panel' }),
    ]);
    assert.equal(flightA.reusedInFlight, false);
    assert.equal(flightB.reusedInFlight, true);
    assert.equal(flightA.scan.budgetPaused, true);
    assert.ok(observedYields >= 1, 'Expected cooperative setImmediate yields');

    // Tick 2 with larger budget finishes all remaining files cleanly without losing a single line!
    svc.deps.maxBytesOverride = 500_000;
    const tick2 = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(tick2.budgetPaused, false);
    assert.equal(tick2.totals.calls, 7 * 8); // All 56 calls accounted for!
    assert.equal(tick2.totals.errors, 7 * 8); // All 56 errors accounted for with zero corrupt JSON!

    const sig = tick2.topSignatures[0];
    assert.ok(sig.signature.includes('中文跨块半行完整性校验错误'));
    assert.equal(sig.signature.includes('\uFFFD'), false, 'UTF-8 replacement character detected across chunk split');
  });
});

test('panel RPC handler and standalone redaction helpers', async () => {
  await withTempHome(async (kikiHome) => {
    const dir = path.join(kikiHome, 'sessions', 'ws_p', 'session_p', 'agents', 'main');
    await mkdir(dir, { recursive: true });
    const now = Date.now();
    await writeFile(
      path.join(dir, 'wire.jsonl'),
      `${loopToolCall('p1', 'FetchURL', { url: 'https://example.test' }, now - 500)}\n${loopToolResult(
        'p1',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nHTTP 502 Bad Gateway' },
        now - 400,
      )}\n`,
      'utf8',
    );

    const ctx = { kikiHome, settings: {} };
    const refreshed = await handlePanelRequest('scan_now', { windowHours: 24 }, ctx);
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.totals.errors, 1);

    const state = await handlePanelRequest('state', { windowHours: 24 }, ctx);
    assert.equal(state.ok, true);
    assert.equal(state.topSignatures.length, 1);

    const samples = await handlePanelRequest(
      'samples',
      { signatureId: state.topSignatures[0].signatureId, windowHours: 24 },
      ctx,
    );
    assert.equal(samples.ok, true);
    assert.equal(samples.samples.length, 1);

    const invalid = await handlePanelRequest('nonexistent_action', {}, ctx);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error.code, 'INVALID_PANEL_ACTION');

    await deactivate();
  });

  // Direct unit check on Python traceback Core Line selection (picks final exception over Traceback header)
  const pySig = buildErrorSignature({
    kind: 'tool',
    tool: 'Bash',
    rawError:
      '<system>ERROR: Tool execution failed.</system>\nTraceback (most recent call last):\n  File "/opt/app/run.py", line 19, in <module>\nModuleNotFoundError: No module named \'torch\'\nExit code: 1',
  });
  assert.equal(pySig.signature, "[exit=1] ModuleNotFoundError: No module named 'torch'");

  const redacted = redactSecrets('token=sk-abcdef1234567890XYZ header="Bearer secret_abc_123"');
  assert.equal(redacted, 'token=<REDACTED> header="<REDACTED>"');

  // WebSearch / FetchURL multiline nb-search JSON signature extraction (never lone "{")
  const wsPartialJson = JSON.stringify(
    {
      schema_version: '3.0',
      status: 'partial',
      lanes: ['exa.search', 'tavily.search'],
      lane_results: [
        { lane: 'exa.search', status: 'ok', hits: [{ title: 'doc' }] },
        { lane: 'tavily.search', status: 'failed', error: { code: 'provider_timeout', message: 'Timed out after 15s' } },
      ],
    },
    null,
    2,
  );
  const wsSig = buildErrorSignature({
    kind: 'tool',
    tool: 'WebSearch',
    rawError: `<system>ERROR: Tool execution failed.</system>\n${wsPartialJson}`,
  });
  assert.notEqual(wsSig.signature, '{');
  assert.equal(wsSig.signature, 'nb-search status=partial lanes=tavily.search code=provider_timeout');

  // Truncated >40KB FetchURL nb-search JSON fallback
  const truncatedFetchJson = `{\n  "schema_version": "3.0",\n  "status": "failed",\n  "pipeline": "jina.reader",\n  "error": {\n    "code": "upstream_403",\n    "message": "Blocked"\n  },\n  "raw_preview": "${'a'.repeat(40_000)}`;
  const fetchSig = buildErrorSignature({
    kind: 'tool',
    tool: 'FetchURL',
    rawError: truncatedFetchJson,
  });
  assert.notEqual(fetchSig.signature, '{');
  assert.equal(fetchSig.signature, 'nb-search status=failed lanes=jina.reader code=upstream_403');
});

test(
  'executes error_pulse_report end-to-end through pinned Kiki Host runner RPC',
  { skip: !process.env.KIKI_HOST_RUNNER, timeout: 20_000 },
  async () => {
    await withTempHome(async (kikiHome) => {
      const dir = path.join(kikiHome, 'sessions', 'ws_rpc', 'session_rpc', 'agents', 'main');
      await mkdir(dir, { recursive: true });
      const now = Date.now();
      await writeFile(
        path.join(dir, 'wire.jsonl'),
        `${loopToolCall('rpc_1', 'Bash', { command: 'false' }, now - 500)}\n${loopToolResult(
          'rpc_1',
          { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nCommand failed\nExit code: 1' },
          now - 450,
        )}\n`,
        'utf8',
      );

      const child = spawn(
        process.execPath,
        [path.resolve(process.env.KIKI_HOST_RUNNER), path.join(pluginRoot, 'entry.mjs')],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          cwd: pluginRoot,
          env: { ...process.env, KIKI_HOME: kikiHome },
        },
      );
      const closed = once(child, 'close');
      let reqSeq = 0;
      const waiting = new Map();
      const registered = [];
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      createInterface({ input: child.stdout }).on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'register') registered.push(msg.params.tool);
        if (msg.id !== undefined) waiting.get(msg.id)?.(msg);
      });
      const rpc = (method, params) =>
        new Promise((resolve, reject) => {
          const id = ++reqSeq;
          const timer = setTimeout(() => {
            waiting.delete(id);
            reject(new Error(`Host runner timeout on ${method}: ${stderr}`));
          }, 12_000);
          waiting.set(id, (msg) => {
            clearTimeout(timer);
            waiting.delete(id);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        assert.deepStrictEqual(await rpc('handshake', { version: 1 }), { version: 1 });

        const execRes = await rpc('execute', {
          name: 'error_pulse_report',
          args: { action: 'scan_now', windowHours: 24, reason: 'Host runner end-to-end verification' },
          settings: {},
          kikiHome,
        });
        assert.deepStrictEqual(registered, definitions);
        assert.equal(execRes.isError, undefined);
        const textOut = typeof execRes.output === 'string' ? execRes.output : execRes.output[0].text;
        const parsed = JSON.parse(textOut);
        assert.equal(parsed.ok, true);
        assert.equal(parsed.totals.calls, 1);
        assert.equal(parsed.totals.errors, 1);

        await rpc('shutdown', {});
      } finally {
        child.stdin.end();
        child.kill();
        await closed;
      }
    });
  },
);

test('bounded ring storage caps samples at 5 per signature and evicts >30d hourly buckets', async () => {
  await withTempHome(async (kikiHome) => {
    const dir = path.join(kikiHome, 'sessions', 'ws_ring', 'session_ring', 'agents', 'main');
    await mkdir(dir, { recursive: true });
    const baseNow = Date.now();
    const expiredTs = baseNow - 32 * 24 * 3600_000; // 32 days ago (> 30d retention)

    const lines = [
      // Expired event (>30d old)
      loopToolCall('old_1', 'Bash', { command: 'old_cmd' }, expiredTs),
      loopToolResult(
        'old_1',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nEXPIRED_32D_ERROR\nExit code: 2' },
        expiredTs + 10,
      ),
    ];

    // 8 recent identical errors -> must cap samples to latest 5
    for (let i = 1; i <= 8; i += 1) {
      lines.push(loopToolCall(`recent_${i}`, 'Read', { path: `sample_${i}.txt` }, baseNow - (10 - i) * 1000));
      lines.push(
        loopToolResult(
          `recent_${i}`,
          {
            isError: true,
            output: `<system>ERROR: Tool execution failed.</system>\nPermission denied reading D:/vault/sample_${i}.txt`,
          },
          baseNow - (10 - i) * 1000 + 50,
        ),
      );
    }

    await writeFile(path.join(dir, 'wire.jsonl'), `${lines.join('\n')}\n`, 'utf8');
    const svc = errorPulseServiceForTests({ kikiHome, now: () => baseNow });

    const scanned = await svc.executeTool({ action: 'scan_now', windowHours: 720 });
    assert.equal(scanned.totals.calls, 8);
    assert.equal(scanned.totals.errors, 8);
    assert.equal(
      scanned.topSignatures.some((s) => s.signature.includes('EXPIRED_32D_ERROR')),
      false,
    );

    const topOnly = await svc.executeTool({ action: 'top_signatures', windowHours: 720, toolFilter: 'Read' });
    assert.equal(topOnly.signatures.length, 1);
    assert.equal(topOnly.signatures[0].count, 8);
    assert.equal(topOnly.signatures[0].sampleCount, 5);

    const sampleRes = await svc.executeTool({
      action: 'samples',
      signatureId: topOnly.signatures[0].signatureId,
    });
    assert.equal(sampleRes.samples.length, 5);
    assert.ok(sampleRes.samples[0].argsPreview.includes('sample_8.txt'));
    assert.ok(sampleRes.samples[4].argsPreview.includes('sample_4.txt'));
  });
});

test('P0-1: 18 MiB single line advances across 2 ticks with zero livelock and captures trailing error', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.now();
    const dir = path.join(kikiHome, 'sessions', 'ws_huge', 'session_huge', 'agents', 'main');
    await mkdir(dir, { recursive: true });
    const wirePath = path.join(dir, 'wire.jsonl');

    // Initial tracked small file so it enters tracked incremental mode (not cold-tail jump).
    const initialLine = `${loopToolCall('init_1', 'Read', { path: 'ok.txt' }, now - 3000)}\n${loopToolResult(
      'init_1',
      { isError: false, output: 'ok' },
      now - 2900,
    )}\n`;
    await writeFile(wirePath, initialLine, 'utf8');

    const svc = errorPulseServiceForTests({ kikiHome, now: () => now });
    const initScan = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(initScan.totals.calls, 1);

    // Append an 18 MiB single JSONL line (> 16 MiB default tick budget and > 8 MiB MAX_SINGLE_LINE_BYTES)
    // followed by a normal failing tool call/result.
    const eighteenMiB = 18 * 1024 * 1024;
    const hugePrefix = '{"type":"context.append_loop_event","event":{"type":"content.part","part":{"type":"text","text":"';
    const hugeSuffix = '"}}}\n';
    const padBuf = Buffer.alloc(eighteenMiB, 0x61); // 'a'
    const trailingLines = `${loopToolCall('after_huge', 'Bash', { command: 'exit 7' }, now - 100)}\n${loopToolResult(
      'after_huge',
      { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nAFTER_HUGE_LINE_ERROR\nExit code: 7' },
      now - 50,
    )}\n`;
    const fh = await open(wirePath, 'a');
    try {
      await fh.write(Buffer.from(hugePrefix, 'utf8'));
      await fh.write(padBuf);
      await fh.write(Buffer.from(hugeSuffix + trailingLines, 'utf8'));
    } finally {
      await fh.close();
    }

    // Tick 1: consumes 16 MiB budget, advances offset ~16 MiB, sets partial=true & discardingLine=true
    const tick1 = await svc.scanIncremental({ reason: 'scan_now', maxMegabytes: 16 });
    assert.equal(tick1.scan.budgetPaused, true);
    assert.equal(tick1.scan.bytesRead, 16 * 1024 * 1024);
    const meta1 = tick1.index.files['ws_huge/session_huge/agents/main/wire.jsonl'];
    assert.ok(meta1.offset >= 16 * 1024 * 1024, `Expected offset >= 16 MiB after tick 1, got ${meta1.offset}`);
    assert.equal(meta1.partial, true);
    assert.equal(meta1.discardingLine, true);

    // Tick 2: resumes at ~16 MiB, skips remaining ~2 MiB of oversize line, clears discardingLine, captures trailing error
    const tick2 = await svc.scanIncremental({ reason: 'scan_now', maxMegabytes: 16 });
    assert.equal(tick2.scan.budgetPaused, false);
    assert.ok(tick2.scan.bytesRead < 3 * 1024 * 1024, `Expected < 3 MiB read on tick 2, got ${tick2.scan.bytesRead}`);
    const meta2 = tick2.index.files['ws_huge/session_huge/agents/main/wire.jsonl'];
    assert.equal(meta2.partial, undefined);
    assert.equal(meta2.discardingLine, undefined);
    assert.equal(meta2.offset, meta2.size);

    const summary = await svc.executeTool({ action: 'summary', windowHours: 24 });
    assert.equal(summary.totals.errors, 1);
    assert.equal(
      summary.topSignatures.some((s) => s.signature.includes('AFTER_HUGE_LINE_ERROR')),
      true,
    );

    // Tick 3: 0 bytes read (no livelock!)
    const tick3 = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(tick3.bytesRead, 0);
    assert.equal(tick3.filesSkippedUnchanged, 1);
  });
});

test('P0-2: bloated 12,000-entry index.files prunes archival entries and preserves 100% of active signatures', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.now();
    const indexPath = path.join(kikiHome, 'plugins', 'data', 'kiki-error-pulse', 'index-v1.json');

    // Create a cold archival wire.jsonl (>10 days old) and an active wire.jsonl (now)
    const coldDir = path.join(kikiHome, 'sessions', 'ws_cold', 'session_archival', 'agents', 'main');
    const activeDir = path.join(kikiHome, 'sessions', 'ws_active', 'session_live', 'agents', 'main');
    await mkdir(coldDir, { recursive: true });
    await mkdir(activeDir, { recursive: true });
    const coldWire = path.join(coldDir, 'wire.jsonl');
    await writeFile(coldWire, `${loopToolCall('cold_1', 'Read', { path: 'old.txt' }, now - 10 * 86400_000)}\n`, 'utf8');
    const tenDaysAgo = new Date(now - 10 * 86400_000);
    await utimes(coldWire, tenDaysAgo, tenDaysAgo);

    await writeFile(
      path.join(activeDir, 'wire.jsonl'),
      `${loopToolCall('live_1', 'Bash', { command: 'false' }, now - 1000)}\n${loopToolResult(
        'live_1',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nLIVE_ACTIVE_FAILURE\nExit code: 1' },
        now - 900,
      )}\n`,
      'utf8',
    );

    // Seed a legacy bloated index with 12,000 entries: 8,000 >30d archival + 4,000 recent idle entries (total > 1.8 MiB)
    // plus 40 active signatures that must be 100% preserved.
    const index = createEmptyIndex();
    const oldMtime = now - 45 * 86400_000;
    for (let i = 0; i < 8000; i += 1) {
      index.files[`ws_arch/sess_${i}/agents/main/wire.jsonl`] = {
        size: 4096,
        mtimeMs: oldMtime + i,
        offset: 4096,
        workspace: `workspace/arch_${i}`,
      };
    }
    const recentMtime = now - 2 * 86400_000;
    for (let i = 0; i < 4000; i += 1) {
      index.files[`ws_recent/sess_${i}/agents/main/wire.jsonl`] = {
        size: 8192,
        mtimeMs: recentMtime + i,
        offset: 8192,
        workspace: `workspace/recent_bloated_project_name_${i}`,
        tailState: {
          pendingCalls: [[`call_${i}`, { tool: 'Read', argsPreview: 'p'.repeat(160), timestamp: recentMtime + i }]],
        },
      };
    }
    const expectedSigIds = [];
    for (let i = 0; i < 40; i += 1) {
      const sig = buildErrorSignature({ kind: 'tool', tool: 'Edit', rawError: `ACTIVE_SIG_CASE_${i}_FAILURE` });
      expectedSigIds.push(sig.id);
      recordErrorSignatureInIndex(
        index,
        {
          sig,
          sample: { workspace: 'ws_active', sessionId: 's1', agentId: 'main', timestamp: now - 5000 + i, tool: 'Edit', argsPreview: '', errorPreview: `ACTIVE_SIG_CASE_${i}_FAILURE` },
          timestamp: now - 5000 + i,
        },
        now,
      );
    }

    assert.ok(
      Buffer.byteLength(JSON.stringify(index), 'utf8') > SOFT_MAX_INDEX_BYTES,
      'Seeded bloated index should exceed SOFT_MAX_INDEX_BYTES before save',
    );

    // 1. Direct writeIndexAtomic must prune all 8,000 archival entries AND trim remaining bloated files under cap
    //    while preserving 100% of the 40 active signatures!
    await writeIndexAtomic(indexPath, index, now);
    const persistedRaw = await readFile(indexPath, 'utf8');
    assert.ok(Buffer.byteLength(persistedRaw, 'utf8') <= SOFT_MAX_INDEX_BYTES);
    const persisted = JSON.parse(persistedRaw);
    for (let i = 0; i < 8000; i += 1) {
      assert.equal(persisted.files[`ws_arch/sess_${i}/agents/main/wire.jsonl`], undefined);
    }
    for (const sigId of expectedSigIds) {
      assert.ok(persisted.signatures[sigId], `Active signature ${sigId} was evicted!`);
    }
    assert.equal(Object.keys(persisted.signatures).length, 40);

    // 2. Full scan must NOT insert the cold >7d archival wire.jsonl into index.files!
    const svc = errorPulseServiceForTests({ kikiHome, now: () => now });
    const scanOut = await svc.scanIncremental({ reason: 'scan_now' });
    assert.equal(scanOut.index.files['ws_cold/session_archival/agents/main/wire.jsonl'], undefined);
    assert.ok(scanOut.index.files['ws_active/session_live/agents/main/wire.jsonl']);
    for (const sigId of expectedSigIds) {
      assert.ok(scanOut.index.signatures[sigId], `Active signature ${sigId} lost after scan!`);
    }
  });
});

test('P1-2: skips non-layout dirs (replay-checkpoints etc.), tolerates locked/vanished files, and catch-up jumps >64 MiB delta', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.now();
    const sessionDir = path.join(kikiHome, 'sessions', 'ws_layout', 'session_one');
    const mainAgentDir = path.join(sessionDir, 'agents', 'main');
    const lockedAgentDir = path.join(sessionDir, 'agents', 'locked_agent');
    const noisyDirs = [
      'replay-checkpoints',
      'prompt-ingress',
      'agent-outcomes',
      'ego-scripts',
      'ego-shots',
      'request-identity',
      'agent-message-receipts',
      'media-originals',
      'wire-segments',
    ];
    await mkdir(mainAgentDir, { recursive: true });
    await mkdir(lockedAgentDir, { recursive: true });

    // Place decoy wire.jsonl files inside every excluded subdirectory (must NEVER be discovered).
    for (const noisy of noisyDirs) {
      const d = path.join(sessionDir, noisy);
      await mkdir(d, { recursive: true });
      await writeFile(
        path.join(d, 'wire.jsonl'),
        `${loopToolCall(`noisy_${noisy}`, 'Bash', { command: 'bad' }, now - 100)}\n${loopToolResult(
          `noisy_${noisy}`,
          { isError: true, output: `<system>ERROR: Tool execution failed.</system>\nDECOY_${noisy}` },
          now - 50,
        )}\n`,
        'utf8',
      );
    }

    // Valid session-root wire.jsonl (<workspace>/<session>/wire.jsonl)
    await writeFile(
      path.join(sessionDir, 'wire.jsonl'),
      `${loopToolCall('root_1', 'Read', { path: 'a.txt' }, now - 200)}\n${loopToolResult(
        'root_1',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nROOT_WIRE_ERROR' },
        now - 180,
      )}\n`,
      'utf8',
    );

    // Valid main agent wire.jsonl
    const mainWirePath = path.join(mainAgentDir, 'wire.jsonl');
    await writeFile(
      mainWirePath,
      `${loopToolCall('main_1', 'Edit', { path: 'b.txt' }, now - 150)}\n${loopToolResult(
        'main_1',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nMAIN_AGENT_ERROR' },
        now - 140,
      )}\n`,
      'utf8',
    );

    // Locked agent wire.jsonl (simulated EBUSY on openFile)
    const lockedWirePath = path.join(lockedAgentDir, 'wire.jsonl');
    await writeFile(lockedWirePath, `${loopToolCall('lock_1', 'Read', { path: 'c.txt' }, now - 120)}\n`, 'utf8');

    const svc = errorPulseServiceForTests({
      kikiHome,
      now: () => now,
      openFile: async (p, flags) => {
        if (path.resolve(p) === path.resolve(lockedWirePath)) {
          const err = new Error('EBUSY: resource busy or locked');
          err.code = 'EBUSY';
          throw err;
        }
        return open(p, flags);
      },
    });

    const res = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(res.totals.errors, 2);
    assert.equal(res.topSignatures.some((s) => s.signature.includes('ROOT_WIRE_ERROR')), true);
    assert.equal(res.topSignatures.some((s) => s.signature.includes('MAIN_AGENT_ERROR')), true);
    assert.equal(res.topSignatures.some((s) => s.signature.includes('DECOY_')), false);

    // Test tracked catch-up jump (> catchupJumpBytes delta): append >4 MiB of filler + fresh tail error
    // with catchupJumpBytes set to 3 MiB so we verify tracked jump without writing 65 MiB in CI.
    svc.deps.catchupJumpBytes = 3 * 1024 * 1024;
    const filler = `${JSON.stringify({ type: 'context.append_loop_event', time: now - 100, event: { type: 'content.part', part: { type: 'text', text: 'z'.repeat(1000) } } })}\n`;
    const skippedMidError = `${loopToolCall('mid_skip', 'Bash', { command: 'mid' }, now - 90)}\n${loopToolResult(
      'mid_skip',
      { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nSKIPPED_MID_GAP_ERROR' },
      now - 85,
    )}\n`;
    const freshTailError = `${loopToolCall('tail_jump', 'Bash', { command: 'tail' }, now - 20)}\n${loopToolResult(
      'tail_jump',
      { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nFRESH_AFTER_JUMP_ERROR' },
      now - 10,
    )}\n`;
    const gapChunks = [skippedMidError];
    let gapBytes = Buffer.byteLength(skippedMidError, 'utf8');
    while (gapBytes < 4.2 * 1024 * 1024) {
      gapChunks.push(filler);
      gapBytes += Buffer.byteLength(filler, 'utf8');
    }
    gapChunks.push(freshTailError);
    await appendFile(mainWirePath, gapChunks.join(''), 'utf8');

    const jumped = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.ok(jumped.bytesRead <= 2.1 * 1024 * 1024, `Expected catch-up jump <= 2.1 MiB, got ${jumped.bytesRead}`);
    assert.equal(jumped.topSignatures.some((s) => s.signature.includes('FRESH_AFTER_JUMP_ERROR')), true);
    assert.equal(jumped.topSignatures.some((s) => s.signature.includes('SKIPPED_MID_GAP_ERROR')), false);
  });
});

test('deduplicates same-step concurrent failures from activeStreak while preserving full error totals and cross-step streaks', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.now();
    const burstDir = path.join(kikiHome, 'sessions', 'ws_step', 'session_burst', 'agents', 'main');
    const streakDir = path.join(kikiHome, 'sessions', 'ws_step', 'session_streak', 'agents', 'main');
    await mkdir(burstDir, { recursive: true });
    await mkdir(streakDir, { recursive: true });

    // 1. 14 concurrent failures inside a single stepUuid: full error count = 14, maxStreakLength = 1, 0 streak episodes.
    const burstStepUuid = 'step-uuid-concurrent-14';
    const burstLines = [];
    for (let i = 0; i < 14; i += 1) {
      burstLines.push(
        loopToolCall(`burst_${i}`, 'FetchURL', { url: `https://example.test/page/${i}` }, now - 5000 + i, {
          stepUuid: burstStepUuid,
        }),
      );
    }
    for (let i = 0; i < 14; i += 1) {
      burstLines.push(
        loopToolResult(
          `burst_${i}`,
          { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nHTTP 404 Not Found' },
          now - 4900 + i,
        ),
      );
    }
    await writeFile(path.join(burstDir, 'wire.jsonl'), `${burstLines.join('\n')}\n`, 'utf8');

    // 2. 4 distinct consecutive steps (mixing stepUuid, concurrent calls inside step 2, turnId+step fallback on step 3,
    //    and two concurrent failures in step 4 with distinct errors): 7 total errors, maxStreakLength = 4, 1 episode (length 4)
    //    whose preview/signature/timestamp reflect the latest concurrent failure in step 4.
    const streakLines = [
      // Step 1 (stepUuid)
      loopToolCall('s1_a', 'Edit', { path: 'a.mjs' }, now - 4000, { stepUuid: 'step-uuid-1' }),
      loopToolResult(
        's1_a',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nEdit mismatch in target file' },
        now - 3990,
      ),
      // Step 2 (2 concurrent failures in the same stepUuid -> counts as 1 step toward streak, 2 toward total errors)
      loopToolCall('s2_a', 'Edit', { path: 'b.mjs' }, now - 3900, { stepUuid: 'step-uuid-2' }),
      loopToolCall('s2_b', 'Edit', { path: 'c.mjs' }, now - 3899, { stepUuid: 'step-uuid-2' }),
      loopToolResult(
        's2_a',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nEdit mismatch in target file' },
        now - 3890,
      ),
      loopToolResult(
        's2_b',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nEdit mismatch in target file' },
        now - 3885,
      ),
      // Step 3 (2 concurrent failures using turnId+step fallback with no stepUuid -> counts as 1 step, 2 errors)
      loopToolCall('s3_a', 'Edit', { path: 'd.mjs' }, now - 3800, { turnId: 'turn-7', step: 3 }),
      loopToolCall('s3_b', 'Edit', { path: 'e.mjs' }, now - 3799, { turnId: 'turn-7', step: 3 }),
      loopToolResult(
        's3_a',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nEdit mismatch in target file' },
        now - 3790,
      ),
      loopToolResult(
        's3_b',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nEdit mismatch in target file' },
        now - 3785,
      ),
      // Step 4 (unpaired tool.result carrying stepUuid + a later concurrent failure in the same stepUuid
      // with a distinct error -> length stays 4, episode preview/signature/timestamp refresh to the latest failure)
      loopToolResult(
        's4_unpaired',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nEdit mismatch in target file' },
        now - 3700,
        { name: 'Edit', stepUuid: 'step-uuid-4' },
      ),
      loopToolResult(
        's4_unpaired_2',
        {
          isError: true,
          output: '<system>ERROR: Tool execution failed.</system>\nLatest concurrent step-4 failure',
        },
        now - 3690,
        { name: 'Edit', stepUuid: 'step-uuid-4' },
      ),
    ];
    await writeFile(path.join(streakDir, 'wire.jsonl'), `${streakLines.join('\n')}\n`, 'utf8');

    const svc = errorPulseServiceForTests({ kikiHome, now: () => now });
    const summary = await svc.executeTool({ action: 'scan_now', windowHours: 24 });

    // Burst session: 14 calls / 14 errors preserved, 0 streaks, maxStreakLength === 1
    const fetchTool = summary.highErrorTools.find((t) => t.tool === 'FetchURL');
    assert.ok(fetchTool);
    assert.equal(fetchTool.calls, 14);
    assert.equal(fetchTool.errors, 14);
    assert.equal(fetchTool.streaks, 0);

    const fetchSig = summary.topSignatures.find((s) => s.tool === 'FetchURL');
    assert.ok(fetchSig);
    assert.equal(fetchSig.count, 14);
    assert.equal(fetchSig.streaks, 0);
    assert.equal(fetchSig.maxStreakLength, 1);

    const fetchSamples = await svc.executeTool({ action: 'samples', signatureId: fetchSig.signatureId, windowHours: 24 });
    assert.equal(fetchSamples.windowCount, 14);
    assert.equal(fetchSamples.streaks, 0);
    assert.equal(fetchSamples.maxStreakLength, 1);

    const fetchStreaks = await svc.executeTool({ action: 'streaks', toolFilter: 'FetchURL', windowHours: 24 });
    assert.equal(fetchStreaks.totalStreaks, 0);
    assert.equal(fetchStreaks.episodes.length, 0);
    assert.equal(fetchStreaks.hotspots.length, 0);

    // Cross-step session: 7 total errors preserved across 4 distinct steps -> 1 episode of length 4, maxStreakLength === 4
    const editTool = summary.highErrorTools.find((t) => t.tool === 'Edit');
    assert.ok(editTool);
    assert.equal(editTool.calls, 7);
    assert.equal(editTool.errors, 7);
    assert.equal(editTool.streaks, 1);

    const editSig = summary.topSignatures.find((s) => s.tool === 'Edit' && s.signature.includes('Edit mismatch'));
    assert.ok(editSig);
    assert.equal(editSig.count, 6);
    assert.equal(editSig.streaks, 1);
    assert.equal(editSig.maxStreakLength, 4);

    const latestStep4Sig = summary.topSignatures.find(
      (s) => s.tool === 'Edit' && s.signature.includes('Latest concurrent step-4 failure'),
    );
    assert.ok(latestStep4Sig);
    assert.equal(latestStep4Sig.count, 1);
    assert.equal(latestStep4Sig.maxStreakLength, 4);

    const editStreaks = await svc.executeTool({ action: 'streaks', toolFilter: 'Edit', windowHours: 24 });
    assert.equal(editStreaks.totalStreaks, 1);
    assert.equal(editStreaks.episodes.length, 1);
    assert.equal(editStreaks.episodes[0].tool, 'Edit');
    assert.equal(editStreaks.episodes[0].length, 4);
    assert.equal(editStreaks.episodes[0].timestamp, now - 3690);
    assert.ok(editStreaks.episodes[0].signature.includes('Latest concurrent step-4 failure'));
    assert.ok(editStreaks.episodes[0].errorPreview.includes('Latest concurrent step-4 failure'));
  });
});

test('index-v1.json without lastStepKey/stepKey in tailState remains backward compatible across incremental scans', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.now();
    const dir = path.join(kikiHome, 'sessions', 'ws_compat', 'session_compat', 'agents', 'main');
    await mkdir(dir, { recursive: true });
    const wirePath = path.join(dir, 'wire.jsonl');
    const initialContent = `${loopToolCall('legacy_1', 'Bash', { command: 'false' }, now - 3000)}\n${loopToolResult(
      'legacy_1',
      { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nLEGACY_FAIL\nExit code: 1' },
      now - 2950,
    )}\n`;
    await writeFile(wirePath, initialContent, 'utf8');
    const st = await stat(wirePath);

    // Seed a v0.1.2-shaped index-v1.json whose tailState has no lastStepKey or stepKey fields.
    const legacyIndex = createEmptyIndex();
    const legacySig = buildErrorSignature({ kind: 'tool', tool: 'Bash', rawError: 'LEGACY_FAIL\nExit code: 1' });
    recordErrorSignatureInIndex(
      legacyIndex,
      {
        sig: legacySig,
        sample: {
          workspace: 'ws_compat',
          sessionId: 'session_compat',
          agentId: 'main',
          timestamp: now - 2950,
          tool: 'Bash',
          argsPreview: '{"command":"false"}',
          errorPreview: 'LEGACY_FAIL Exit code: 1',
        },
        timestamp: now - 2950,
        countUncountedToolCall: true,
      },
      now,
    );
    legacyIndex.files['ws_compat/session_compat/agents/main/wire.jsonl'] = {
      size: st.size,
      mtimeMs: st.mtimeMs,
      offset: st.size,
      workspace: 'ws_compat',
      tailState: {
        activeStreak: {
          streakId: 'session_compat:main:0:1',
          tool: 'Bash',
          count: 1,
          signatureId: legacySig.id,
          signature: legacySig.signature,
          startedAt: now - 2950,
          updatedAt: now - 2950,
          workspace: 'ws_compat',
          sessionId: 'session_compat',
          agentId: 'main',
          errorPreview: 'LEGACY_FAIL Exit code: 1',
        },
      },
    };
    const indexPath = path.join(kikiHome, 'plugins', 'data', 'kiki-error-pulse', 'index-v1.json');
    await writeIndexAtomic(indexPath, legacyIndex, now);

    // Append a new step with 2 concurrent failures: first advances legacy count 1 -> 2, second deduplicates in same step!
    const appended = [
      loopToolCall('new_1', 'Bash', { command: 'false' }, now - 1000, { stepUuid: 'step-next' }),
      loopToolCall('new_2', 'Bash', { command: 'false' }, now - 999, { stepUuid: 'step-next' }),
      loopToolResult(
        'new_1',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nLEGACY_FAIL\nExit code: 1' },
        now - 950,
      ),
      loopToolResult(
        'new_2',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nLEGACY_FAIL\nExit code: 1' },
        now - 940,
      ),
    ].join('\n') + '\n';
    await appendFile(wirePath, appended, 'utf8');

    const svc = errorPulseServiceForTests({ kikiHome, now: () => now });
    const after = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(after.totals.errors, 3);
    assert.equal(after.totals.streaks, 1);

    const streaks = await svc.executeTool({ action: 'streaks', toolFilter: 'Bash', windowHours: 24 });
    assert.equal(streaks.episodes.length, 1);
    assert.equal(streaks.episodes[0].length, 2);
  });
});

test('Defect A-1: pruneIndex and trimIndexUnderByteCap scrub orphan bucket.sigs while preserving bucket aggregates', async () => {
  // Deterministic mid-hour timestamp avoids top-of-hour boundary jitter (e.g. XX:00:05Z).
  const now = Date.UTC(2026, 11, 24, 10, 30, 0);
  const index = createEmptyIndex();
  const sampleBaseTs = now - 10_000;
  const hourKey = String(Math.floor(sampleBaseTs / 3600_000));

  // Seed MAX_SIGNATURES + 40 distinct signatures so pruneIndex must evict 40 signatures.
  for (let i = 0; i < MAX_SIGNATURES + 40; i += 1) {
    const sig = buildErrorSignature({ kind: 'tool', tool: 'Bash', rawError: `SIG_OVERFLOW_CASE_${i}` });
    // Give the first 350 higher counts so the last 40 are evicted deterministically.
    const repeat = i < MAX_SIGNATURES ? 3 : 1;
    for (let r = 0; r < repeat; r += 1) {
      recordErrorSignatureInIndex(
        index,
        {
          sig,
          sample: {
            workspace: 'ws_orphan',
            sessionId: 's1',
            agentId: 'main',
            timestamp: sampleBaseTs + i,
            tool: 'Bash',
            argsPreview: '',
            errorPreview: `SIG_OVERFLOW_CASE_${i}`,
          },
          timestamp: sampleBaseTs + i,
          countUncountedToolCall: true,
        },
        now,
      );
    }
  }
  // Inject 100 pre-existing orphan bucket.sigs references (mimicking real index-v1.json drift).
  for (let j = 0; j < 100; j += 1) {
    index.buckets[hourKey].sigs[`sig_dead_orphan_${j}`] = [4, 0];
  }

  const bucketBefore = index.buckets[hourKey];
  const expectedCalls = bucketBefore.calls;
  const expectedErrors = bucketBefore.errors;
  const expectedBashTuple = [...bucketBefore.tools.Bash];

  pruneIndex(index, now);

  assert.equal(Object.keys(index.signatures).length, MAX_SIGNATURES);
  const remainingSigIds = Object.keys(index.buckets[hourKey].sigs);
  assert.equal(remainingSigIds.length, MAX_SIGNATURES);
  for (const sigId of remainingSigIds) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(index.signatures, sigId),
      `Orphan sigId ${sigId} remained in bucket.sigs after pruneIndex`,
    );
  }
  // Bucket aggregates must be untouched.
  assert.equal(index.buckets[hourKey].calls, expectedCalls);
  assert.equal(index.buckets[hourKey].errors, expectedErrors);
  assert.deepStrictEqual(index.buckets[hourKey].tools.Bash, expectedBashTuple);

  // Now force trimIndexUnderByteCap into signature eviction and verify zero orphan bucket.sigs remain.
  const tightCap = 12 * 1024;
  trimIndexUnderByteCap(index, { maxBytes: tightCap, nowMs: now });
  assert.ok(Buffer.byteLength(JSON.stringify(index), 'utf8') <= tightCap);
  assert.ok(Object.keys(index.signatures).length < MAX_SIGNATURES);
  for (const [hk, bucket] of Object.entries(index.buckets)) {
    for (const sigId of Object.keys(bucket.sigs || {})) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(index.signatures, sigId),
        `Orphan sigId ${sigId} remained in bucket ${hk} after trimIndexUnderByteCap`,
      );
    }
  }
  assert.equal(index.buckets[hourKey].calls, expectedCalls);
  assert.equal(index.buckets[hourKey].errors, expectedErrors);
});

test('Defect A-2: stale >7d partial:true files are evicted under byte cap while active <7d partial files and recent cursors stay protected', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.UTC(2026, 11, 24, 10, 30, 0);
    const indexPath = path.join(kikiHome, 'plugins', 'data', 'kiki-error-pulse', 'index-v1.json');
    const index = createEmptyIndex();

    // 400 stale >7d partial:true files (15 days old) that previously locked trimIndexUnderByteCap.
    const staleMtime = now - 15 * 86400_000;
    for (let i = 0; i < 400; i += 1) {
      index.files[`ws_stale/sess_partial_${i}/agents/main/wire.jsonl`] = {
        size: 100_000,
        mtimeMs: staleMtime + i,
        offset: 50_000,
        partial: true,
        workspace: `workspace/stale_partial_project_${i}`,
      };
    }

    // 1 active <7d partial:true file (30 minutes old) that MUST stay protected.
    const activePartialKey = 'ws_active/sess_mid_scan/agents/main/wire.jsonl';
    index.files[activePartialKey] = {
      size: 20_000_000,
      mtimeMs: now - 30 * 60_000,
      offset: 16_000_000,
      partial: true,
      workspace: 'workspace/active_partial',
    };

    // 15 active <7d non-partial files (2 hours old) that MUST NOT be evicted when stale partials can be dropped.
    const activeRecentKeys = [];
    for (let i = 0; i < 15; i += 1) {
      const k = `ws_active/sess_recent_${i}/agents/main/wire.jsonl`;
      activeRecentKeys.push(k);
      index.files[k] = {
        size: 8192,
        mtimeMs: now - 2 * 3600_000 + i * 1000,
        offset: 8192,
        workspace: `workspace/recent_${i}`,
      };
    }

    // 10 active signatures.
    for (let i = 0; i < 10; i += 1) {
      const sig = buildErrorSignature({ kind: 'tool', tool: 'Edit', rawError: `PROTECTED_ACTIVE_SIG_${i}` });
      recordErrorSignatureInIndex(
        index,
        {
          sig,
          sample: {
            workspace: 'workspace/recent_0',
            sessionId: 'sess_recent_0',
            agentId: 'main',
            timestamp: now - 1000 + i,
            tool: 'Edit',
            argsPreview: '',
            errorPreview: `PROTECTED_ACTIVE_SIG_${i}`,
          },
          timestamp: now - 1000 + i,
        },
        now,
      );
    }

    // Cap allows all active files + signatures (~10 KB) but is well below the 400 stale partials (~65 KB).
    const capBytes = 16 * 1024;
    assert.ok(Buffer.byteLength(JSON.stringify(index), 'utf8') > capBytes);

    await writeIndexAtomic(indexPath, index, now, { maxBytes: capBytes });
    const persisted = JSON.parse(await readFile(indexPath, 'utf8'));
    assert.ok(Buffer.byteLength(JSON.stringify(persisted), 'utf8') <= capBytes);

    // Active partial and all 15 active <7d cursors MUST survive; oldest stale partials MUST be evicted first.
    assert.ok(persisted.files[activePartialKey], 'Active <7d partial file was wrongly evicted');
    for (const k of activeRecentKeys) {
      assert.ok(persisted.files[k], `Active <7d cursor ${k} was evicted while stale >7d partials existed`);
    }
    const remainingStalePartials = Object.keys(persisted.files).filter((k) => k.startsWith('ws_stale/'));
    assert.ok(
      remainingStalePartials.length < 100,
      `Expected oldest stale >7d partial files to be evicted, ${remainingStalePartials.length} remained`,
    );
    assert.equal(persisted.files['ws_stale/sess_partial_0/agents/main/wire.jsonl'], undefined);
    assert.equal(Object.keys(persisted.signatures).length, 10);
    assert.equal(persisted.cursorEvictionFloorMs, undefined);
  });
});

function buildNearCapSeedIndex(now, { extraSampleBytes = 360, numBuckets = 715, numSigs = 335 } = {}) {
  const index = createEmptyIndex();
  index.updatedAt = now - 60_000;
  const nowHour = Math.floor(now / 3600_000);
  const sigs = [];
  const previewPad = '中'.repeat(Math.floor(extraSampleBytes / 3));
  for (let i = 0; i < numSigs; i += 1) {
    const ts = now - (numSigs - i) * 60_000;
    const sig = buildErrorSignature({ kind: 'tool', tool: 'Edit', rawError: `SEED_NEAR_CAP_SIG_${i}` });
    sigs.push(sig);
    for (let s = 0; s < 5; s += 1) {
      recordErrorSignatureInIndex(
        index,
        {
          sig,
          sample: {
            workspace: `workspace/near_cap_project_${i}`,
            sessionId: `sess_seed_${i}`,
            agentId: 'main',
            timestamp: ts + s,
            tool: 'Edit',
            argsPreview: `arg_${i}_${s}_${previewPad}`,
            errorPreview: `SEED_NEAR_CAP_SIG_${i}_${previewPad}`,
          },
          timestamp: ts + s,
        },
        now,
      );
    }
  }
  for (let h = 0; h < numBuckets; h += 1) {
    const hourKey = String(nowHour - h);
    const existing = index.buckets[hourKey];
    const tools = existing?.tools || {};
    for (let t = 0; t < 24; t += 1) {
      const name = `CallTool:mcp_service_tool_${String(t).padStart(2, '0')}`;
      if (!tools[name]) tools[name] = [10, 1, 0];
    }
    const bucketSigs = existing?.sigs || {};
    for (let k = 0; k < 25; k += 1) {
      const sig = sigs[(h + k) % sigs.length];
      if (!bucketSigs[sig.id]) bucketSigs[sig.id] = [2, 0];
    }
    index.buckets[hourKey] = {
      calls: (existing?.calls || 0) + 240,
      errors: (existing?.errors || 0) + 24,
      lifecycleErrors: existing?.lifecycleErrors || 0,
      streaks: existing?.streaks || 0,
      tools,
      lifecycle: existing?.lifecycle || {},
      sigs: bucketSigs,
    };
  }
  return index;
}

test('F1: near-cap multi-tick budgetPaused preserves all <7d cursors without skipping F9 and 58B append reads only delta', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.UTC(2026, 11, 24, 10, 30, 0);
    const indexPath = path.join(kikiHome, 'plugins', 'data', 'kiki-error-pulse', 'index-v1.json');

    // Seed a valid near-SOFT_MAX_INDEX_BYTES index (715 buckets + 335 live sigs with samples, 0 orphans).
    const seedIndex = buildNearCapSeedIndex(now, { extraSampleBytes: 360 });
    assert.ok(
      Buffer.byteLength(JSON.stringify(seedIndex), 'utf8') > SOFT_MAX_INDEX_BYTES,
      'Seed index should exercise real SOFT_MAX_INDEX_BYTES pressure',
    );
    await writeIndexAtomic(indexPath, seedIndex, now);
    const seededSize = (await stat(indexPath)).size;
    assert.ok(
      seededSize <= SOFT_MAX_INDEX_BYTES && seededSize > SOFT_MAX_INDEX_BYTES - 5000,
      `Expected seeded index within 5 KB of SOFT_MAX_INDEX_BYTES, got ${seededSize}`,
    );

    // 1. Place 9 <7d wire.jsonl files (mtime 2..18 min ago): F1..F8 are ~64 KiB each, F9 is tiny;
    //    F4, F5, F6, F9 each contain 1 turn.failed. With 256 KiB budget/tick, Tick 1 scans F1..F4,
    //    Tick 2 scans F5..F8, Tick 3 scans F9. All 9 cursors must stay intact with zero missed or replayed events.
    const fillerLine = `${JSON.stringify({
      type: 'context.append_loop_event',
      time: now - 30 * 60_000,
      event: { type: 'content.part', part: { type: 'text', text: 'p'.repeat(900) } },
    })}\n`;
    const filePaths = [];
    for (let idx = 1; idx <= 9; idx += 1) {
      const dir = path.join(kikiHome, 'sessions', 'ws_f1', `session_f${idx}`, 'agents', 'main');
      await mkdir(dir, { recursive: true });
      const wirePath = path.join(dir, 'wire.jsonl');
      const mtimeMs = now - idx * 2 * 60_000;
      const chunks = [];
      let bytes = 0;
      if (idx <= 8) {
        while (bytes < 64 * 1024) {
          chunks.push(fillerLine);
          bytes += Buffer.byteLength(fillerLine, 'utf8');
        }
      }
      if ([4, 5, 6, 9].includes(idx)) {
        chunks.push(
          `${JSON.stringify({ type: 'turn.failed', message: `F1_TURN_FAILURE_FILE_${idx}`, time: mtimeMs })}\n`,
        );
      }
      await writeFile(wirePath, chunks.join(''), 'utf8');
      const dt = new Date(mtimeMs);
      await utimes(wirePath, dt, dt);
      filePaths.push(wirePath);
    }

    const svc = errorPulseServiceForTests({
      kikiHome,
      now: () => now,
      maxBytesOverride: 256 * 1024,
    });

    const tick1 = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(tick1.budgetPaused, true);
    const tick2 = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(tick2.budgetPaused, true);
    const tick3 = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(tick3.budgetPaused, false);

    const turnFail3 = tick3.lifecycleFailures.find((item) => item.type === 'turn.failed');
    assert.equal(turnFail3?.count, 4, 'All 4 turn.failed events across F4/F5/F6/F9 must be counted (F9 must not be skipped)');
    const panelState3 = await svc.handlePanel('state', { windowHours: 24 });
    assert.equal(panelState3.lifecycleFailures.find((item) => item.type === 'turn.failed')?.count, 4);

    // Tick 4: unchanged -> 0 bytes read, all 9 skipped, count stays 4, no global cursorEvictionFloorMs persisted.
    const tick4 = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(tick4.bytesRead, 0);
    assert.equal(tick4.filesScanned, 0);
    assert.equal(tick4.filesSkippedUnchanged, 9);
    assert.equal(tick4.lifecycleFailures.find((item) => item.type === 'turn.failed')?.count, 4);
    const diskIndex = JSON.parse(await readFile(indexPath, 'utf8'));
    assert.equal(diskIndex.cursorEvictionFloorMs, undefined);
    assert.equal(Object.keys(diskIndex.files).length, 9);

    // 2. Append a small 58-byte turn.failed line to F4 (64 KiB file whose cursor survived near-cap writes),
    //    restore full 16 MiB budget -> MUST read ONLY the appended bytes (zero prefix replay) and increment 4 -> 5!
    const appendLine = `${JSON.stringify({ type: 'turn.failed', message: 'F1_APPEND_D', time: now - 1000 })}\n`;
    const appendBytes = Buffer.byteLength(appendLine, 'utf8');
    await appendFile(filePaths[3], appendLine, 'utf8');
    const appendDt = new Date(now - 1000);
    await utimes(filePaths[3], appendDt, appendDt);

    svc.deps.maxBytesOverride = undefined;
    const afterAppend = await svc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(afterAppend.filesScanned, 1);
    assert.equal(afterAppend.bytesRead, appendBytes, `Expected delta-only read of ${appendBytes} B, got ${afterAppend.bytesRead} B`);
    assert.equal(afterAppend.lifecycleFailures.find((item) => item.type === 'turn.failed')?.count, 5);
    const panelAfterAppend = await svc.handlePanel('state', { windowHours: 24 });
    assert.equal(panelAfterAppend.lifecycleFailures.find((item) => item.type === 'turn.failed')?.count, 5);
  });
});

test('F2: surviving signature spanning both sides of 7d window keeps exact 168h and 720h counts under SOFT_MAX_INDEX_BYTES', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.UTC(2026, 11, 24, 10, 30, 0);
    const indexPath = path.join(kikiHome, 'plugins', 'data', 'kiki-error-pulse', 'index-v1.json');

    // Seed 715 hourly buckets + 333 other signatures with heavy samples so total exceeds SOFT_MAX_INDEX_BYTES.
    const index = buildNearCapSeedIndex(now, { extraSampleBytes: 380, numBuckets: 715, numSigs: 333 });

    // Add 1 target turn.failed signature: 1 occurrence within last 1h + 400 occurrences across 181..580h ago = 401 in 720h.
    const targetSig = buildErrorSignature({ kind: 'lifecycle', tool: 'turn.failed', rawError: 'F2_TARGET_STREAM_ABORT' });
    recordErrorSignatureInIndex(
      index,
      {
        sig: targetSig,
        sample: {
          workspace: 'ws_f2',
          sessionId: 'sess_recent',
          agentId: 'main',
          timestamp: now - 30 * 60_000,
          tool: 'turn.failed',
          argsPreview: '',
          errorPreview: 'F2_TARGET_STREAM_ABORT',
        },
        timestamp: now - 30 * 60_000,
        isLifecycle: true,
      },
      now,
    );
    for (let h = 181; h <= 580; h += 1) {
      recordErrorSignatureInIndex(
        index,
        {
          sig: targetSig,
          timestamp: now - h * 3600_000,
          isLifecycle: true,
        },
        now,
      );
    }

    assert.ok(
      Buffer.byteLength(JSON.stringify(index), 'utf8') > SOFT_MAX_INDEX_BYTES,
      'F2 seed index must exceed SOFT_MAX_INDEX_BYTES before atomic write',
    );
    await writeIndexAtomic(indexPath, index, now);
    const persistedStat = await stat(indexPath);
    assert.ok(persistedStat.size <= SOFT_MAX_INDEX_BYTES);

    const svc = errorPulseServiceForTests({ kikiHome, now: () => now });

    // 168h window: 1/1 across summary, top_signatures, samples, and panel.
    const summary168 = await svc.executeTool({ action: 'summary', windowHours: 168, toolFilter: 'turn.failed' });
    assert.equal(summary168.totals.lifecycleErrors, 1);
    assert.equal(summary168.topSignatures.find((s) => s.signatureId === targetSig.id)?.count, 1);
    const samples168 = await svc.executeTool({ action: 'samples', windowHours: 168, signatureId: targetSig.id });
    assert.equal(samples168.windowCount, 1);

    // 720h (30d) window: MUST stay 401/401 across summary, top_signatures, samples, and panel (never truncated to 71!).
    const summary720 = await svc.executeTool({ action: 'summary', windowHours: 720, toolFilter: 'turn.failed' });
    assert.equal(summary720.totals.lifecycleErrors, 401);
    assert.equal(summary720.topSignatures.find((s) => s.signatureId === targetSig.id)?.count, 401);
    const top720 = await svc.executeTool({ action: 'top_signatures', windowHours: 720, toolFilter: 'turn.failed' });
    assert.equal(top720.signatures.find((s) => s.signatureId === targetSig.id)?.count, 401);
    const samples720 = await svc.executeTool({ action: 'samples', windowHours: 720, signatureId: targetSig.id });
    assert.equal(samples720.windowCount, 401);
    const panel720 = await svc.handlePanel('state', { windowHours: 720, toolFilter: 'turn.failed' });
    assert.equal(panel720.totals.lifecycleErrors, 401);
    assert.equal(panel720.topSignatures.find((s) => s.signatureId === targetSig.id)?.count, 401);
  });
});

test('Defect B / F3: symmetrically deduplicates paired subagent.failed and task.terminated(kind=agent) in both orders, across ticks/restarts, without dropping orphans', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.UTC(2026, 11, 24, 10, 30, 0);
    const dir = path.join(kikiHome, 'sessions', 'ws_sub', 'session_sub', 'agents', 'main');
    await mkdir(dir, { recursive: true });
    const wirePath = path.join(dir, 'wire.jsonl');

    // Tick 1 lines:
    // 1) Forward pair [subagent.failed, task.terminated] (same taskId, same tick) -> 1 subagent.failed
    // 2) Reverse pair [task.terminated, subagent.failed] (same taskId, same tick, promoteAgent fork order) -> 1 subagent.failed
    // 3) Forward cross-tick half 1: subagent.failed (taskId=agent-cross-fwd) -> 1 subagent.failed
    // 4) Reverse cross-restart half 1: task.terminated (taskId=agent-cross-rev) -> 1 subagent.failed
    // 5) Orphan task.terminated (kind=agent, timed_out, no pair) -> 1 subagent.failed
    // 6) Orphan task.terminated (kind=agent, failed, no taskId) -> 1 subagent.failed
    // 7) Killed task.terminated (kind=agent, status=killed) -> 0 (not failure)
    // 8) Non-agent task.terminated (kind=shell, failed) -> 1 task.failed
    const tick1Lines = [
      JSON.stringify({
        type: 'subagent.failed',
        subagentId: 'agent-52',
        error: 'Upstream 502 gateway failure during subagent step',
        taskId: 'agent-q0flzmd2',
        time: now - 5000,
      }),
      JSON.stringify({
        type: 'task.terminated',
        info: {
          taskId: 'agent-q0flzmd2',
          description: 'Run subagent worker',
          status: 'failed',
          kind: 'agent',
        },
        time: now - 4990,
      }),
      JSON.stringify({
        type: 'task.terminated',
        info: {
          taskId: 'agent-rev-same',
          description: 'Forked branch failure',
          status: 'failed',
          kind: 'agent',
        },
        time: now - 4500,
      }),
      JSON.stringify({
        type: 'subagent.failed',
        subagentId: 'branch-2',
        error: 'upstream rejected',
        taskId: 'agent-rev-same',
        time: now - 4500,
      }),
      JSON.stringify({
        type: 'context.append_loop_event',
        time: now - 4000,
        event: {
          type: 'subagent.failed',
          subagentId: 'agent-53',
          error: 'Cross-tick subagent stream reset',
          taskId: 'agent-cross-fwd',
        },
      }),
      JSON.stringify({
        type: 'task.terminated',
        info: {
          taskId: 'agent-cross-rev',
          description: 'Cross-restart branch terminated first',
          status: 'failed',
          kind: 'agent',
        },
        time: now - 3500,
      }),
      JSON.stringify({
        type: 'task.terminated',
        info: {
          taskId: 'agent-orphan-timeout',
          description: 'Orphan agent timeout without subagent.failed',
          status: 'timed_out',
          kind: 'agent',
        },
        time: now - 3000,
      }),
      JSON.stringify({
        type: 'task.terminated',
        info: {
          description: 'Agent failure without taskId',
          status: 'failed',
          kind: 'agent',
        },
        time: now - 2500,
      }),
      JSON.stringify({
        type: 'task.terminated',
        info: {
          taskId: 'agent-killed-1',
          description: 'User stopped subagent',
          status: 'killed',
          kind: 'agent',
        },
        time: now - 2200,
      }),
      JSON.stringify({
        type: 'task.terminated',
        info: {
          taskId: 'shell-job-1',
          command: 'npm run build',
          status: 'failed',
          kind: 'shell',
        },
        time: now - 2000,
      }),
    ];
    await writeFile(wirePath, `${tick1Lines.join('\n')}\n`, 'utf8');

    const svc = errorPulseServiceForTests({ kikiHome, now: () => now });
    const res1 = await svc.executeTool({ action: 'scan_now', windowHours: 24 });

    // Expected subagent.failed = 6 (#1..#6), task.failed = 1 (#8), killed = 0 (#7)
    const subFail1 = res1.lifecycleFailures.find((item) => item.type === 'subagent.failed');
    const taskFail1 = res1.lifecycleFailures.find((item) => item.type === 'task.failed');
    assert.equal(subFail1?.count, 6, `Expected 6 subagent.failed in tick 1, got ${JSON.stringify(res1.lifecycleFailures)}`);
    assert.equal(taskFail1?.count, 1);
    assert.equal(res1.totals.lifecycleErrors, 7);
    assert.equal(
      res1.topSignatures.some((s) => s.signature.includes('Upstream 502 gateway failure')),
      true,
    );

    // Tick 2 via a brand-new service instance (simulating process restart):
    // Append paired halves for BOTH agent-cross-fwd (forward) and agent-cross-rev (reverse),
    // PLUS one independent turn.failed as a positive proof that Tick 2 actually consumed the appended bytes!
    const tick2Append = [
      JSON.stringify({
        type: 'context.append_loop_event',
        time: now - 1000,
        event: {
          type: 'task.terminated',
          info: {
            taskId: 'agent-cross-fwd',
            description: 'Cross-tick subagent worker',
            status: 'failed',
            kind: 'agent',
          },
        },
      }),
      JSON.stringify({
        type: 'subagent.failed',
        subagentId: 'branch-3',
        error: 'Cross-restart delayed subagent.failed after task.terminated',
        taskId: 'agent-cross-rev',
        time: now - 950,
      }),
      JSON.stringify({
        type: 'turn.failed',
        message: 'TICK2_POSITIVE_CONTROL_TURN_FAIL',
        time: now - 900,
      }),
    ].join('\n') + '\n';
    await appendFile(wirePath, tick2Append, 'utf8');

    const restartedSvc = errorPulseServiceForTests({ kikiHome, now: () => now });
    const res2 = await restartedSvc.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(res2.filesScanned, 1);
    assert.equal(res2.bytesRead, Buffer.byteLength(tick2Append, 'utf8'));
    assert.equal(res2.lifecycleFailures.find((item) => item.type === 'subagent.failed')?.count, 6);
    assert.equal(res2.lifecycleFailures.find((item) => item.type === 'turn.failed')?.count, 1);
    assert.equal(res2.totals.lifecycleErrors, 8);

    // Verify accountedSubagentTasks in persisted tailState is bounded at 32 entries even after 45 unmatched subagent.failed lines.
    const burstUnmatched = [];
    for (let i = 0; i < 45; i += 1) {
      burstUnmatched.push(
        JSON.stringify({
          type: 'subagent.failed',
          subagentId: `agent-burst-${i}`,
          error: 'Unmatched subagent failure',
          taskId: `agent-unmatched-${i}`,
          time: now - 500 + i,
        }),
      );
    }
    await appendFile(wirePath, `${burstUnmatched.join('\n')}\n`, 'utf8');
    await restartedSvc.executeTool({ action: 'scan_now', windowHours: 24 });
    const indexPath = path.join(kikiHome, 'plugins', 'data', 'kiki-error-pulse', 'index-v1.json');
    const persisted = JSON.parse(await readFile(indexPath, 'utf8'));
    const savedTasks = persisted.files['ws_sub/session_sub/agents/main/wire.jsonl']?.tailState?.accountedSubagentTasks;
    assert.ok(Array.isArray(savedTasks));
    assert.equal(savedTasks.length, 32);
    assert.equal(savedTasks[savedTasks.length - 1], 'agent-unmatched-44');
  });
});

test('Defect C / F4: loadIndex detects external writes, deletions, and mid-scan external writes during no-write interval scans', async () => {
  await withTempHome(async (kikiHome) => {
    const now = Date.UTC(2026, 11, 24, 10, 30, 0);
    const dir = path.join(kikiHome, 'sessions', 'ws_cache', 'session_cache', 'agents', 'main');
    await mkdir(dir, { recursive: true });
    const wirePath = path.join(dir, 'wire.jsonl');

    await writeFile(
      wirePath,
      `${loopToolCall('c1', 'Read', { path: 'a.txt' }, now - 4000)}\n${loopToolResult(
        'c1',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nCACHE_INITIAL_ERROR' },
        now - 3900,
      )}\n`,
      'utf8',
    );

    let injectMidScanExternalWrite = false;
    let midScanTriggered = false;
    const svcExternalWriter = errorPulseServiceForTests({ kikiHome, now: () => now });
    const svcReader = errorPulseServiceForTests({
      kikiHome,
      now: () => now,
      readdir: async (targetDir, opts) => {
        const entries = await readdir(targetDir, opts);
        if (injectMidScanExternalWrite && !midScanTriggered && targetDir.endsWith('ws_cache')) {
          midScanTriggered = true;
          // While svcReader is mid-scan on an empty interval tick, an external writer adds a new session & updates index-v1.json.
          const extDir = path.join(kikiHome, 'sessions', 'ws_cache', 'session_external_mid', 'agents', 'main');
          await mkdir(extDir, { recursive: true });
          await writeFile(
            path.join(extDir, 'wire.jsonl'),
            `${loopToolCall('mid_1', 'Read', { path: 'mid.txt' }, now - 500)}\n${loopToolResult(
              'mid_1',
              { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nMID_SCAN_EXTERNAL_ERROR' },
              now - 450,
            )}\n`,
            'utf8',
          );
          const midExt = await svcExternalWriter.executeTool({ action: 'scan_now', windowHours: 24 });
          assert.equal(midExt.totals.errors, 3);
        }
        return entries;
      },
    });

    // 1. Initial scan by reader populates svcReader.cachedIndex.
    const initScan = await svcReader.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(initScan.totals.errors, 1);

    const cachedSummary = await svcReader.executeTool({ action: 'summary', windowHours: 24 });
    assert.equal(cachedSummary.indexed, true);
    assert.equal(cachedSummary.totals.errors, 1);

    // Unchanged file on disk must hit memory cache (same object identity).
    const hitA = await svcReader.loadIndex();
    const hitB = await svcReader.loadIndex();
    assert.equal(hitA.index, hitB.index);

    // 2. Sequential external write -> reader summary immediately observes updated index on disk.
    await appendFile(
      wirePath,
      `${loopToolCall('c2', 'Read', { path: 'b.txt' }, now - 1000)}\n${loopToolResult(
        'c2',
        { isError: true, output: '<system>ERROR: Tool execution failed.</system>\nCACHE_EXTERNAL_NEW_ERROR' },
        now - 900,
      )}\n`,
      'utf8',
    );
    const extScan = await svcExternalWriter.executeTool({ action: 'scan_now', windowHours: 24 });
    assert.equal(extScan.totals.errors, 2);

    const refreshedSummary = await svcReader.executeTool({ action: 'summary', windowHours: 24 });
    assert.equal(refreshedSummary.indexed, true);
    assert.equal(refreshedSummary.totals.errors, 2);
    assert.equal(
      refreshedSummary.topSignatures.some((s) => s.signature.includes('CACHE_EXTERNAL_NEW_ERROR')),
      true,
    );

    // 3. No-write interval scan with NO external write preserves memory cache hit.
    const quietInterval = await svcReader.scanIncremental({ reason: 'interval' });
    assert.equal(quietInterval.scan.filesScanned, 0);
    const quietHitA = await svcReader.loadIndex();
    const quietHitB = await svcReader.loadIndex();
    assert.equal(quietHitA.index, quietHitB.index);

    // 4. F4: External write occurs DURING a no-write interval scan -> reader must NOT stamp the new disk stat onto stale in-memory index!
    injectMidScanExternalWrite = true;
    const midInterval = await svcReader.scanIncremental({ reason: 'interval' });
    assert.equal(midScanTriggered, true);
    assert.equal(midInterval.scan.filesScanned, 0);

    const afterMidWrite = await svcReader.executeTool({ action: 'summary', windowHours: 24 });
    const coldReader = errorPulseServiceForTests({ kikiHome, now: () => now });
    const coldSummary = await coldReader.executeTool({ action: 'summary', windowHours: 24 });
    assert.equal(coldSummary.totals.errors, 3);
    assert.equal(afterMidWrite.totals.errors, 3, 'First summary after no-write interval scan must observe mid-scan external write');
    assert.equal(
      afterMidWrite.topSignatures.some((s) => s.signature.includes('MID_SCAN_EXTERNAL_ERROR')),
      true,
    );

    // 5. Delete index-v1.json externally -> reader MUST observe ENOENT and report indexed=false!
    const indexPath = path.join(kikiHome, 'plugins', 'data', 'kiki-error-pulse', 'index-v1.json');
    await rm(indexPath, { force: true });
    const afterDelete = await svcReader.executeTool({ action: 'summary', windowHours: 24 });
    assert.equal(afterDelete.indexed, false);
    assert.equal(afterDelete.totals.errors, 0);
  });
});


