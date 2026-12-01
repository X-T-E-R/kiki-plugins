import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readLedgerState } from '../lib/review-ledger.mjs';
import { parseReviewerVerdict } from '../lib/review-harness.mjs';
import { extractWireGroundTruth } from '../lib/wire-ground-truth.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRE_TOOL_HOOK = path.resolve(TEST_DIR, '..', 'lib', 'guardrail-hook.mjs');
const SUBAGENT_START_HOOK = path.resolve(TEST_DIR, '..', 'lib', 'subagent-start-hook.mjs');
const SUBAGENT_STOP_HOOK = path.resolve(TEST_DIR, '..', 'lib', 'subagent-stop-hook.mjs');
const ROOT_STOP_HOOK = path.resolve(TEST_DIR, '..', 'lib', 'stop-hook.mjs');

const ALLOWED_TOP_KEYS = new Set(['decision', 'reason', 'message', 'additionalContext', 'hookSpecificOutput']);
const ALLOWED_SPECIFIC_KEYS = new Set([
  'hookEventName',
  'message',
  'additionalContext',
  'permissionDecision',
  'permissionDecisionReason',
  'recovery',
]);

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function assertStrictHookOutput(rawStdout) {
  if (!rawStdout) return null;
  const parsed = JSON.parse(rawStdout);
  for (const key of Object.keys(parsed)) {
    assert.ok(ALLOWED_TOP_KEYS.has(key), `Disallowed top-level hook JSON key: ${key}`);
  }
  if (parsed.hookSpecificOutput) {
    for (const key of Object.keys(parsed.hookSpecificOutput)) {
      assert.ok(ALLOWED_SPECIFIC_KEYS.has(key), `Disallowed hookSpecificOutput key: ${key}`);
    }
  }
  return parsed;
}

function buildHookEnv(extraEnv = {}) {
  return {
    ...process.env,
    KIKI_HOME: '',
    KIKI_ANTI_SLOP_MODE: '',
    KIKI_ANTI_SLOP_REVIEW_HARNESS: 'enforce',
    ...extraEnv,
  };
}

function runScript(scriptPath, payload, extraEnv = {}) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const res = spawnSync(process.execPath, [scriptPath], {
    input,
    encoding: 'utf8',
    env: buildHookEnv(extraEnv),
  });
  assert.equal(res.status, 0, `Hook must ALWAYS exit 0 (got ${res.status}, stderr=${res.stderr})`);
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    json: assertStrictHookOutput(res.stdout),
  };
}

function runScriptAsync(scriptPath, payload, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: buildHookEnv(extraEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (status) => {
      try {
        assert.equal(status, 0, `Async hook must ALWAYS exit 0 (got ${status}, stderr=${stderr})`);
        resolve({ status, stdout, stderr, json: assertStrictHookOutput(stdout) });
      } catch (err) {
        reject(err);
      }
    });
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}

test('SubagentStart (F1): provenance-bound tail wire.jsonl (>2 MiB) excludes unrelated later turns and degrades cleanly when unbound', () => {
  const root = makeTempDir('kiki-anti-slop-start-');
  const workspaceId = 'wd_test_01';
  const sessionId = 'session_tail_01';
  const sessionDir = path.join(root, workspaceId, sessionId);
  const mainAgentDir = path.join(sessionDir, 'agents', 'main');
  try {
    mkdirSync(mainAgentDir, { recursive: true });
    const wirePath = path.join(mainAgentDir, 'wire.jsonl');

    // Create >2.2 MiB wire.jsonl with padding + t10 bound slice + t11 UNRELATED later human turn.
    const fillerRecord = JSON.stringify({
      type: 'llm.request',
      turnId: 1,
      blob: 'X'.repeat(4096),
    });
    const fillerLines = new Array(560).fill(fillerRecord).join('\n');
    const tailRecords = [
      JSON.stringify({
        type: 'prompt.enqueued',
        promptId: 'p-10',
        origin: { kind: 'user' },
        message: { role: 'user', content: [{ type: 'text', text: 'Build real SQLite persistence without mocks; compare donor_refs/ui.png.' }] },
      }),
      JSON.stringify({
        type: 'turn.prompt',
        turnId: 10,
        promptId: 'p-10',
        origin: { kind: 'user' },
        input: [{ type: 'text', text: 'Build real SQLite persistence without mocks; compare donor_refs/ui.png.' }],
      }),
      JSON.stringify({
        type: 'turn.steer',
        turnId: 10,
        promptId: 'p-11',
        isSteer: true,
        origin: { kind: 'user', variant: 'steer' },
        input: [{ type: 'text', text: 'Do NOT narrow scope to phase 1; ship full migration.' }],
      }),
      JSON.stringify({
        type: 'subagent.spawned',
        agentId: 'agent-impl-1',
        ownerTurnId: 10,
      }),
      // Later UNRELATED human turn t11 in the same session!
      JSON.stringify({
        type: 'turn.prompt',
        turnId: 11,
        promptId: 'p-12',
        origin: { kind: 'user' },
        input: [{ type: 'text', text: 'UNRELATED_LATER_TURN: order ramen for dinner.' }],
      }),
    ].join('\n');

    writeFileSync(wirePath, `${fillerLines}\n${tailRecords}\n`, 'utf8');

    // 1. Direct unit check: bound to t10 via subagent.spawned, strictly excludes t11 unrelated turn!
    const gtBound = extractWireGroundTruth(sessionDir, { parentAgentId: 'agent-impl-1' });
    assert.equal(gtBound.truncated, true);
    assert.ok(gtBound.bytesRead <= 512 * 1024);
    assert.equal(gtBound.status, 'BOUND_TO_DISPATCH_TURN');
    assert.equal(gtBound.bound, true);
    assert.equal(gtBound.boundTurnId, 10);
    assert.equal(gtBound.messages.length, 2, 'Duplicate prompt.enqueued + turn.prompt deduplicate to 1 prompt + 1 steer');
    assert.match(gtBound.messages[0].rendered, /\[HUMAN_PROMPT\] \(t10\):.*real SQLite persistence/);
    assert.match(gtBound.messages[1].rendered, /\[HUMAN_STEER\] \(t10\):.*Do NOT narrow scope/);
    assert.ok(!gtBound.messages.some((m) => m.rendered.includes('UNRELATED_LATER_TURN')));

    // 2. Unbound subagent (spawned before tail) in multi-turn wire -> degrades to PARTIAL_OR_UNAVAILABLE, ZERO unproven turns injected!
    const gtUnbound = extractWireGroundTruth(sessionDir, { parentAgentId: 'agent-old-earlier-turn' });
    assert.equal(gtUnbound.status, 'PARTIAL_OR_UNAVAILABLE');
    assert.equal(gtUnbound.bound, false);
    assert.equal(gtUnbound.messages.length, 0);

    const env = { KIKI_SESSION_LEDGER_ROOT: root };

    // 3. HARD EXCLUSION: blind-dogfooder receives ZERO injection and creates NO ledger directory
    const blindRes = runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-blind-1',
        agent_name: 'blind-dogfooder',
        profile_name: 'blind-dogfooder',
        parent_agent_id: 'main',
        prompt: 'Inspect screenshot.png',
      },
      env,
    );
    assert.equal(blindRes.stdout, '', 'blind-dogfooder must receive zero output');
    assert.equal(existsSync(path.join(sessionDir, '.anti-slop-ledger')), false);

    // 4. Mode 1 Frame Audit skips ground-truth injection
    const frameRes = runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-frame-1',
        agent_name: 'reviewer',
        profile_name: 'reviewer',
        parent_agent_id: 'main',
        prompt: 'Mode: frame_audit — Audit our proposed architecture before implementation.',
      },
      env,
    );
    assert.equal(frameRes.stdout, '', 'Mode 1 Frame Audit must skip candidate ground-truth packet');

    // 5. Bound candidate reviewer gets t10 ground truth ONLY (no t11 leakage!), disclaimer flag, visual reminder
    const r1Res = runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-rev-1',
        agent_name: 'reviewer',
        profile_name: 'visual-reviewer',
        parent_agent_id: 'agent-impl-1',
        prompt: 'Candidate review against tasks/BRIEF.md. donor_refs: donor_refs/ui.png. 已知限制：本轮暂不处理迁移边界。',
      },
      env,
    );
    assert.ok(r1Res.json?.message, 'Candidate reviewer (including visual-reviewer) must receive injected { message }');
    assert.ok(r1Res.json.message.length <= 3500);
    assert.match(r1Res.json.message, /BOUND_TO_DISPATCH_TURN/);
    assert.match(r1Res.json.message, /real SQLite persistence/);
    assert.match(r1Res.json.message, /Do NOT narrow scope/);
    assert.doesNotMatch(r1Res.json.message, /UNRELATED_LATER_TURN/, 'Later unrelated human turn must NEVER leak into this slice');
    assert.match(r1Res.json.message, /UNVERIFIED_AUTHOR_DISCLAIMER/);
    assert.match(r1Res.json.message, /VISUAL_AUDIT_REMINDER/);
    assert.doesNotMatch(r1Res.json.message, /R2_INCREMENTAL_RECHECK_LOCK/);

    // 6. Unbound subagent reviewer gets PARTIAL_OR_UNAVAILABLE without authoritative claim or t11 leak
    const unboundRes = runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-rev-unbound',
        profile_name: 'reviewer',
        parent_agent_id: 'agent-old-earlier-turn',
        prompt: 'Candidate review for earlier slice.',
      },
      env,
    );
    assert.match(unboundRes.json?.message ?? '', /GROUND_TRUTH_STATUS: PARTIAL_OR_UNAVAILABLE/);
    assert.doesNotMatch(unboundRes.json?.message ?? '', /authoritative over author summary/);
    assert.doesNotMatch(unboundRes.json?.message ?? '', /UNRELATED_LATER_TURN/);

    // 7. R1 REQUEST_CHANGES -> R2 SubagentStart gets R2 Incremental Recheck Lock!
    const stop1 = runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-rev-1',
        parent_agent_id: 'agent-impl-1',
        profile_name: 'visual-reviewer',
        turn_id: 1,
        response: 'REQUEST_CHANGES\n\nF1: SQLite migration fails on schema v1 -> v2 upgrade in src/db.ts:44.',
      },
      env,
    );
    assert.equal(stop1.stdout, '', 'SubagentStop must never block reviewer');

    const r2Res = runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-rev-1',
        agent_name: 'reviewer',
        profile_name: 'visual-reviewer',
        parent_agent_id: 'agent-impl-1',
        prompt: 'Focused recheck for F1 fix.',
      },
      env,
    );
    assert.match(r2Res.json?.message ?? '', /R2_INCREMENTAL_RECHECK_LOCK/);
    assert.match(r2Res.json?.message ?? '', /SQLite migration fails on schema v1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('F2: explicit [slice:<id>] wins over subagent parent fallback (zero cross-slice pollution)', () => {
  const root = makeTempDir('kiki-anti-slop-f2-');
  const workspaceId = 'wd_f2';
  const sessionId = 'sess_f2';
  const env = { KIKI_SESSION_LEDGER_ROOT: root };
  try {
    // Same implementer impl-multi runs [slice:alpha] through 2 REQUEST_CHANGES
    runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'rev-alpha',
        profile_name: 'reviewer',
        parent_agent_id: 'impl-multi',
        prompt: '[slice:alpha] Candidate review for slice alpha',
      },
      env,
    );
    runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'rev-alpha',
        parent_agent_id: 'impl-multi',
        profile_name: 'reviewer',
        turn_id: 1,
        response: 'REQUEST_CHANGES\nAlpha R1 fail',
      },
      env,
    );
    runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'rev-alpha',
        parent_agent_id: 'impl-multi',
        profile_name: 'reviewer',
        turn_id: 2,
        response: 'REQUEST_CHANGES\nAlpha R2 fail',
      },
      env,
    );

    // R3 on [slice:alpha] from impl-multi -> BLOCKED
    const alphaR3 = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'impl-multi',
        agent_role: 'subagent',
        cwd: root,
        tool_name: 'AgentRun',
        tool_input: { resume: 'rev-alpha', prompt: '[slice:alpha] R3 attempt' },
      },
      env,
    );
    assert.equal(alphaR3.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(alphaR3.json?.hookSpecificOutput?.permissionDecisionReason ?? '', /2-Strike Circuit Breaker/);

    // Fresh R1 on [slice:beta] from the SAME impl-multi -> ALLOWED (no cross-slice strike leak!)
    const betaR1 = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'impl-multi',
        agent_role: 'subagent',
        cwd: root,
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', prompt: '[slice:beta] First candidate review for slice beta' },
      },
      env,
    );
    assert.equal(betaR1.stdout, '', 'Disjoint [slice:beta] from same subagent must not inherit [slice:alpha] strikes');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('F3: unified anti-shopping blocks BOTH root fresh-spawn shopping on [slice:alpha] AND unnamed root shopping, while allowing disjoint named slices & history-preserving replacement', () => {
  const root = makeTempDir('kiki-anti-slop-f3-');
  const workspaceId = 'wd_f3';
  const sessionId = 'sess_f3';
  const env = { KIKI_SESSION_LEDGER_ROOT: root };
  try {
    // --- Probe 3a: Root [slice:alpha] gets R1 REQUEST_CHANGES -> root shopping DENIED! ---
    runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'rev-root-a1',
        profile_name: 'reviewer',
        parent_agent_id: 'main',
        prompt: '[slice:alpha] Candidate review for alpha',
      },
      env,
    );
    runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'rev-root-a1',
        parent_agent_id: 'main',
        profile_name: 'reviewer',
        turn_id: 1,
        response: 'REQUEST_CHANGES\nR1 blocking issue',
      },
      env,
    );

    // Root tries fresh AgentRun without resume on [slice:alpha] -> DENIED!
    const rootFreshShop = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'main',
        agent_role: 'root',
        cwd: root,
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', prompt: '[slice:alpha] Fresh reviewer please' },
      },
      env,
    );
    assert.equal(rootFreshShop.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(rootFreshShop.json?.hookSpecificOutput?.permissionDecisionReason ?? '', /Anti-Shopping/);

    // Register another reviewer rev-other, then root tries AgentSend to rev-other for [slice:alpha] -> DENIED!
    runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'rev-other',
        agent_name: 'rev_other',
        profile_name: 'reviewer',
        parent_agent_id: 'main',
        prompt: '[slice:other] Candidate review',
      },
      env,
    );
    const rootSendShop = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'main',
        agent_role: 'root',
        cwd: root,
        tool_name: 'AgentSend',
        tool_input: { target: 'rev-other', message: '[slice:alpha] Re-review alpha instead' },
      },
      env,
    );
    assert.equal(rootSendShop.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(rootSendShop.json?.hookSpecificOutput?.permissionDecisionReason ?? '', /Anti-Shopping/);

    // Root explicit [REPLACE_UNAVAILABLE_REVIEWER: crashed] -> ALLOWED while PRESERVING rounds === 1!
    const rootReplace = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'main',
        agent_role: 'root',
        cwd: root,
        tool_name: 'AgentRun',
        tool_input: {
          profile: 'reviewer',
          prompt: '[slice:alpha] [REPLACE_UNAVAILABLE_REVIEWER: prior reviewer crashed] R2 recheck.',
        },
      },
      env,
    );
    assert.equal(rootReplace.stdout, '', 'Explicit root replacement of unavailable reviewer must be allowed');
    const afterReplace = readLedgerState({ sessionDir: path.join(root, workspaceId, sessionId), allowCreate: true });
    assert.equal(afterReplace.slices.get('slice:alpha')?.rounds, 1, 'Replacement must preserve prior strike history');

    // --- Probe 3b: Unnamed root reviewer agent-9 gets REQUEST_CHANGES -> next unnamed root dispatch DENIED! ---
    runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-9',
        agent_name: 'reviewer',
        profile_name: 'reviewer',
        parent_agent_id: 'main',
        prompt: 'Candidate review of unnamed root slice',
      },
      env,
    );
    runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-9',
        agent_name: 'reviewer',
        parent_agent_id: 'main',
        profile_name: 'reviewer',
        turn_id: 1,
        response: 'REQUEST_CHANGES\nBlocking defect in unnamed slice',
      },
      env,
    );

    const unnamedShop = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'main',
        agent_role: 'root',
        cwd: root,
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', prompt: 'Fresh unnamed reviewer dispatch' },
      },
      env,
    );
    assert.equal(unnamedShop.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(unnamedShop.json?.hookSpecificOutput?.permissionDecisionReason ?? '', /Anti-Shopping/);
    assert.match(unnamedShop.json?.hookSpecificOutput?.permissionDecisionReason ?? '', /agent-9/);

    // Meanwhile, genuinely disjoint named slices from main are still 100% allowed!
    for (const sliceName of ['rev_slice_1', 'rev_slice_2', 'rev_slice_3']) {
      const ok = runScript(
        PRE_TOOL_HOOK,
        {
          hook_event_name: 'PreToolUse',
          workspace_id: workspaceId,
          session_id: sessionId,
          agent_id: 'main',
          agent_role: 'root',
          cwd: root,
          tool_name: 'AgentRun',
          tool_input: { profile: 'reviewer', name: sliceName, prompt: `Candidate review for ${sliceName}` },
        },
        env,
      );
      assert.equal(ok.stdout, '', `Named disjoint slice ${sliceName} must be allowed`);
    }

    // Root R3 on agent-9 after 2nd REQUEST_CHANGES -> DENIED until SURFACE_PIVOT
    runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-9',
        agent_name: 'reviewer',
        parent_agent_id: 'main',
        profile_name: 'reviewer',
        turn_id: 2,
        response: 'REQUEST_CHANGES\nR2 still failing',
      },
      env,
    );
    const rootR3Blocked = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'main',
        agent_role: 'root',
        cwd: root,
        tool_name: 'AgentRun',
        tool_input: { resume: 'agent-9', prompt: 'Try R3 patch' },
      },
      env,
    );
    assert.equal(rootR3Blocked.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(rootR3Blocked.json?.hookSpecificOutput?.permissionDecisionReason ?? '', /SURFACE_PIVOT/);

    const rootPivotOk = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'main',
        agent_role: 'root',
        cwd: root,
        tool_name: 'AgentRun',
        tool_input: { resume: 'agent-9', prompt: '[SURFACE_PIVOT: library_swap] Swapped to mature parser.' },
      },
      env,
    );
    assert.equal(rootPivotOk.stdout, '');

    // Subagent resumes by stable AgentRun.name alias even when SubagentStart reported agent_id + agent_name="reviewer"
    runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'impl-alias',
        agent_role: 'subagent',
        cwd: root,
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', name: 'my_rev_alias', prompt: '[slice:alias-test] R1 candidate review' },
      },
      env,
    );
    runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-97-sim',
        agent_name: 'reviewer',
        profile_name: 'reviewer',
        parent_agent_id: 'impl-alias',
        prompt: '[slice:alias-test] R1 candidate review',
      },
      env,
    );
    runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-97-sim',
        agent_name: 'reviewer',
        parent_agent_id: 'impl-alias',
        profile_name: 'reviewer',
        turn_id: 1,
        response: 'REQUEST_CHANGES\nR1 fix required',
      },
      env,
    );
    const resumeByName = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'impl-alias',
        agent_role: 'subagent',
        cwd: root,
        tool_name: 'AgentRun',
        tool_input: { resume: 'my_rev_alias', prompt: '[slice:alias-test] R2 focused recheck' },
      },
      env,
    );
    assert.equal(resumeByName.stdout, '', 'Resuming the exact same reviewer by its AgentRun.name alias must be allowed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('F4: concurrent PreToolUse processes for the same slice admit EXACTLY ONE via atomic reservation', async () => {
  const root = makeTempDir('kiki-anti-slop-f4-');
  const workspaceId = 'wd_f4';
  const sessionId = 'sess_f4';
  const env = { KIKI_SESSION_LEDGER_ROOT: root };
  try {
    const p1 = runScriptAsync(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'main',
        agent_role: 'root',
        cwd: root,
        tool_call_id: 'call-race-1',
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', prompt: '[slice:race-target] Candidate review A' },
      },
      env,
    );
    const p2 = runScriptAsync(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'main',
        agent_role: 'root',
        cwd: root,
        tool_call_id: 'call-race-2',
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', prompt: '[slice:race-target] Candidate review B' },
      },
      env,
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    const admitted = [r1, r2].filter((r) => r.stdout === '');
    const denied = [r1, r2].filter((r) => r.json?.hookSpecificOutput?.permissionDecision === 'deny');

    assert.equal(admitted.length, 1, 'Exactly one concurrent dispatch must be admitted');
    assert.equal(denied.length, 1, 'Exactly one concurrent dispatch must be denied');
    assert.match(denied[0].json.hookSpecificOutput.permissionDecisionReason, /Concurrent Admission Guard/);

    // SubagentStart + SubagentStop releases the in-flight reservation so R2 resume can proceed.
    runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'rev-race-1',
        profile_name: 'reviewer',
        parent_agent_id: 'main',
        prompt: '[slice:race-target] Candidate review A',
      },
      env,
    );
    runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'rev-race-1',
        parent_agent_id: 'main',
        profile_name: 'reviewer',
        turn_id: 1,
        response: 'REQUEST_CHANGES\nF1 issue',
      },
      env,
    );

    const r2AfterRelease = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'main',
        agent_role: 'root',
        cwd: root,
        tool_call_id: 'call-race-r2',
        tool_name: 'AgentRun',
        tool_input: { resume: 'rev-race-1', prompt: '[slice:race-target] R2 focused recheck' },
      },
      env,
    );
    assert.equal(r2AfterRelease.stdout, '', 'R2 resume must be admitted after SubagentStop releases reservation');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('PreToolUse(AgentRun): RSI-3 blocks newly added internal ./, #/, and @/ vi.mock in git diff HEAD and untracked tests', () => {
  const repo = makeTempDir('kiki-anti-slop-mock-');
  const ledgerRoot = path.join(repo, '.ledger');
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src', 'app.test.ts'), 'export const baseline = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

    writeFileSync(
      path.join(repo, 'src', 'app.test.ts'),
      "import { vi } from 'vitest';\nvi.mock('./store', () => ({ get: () => 1 }));\nexport const baseline = 1;\n",
      'utf8',
    );
    const blocked = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: 'wd_git',
        session_id: 'sess_git',
        agent_id: 'main',
        agent_role: 'root',
        cwd: repo,
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', name: 'rev_mock_1', prompt: 'Candidate review of src/app.test.ts' },
      },
      { KIKI_SESSION_LEDGER_ROOT: ledgerRoot },
    );
    assert.equal(blocked.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(blocked.json?.hookSpecificOutput?.permissionDecisionReason ?? '', /src\/app\.test\.ts:2/);

    // Remove relative mock -> allowed
    writeFileSync(path.join(repo, 'src', 'app.test.ts'), 'export const baseline = 2;\n', 'utf8');
    const allowed = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: 'wd_git',
        session_id: 'sess_git',
        agent_id: 'main',
        agent_role: 'root',
        cwd: repo,
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', name: 'rev_mock_1', prompt: 'Candidate review of src/app.test.ts' },
      },
      { KIKI_SESSION_LEDGER_ROOT: ledgerRoot },
    );
    assert.equal(allowed.stdout, '');

    // Untracked test with @/ alias vi.mock -> blocked
    writeFileSync(path.join(repo, 'src', 'alias.spec.ts'), "vi.mock('@/internal/db', () => ({}));\n", 'utf8');
    const aliasBlocked = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: 'wd_git',
        session_id: 'sess_git',
        agent_id: 'main',
        agent_role: 'root',
        cwd: repo,
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', name: 'rev_mock_2', prompt: 'Candidate review with @/ alias mock' },
      },
      { KIKI_SESSION_LEDGER_ROOT: ledgerRoot },
    );
    assert.equal(aliasBlocked.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(aliasBlocked.json?.hookSpecificOutput?.permissionDecisionReason ?? '', /src\/alias\.spec\.ts:1/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('R1 KILLED core premise immediately blocks R2 patching on [slice:<id>] until explicit root SURFACE_PIVOT', () => {
  const root = makeTempDir('kiki-anti-slop-killed-');
  const env = { KIKI_SESSION_LEDGER_ROOT: root };
  try {
    runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: 'wd_kill',
        session_id: 'sess_kill',
        agent_id: 'rev-kill-1',
        profile_name: 'reviewer',
        parent_agent_id: 'main',
        prompt: '[slice:parser-v2] Candidate review of parser v2 implementation.',
      },
      env,
    );
    runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: 'wd_kill',
        session_id: 'sess_kill',
        agent_id: 'rev-kill-1',
        parent_agent_id: 'main',
        profile_name: 'reviewer',
        turn_id: 1,
        response: 'KILLED\nCore premise refuted by upstream protocol specification.',
      },
      env,
    );

    const blockedR2 = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: 'wd_kill',
        session_id: 'sess_kill',
        agent_id: 'main',
        agent_role: 'root',
        cwd: root,
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', prompt: '[slice:parser-v2] Try patching wording for R2' },
      },
      env,
    );
    assert.equal(blockedR2.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(blockedR2.json?.hookSpecificOutput?.permissionDecisionReason ?? '', /KILLED/);

    const pivotR2 = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: 'wd_kill',
        session_id: 'sess_kill',
        agent_id: 'main',
        agent_role: 'root',
        cwd: root,
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', prompt: '[slice:parser-v2] [SURFACE_PIVOT: negative_boundary] Review honest negative report.' },
      },
      env,
    );
    assert.equal(pivotR2.stdout, '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SubagentStop (F5): verdict parser accuracy & structural RSI-6/8 proof gates reject bare keyword name-dropping', () => {
  // 1. Verdict classification unit checks
  assert.equal(parseReviewerVerdict('APPROVE\nAll checks passed.').verdict, 'APPROVE');
  assert.equal(parseReviewerVerdict('**REQUEST_CHANGES**\nF1: crash on empty input').verdict, 'REQUEST_CHANGES');
  assert.equal(parseReviewerVerdict('KILLED\nPrior art already published in 1989.').verdict, 'KILLED');
  assert.equal(parseReviewerVerdict('**Frame verdict: revise before implementation.**\nREQUEST_CHANGES').verdict, 'INCONCLUSIVE');
  assert.equal(parseReviewerVerdict('APPROVE (F1 closed; whole slice not yet approved)').verdict, 'INCONCLUSIVE');
  assert.equal(parseReviewerVerdict('> REQUEST_CHANGES\n> example quote only').verdict, 'INCONCLUSIVE');
  assert.equal(parseReviewerVerdict('').verdict, 'INCONCLUSIVE');

  const root = makeTempDir('kiki-anti-slop-stop-');
  const env = { KIKI_SESSION_LEDGER_ROOT: root };
  try {
    // F5 Probe A: bare "WebSearch" + "检索回执" with global scarcity claim -> MUST BLOCK!
    const probeA = runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: 'wd_s',
        session_id: 'sess_s',
        agent_id: 'res-probe-a',
        profile_name: 'researcher',
        turn_id: 1,
        stop_hook_active: false,
        response: '我用 WebSearch 查了，全网只有 1 页结果，检索回执已核对，未发现其他实现。',
      },
      env,
    );
    assert.equal(probeA.json?.decision, 'block', 'Bare WebSearch/检索回执 name-dropping must NOT bypass RSI-6');
    assert.match(probeA.json?.reason ?? '', /RSI-6/);

    // Same agent with stop_hook_active: true -> 1-shot guard does not loop
    const stopActivePass = runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: 'wd_s',
        session_id: 'sess_s',
        agent_id: 'res-probe-a',
        profile_name: 'researcher',
        turn_id: 1,
        stop_hook_active: true,
        response: '整理完毕：这份试卷仅 1 页。',
      },
      env,
    );
    assert.equal(stopActivePass.stdout, '');

    // Structural RSI-6 completeness receipt (replies count + URL + total page + artifact) -> ALLOWED
    const scarcityProofOk = runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: 'wd_s',
        session_id: 'sess_s',
        agent_id: 'res-proof',
        profile_name: 'researcher',
        turn_id: 1,
        stop_hook_active: false,
        response: '已展开推主自评（replies=0，https://example.test/post/1），原卷共 1 页（page_01.jpg，1/1），仅 1 页。',
      },
      env,
    );
    assert.equal(scarcityProofOk.stdout, '');

    // Honest scoped local wording -> ALLOWED
    const scarcityScoped = runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: 'wd_s',
        session_id: 'sess_s',
        agent_id: 'res-scoped',
        profile_name: 'researcher',
        turn_id: 1,
        stop_hook_active: false,
        response: '仅就本次已检帖子可见仅 1 页（replies unavailable，未展开回复，尚未核实全网）。',
      },
      env,
    );
    assert.equal(scarcityScoped.stdout, '');

    // F5 Probe B: bare "frame-diff" noun with exit 0 + physical assertion -> MUST BLOCK!
    const probeB = runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: 'wd_s',
        session_id: 'sess_s',
        agent_id: 'op-probe-b',
        profile_name: 'operator',
        turn_id: 1,
        stop_hook_active: false,
        response: 'frame-diff 已检查，串口已下发 exit 0，光机已亮。',
      },
      env,
    );
    assert.equal(probeB.json?.decision, 'block', 'Bare frame-diff mention without value or image artifact must NOT bypass RSI-8');
    assert.match(probeB.json?.reason ?? '', /RSI-8/);

    // Structural RSI-8 measured observation (ΔLuma numeric delta + image artifact) -> ALLOWED
    const physMeasuredOk = runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: 'wd_s',
        session_id: 'sess_s',
        agent_id: 'op-measured',
        profile_name: 'operator',
        turn_id: 1,
        stop_hook_active: false,
        response: '串口已下发（exit 0），经摄像头前后帧对比（before.png -> after.png，ΔLuma = +42.6），确认光机已亮。',
      },
      env,
    );
    assert.equal(physMeasuredOk.stdout, '');

    // Honest non-observation -> ALLOWED
    const physHonest = runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: 'wd_s',
        session_id: 'sess_s',
        agent_id: 'op-honest',
        profile_name: 'operator',
        turn_id: 1,
        stop_hook_active: false,
        response: '串口命令已下发（exit 0），command accepted, physical state not observed（无摄像头回读）。',
      },
      env,
    );
    assert.equal(physHonest.stdout, '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SSH remote cwd and non-local execution_target Fail-Open cleanly across Edit and AgentRun hooks', () => {
  const sshEdit = runScript(
    PRE_TOOL_HOOK,
    {
      hook_event_name: 'PreToolUse',
      session_id: 'sess-ssh-1',
      cwd: 'ssh://build-host/Users/developer/repo',
      execution_target: 'ssh:build-host',
      tool_name: 'Write',
      tool_input: {
        path: '/Users/developer/repo/src/bad.ts',
        content: 'export const x = (1 as unknown as string);\n',
      },
    },
    { KIKI_ANTI_SLOP_MODE: 'strict' },
  );
  assert.equal(sshEdit.stdout, '', 'SSH remote Write must fail-open cleanly');

  const sshReview = runScript(PRE_TOOL_HOOK, {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-ssh-1',
    cwd: 'ssh://build-host/Users/developer/repo',
    execution_target: 'ssh:build-host',
    agent_id: 'main',
    agent_role: 'root',
    tool_name: 'AgentRun',
    tool_input: { profile: 'reviewer', prompt: 'Candidate review on remote SSH host' },
  });
  assert.equal(sshReview.stdout, '', 'SSH remote AgentRun must fail-open without running local git');
});

test('B1: real Kiki wire schema (subagent.spawned.subagentId without ownerTurnId + message.source.turnId) binds exact turn and excludes later turns', () => {
  const root = makeTempDir('kiki-anti-slop-b1-');
  const workspaceId = 'wd_b1';
  const sessionId = 'sess_b1';
  const sessionDir = path.join(root, workspaceId, sessionId);
  const mainDir = path.join(sessionDir, 'agents', 'main');
  try {
    mkdirSync(mainDir, { recursive: true });
    const wireLines = [
      JSON.stringify({
        type: 'context.append_message',
        message: {
          role: 'user',
          origin: { kind: 'user' },
          source: { turnId: 10 },
          content: [{ type: 'text', text: 'Ship real B1 ground truth binder with zero mocks.' }],
        },
      }),
      // Exact real Kiki schema from mirrorAgentRun.ts: subagentId + name, NO agentId, NO ownerTurnId, NO turnId!
      JSON.stringify({
        type: 'subagent.spawned',
        subagentId: 'agent-impl-1',
        subagentName: 'implementer',
        name: 'my_impl',
        parentToolCallId: 'call_10',
        runInBackground: true,
      }),
      // Later unrelated turn t11
      JSON.stringify({
        type: 'context.append_message',
        delivery: { turnId: 11 },
        message: {
          role: 'user',
          origin: { kind: 'user' },
          content: [{ type: 'text', text: 'UNRELATED_T11_MESSAGE: buy coffee beans.' }],
        },
      }),
    ].join('\n');
    writeFileSync(path.join(mainDir, 'wire.jsonl'), `${wireLines}\n`, 'utf8');

    const gt = extractWireGroundTruth(sessionDir, { parentAgentId: 'agent-impl-1' });
    assert.equal(gt.bound, true, 'Must bind via subagent.spawned.subagentId + lastSeenTurnId from message.source.turnId');
    assert.equal(gt.boundTurnId, 10);
    assert.equal(gt.status, 'BOUND_TO_DISPATCH_TURN');
    assert.equal(gt.messages.length, 1);
    assert.match(gt.messages[0].rendered, /Ship real B1 ground truth binder/);
    assert.doesNotMatch(gt.messages[0].rendered, /UNRELATED_T11_MESSAGE/);

    const env = { KIKI_SESSION_LEDGER_ROOT: root };
    const startRes = runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: 'agent-rev-b1',
        agent_name: 'reviewer',
        profile_name: 'reviewer',
        parent_agent_id: 'agent-impl-1',
        prompt: 'Candidate review without manual [human_turn:10] tag.',
      },
      env,
    );
    assert.match(startRes.json?.message ?? '', /BOUND_TO_DISPATCH_TURN/);
    assert.match(startRes.json?.message ?? '', /Ship real B1 ground truth binder/);
    assert.doesNotMatch(startRes.json?.message ?? '', /UNRELATED_T11_MESSAGE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('B2: named root reviewer lifecycle (wire subagent.spawned AND pending-dispatch fallback) avoids split-brain lock/rounds/unnamed pollution', () => {
  for (const mode of ['with_wire', 'without_wire']) {
    const root = makeTempDir(`kiki-anti-slop-b2-${mode}-`);
    const workspaceId = 'wd_b2';
    const sessionId = `sess_b2_${mode}`;
    const sessionDir = path.join(root, workspaceId, sessionId);
    const env = { KIKI_SESSION_LEDGER_ROOT: root };
    try {
      // 1. PreToolUse: main spawns named reviewer `custom_rev`
      const pre1 = runScript(
        PRE_TOOL_HOOK,
        {
          hook_event_name: 'PreToolUse',
          workspace_id: workspaceId,
          session_id: sessionId,
          agent_id: 'main',
          agent_role: 'root',
          cwd: root,
          tool_call_id: 'call-b2-1',
          tool_name: 'AgentRun',
          tool_input: { profile: 'reviewer', name: 'custom_rev', prompt: 'Candidate review R1 for custom_rev' },
        },
        env,
      );
      assert.equal(pre1.stdout, '');

      if (mode === 'with_wire') {
        const mainDir = path.join(sessionDir, 'agents', 'main');
        mkdirSync(mainDir, { recursive: true });
        writeFileSync(
          path.join(mainDir, 'wire.jsonl'),
          [
            JSON.stringify({
              type: 'turn.prompt',
              turnId: 5,
              origin: { kind: 'user' },
              input: [{ type: 'text', text: 'Audit Slice B2 cleanly.' }],
            }),
            JSON.stringify({
              type: 'subagent.spawned',
              subagentId: 'agent-202',
              subagentName: 'reviewer',
              name: 'custom_rev',
              parentToolCallId: 'call-b2-1',
              runInBackground: true,
            }),
          ].join('\n') + '\n',
          'utf8',
        );
      }

      // 2. SubagentStart: Kiki passes agent_id="agent-202", agent_name="reviewer" (NOT "custom_rev")
      const start1 = runScript(
        SUBAGENT_START_HOOK,
        {
          hook_event_name: 'SubagentStart',
          workspace_id: workspaceId,
          session_id: sessionId,
          agent_id: 'agent-202',
          agent_name: 'reviewer',
          profile_name: 'reviewer',
          parent_agent_id: 'main',
          prompt: 'Candidate review R1 for custom_rev',
        },
        env,
      );
      assert.match(start1.json?.message ?? '', /SLICE_LINEAGE: reviewer:custom_rev \(named_reviewer\)/);

      // 3. SubagentStop (R1 REQUEST_CHANGES) -> MUST release lock for `reviewer:custom_rev` and record rounds=1 on `reviewer:custom_rev`
      const stop1 = runScript(
        SUBAGENT_STOP_HOOK,
        {
          hook_event_name: 'SubagentStop',
          workspace_id: workspaceId,
          session_id: sessionId,
          agent_id: 'agent-202',
          agent_name: 'reviewer',
          parent_agent_id: 'main',
          profile_name: 'reviewer',
          turn_id: 1,
          response: 'REQUEST_CHANGES\nF1: missing boundary check in B2.',
        },
        env,
      );
      assert.equal(stop1.stdout, '');

      // 4. Immediate (<1s) R2 resume by custom name MUST succeed (lock released!)
      const pre2 = runScript(
        PRE_TOOL_HOOK,
        {
          hook_event_name: 'PreToolUse',
          workspace_id: workspaceId,
          session_id: sessionId,
          agent_id: 'main',
          agent_role: 'root',
          cwd: root,
          tool_call_id: 'call-b2-2',
          tool_name: 'AgentRun',
          tool_input: { resume: 'custom_rev', prompt: 'R2 focused recheck for F1.' },
        },
        env,
      );
      assert.equal(pre2.stdout, '', `[${mode}] Immediate R2 resume of custom_rev must not be blocked by stale lock`);

      // 5. R2 SubagentStart injects R2 Incremental Recheck Lock with R1 summary!
      const start2 = runScript(
        SUBAGENT_START_HOOK,
        {
          hook_event_name: 'SubagentStart',
          workspace_id: workspaceId,
          session_id: sessionId,
          agent_id: 'agent-202',
          agent_name: 'reviewer',
          profile_name: 'reviewer',
          parent_agent_id: 'main',
          prompt: 'R2 focused recheck for F1.',
        },
        env,
      );
      assert.match(start2.json?.message ?? '', /R2_INCREMENTAL_RECHECK_LOCK/);
      assert.match(start2.json?.message ?? '', /missing boundary check in B2/);

      // 6. R2 REQUEST_CHANGES -> R3 resume MUST be DENIED by 2-strike circuit breaker!
      runScript(
        SUBAGENT_STOP_HOOK,
        {
          hook_event_name: 'SubagentStop',
          workspace_id: workspaceId,
          session_id: sessionId,
          agent_id: 'agent-202',
          agent_name: 'reviewer',
          parent_agent_id: 'main',
          profile_name: 'reviewer',
          turn_id: 2,
          response: 'REQUEST_CHANGES\nF1 still broken in R2.',
        },
        env,
      );
      const pre3 = runScript(
        PRE_TOOL_HOOK,
        {
          hook_event_name: 'PreToolUse',
          workspace_id: workspaceId,
          session_id: sessionId,
          agent_id: 'main',
          agent_role: 'root',
          cwd: root,
          tool_call_id: 'call-b2-3',
          tool_name: 'AgentRun',
          tool_input: { resume: 'custom_rev', prompt: 'R3 patch attempt' },
        },
        env,
      );
      assert.equal(pre3.json?.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(pre3.json?.hookSpecificOutput?.permissionDecisionReason ?? '', /2-Strike Circuit Breaker/);

      // 7. Subsequent UNNAMED root review on another slice MUST NOT be falsely blocked (custom_rev was named, not unnamed!)
      const otherUnnamed = runScript(
        PRE_TOOL_HOOK,
        {
          hook_event_name: 'PreToolUse',
          workspace_id: workspaceId,
          session_id: sessionId,
          agent_id: 'main',
          agent_role: 'root',
          cwd: root,
          tool_call_id: 'call-other-unnamed',
          tool_name: 'AgentRun',
          tool_input: { profile: 'reviewer', prompt: 'Independent review of another slice' },
        },
        env,
      );
      assert.equal(otherUnnamed.stdout, '', `[${mode}] Unrelated unnamed root review must not be blocked by named custom_rev rejection`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('Root Stop hook: 0ms no-op without response; 1-shot RSI-6/RSI-8 guard when response is present', () => {
  const root = makeTempDir('kiki-anti-slop-root-stop-');
  const env = { KIKI_SESSION_LEDGER_ROOT: root };
  try {
    // 1. Pre-restart binary without response field -> clean silent no-op
    const noResp = runScript(
      ROOT_STOP_HOOK,
      {
        hook_event_name: 'Stop',
        workspace_id: 'wd_rs',
        session_id: 'sess_rs',
        turn_id: 1,
        stop_hook_active: false,
      },
      env,
    );
    assert.equal(noResp.stdout, '');

    // 2. Root response with unbacked global scarcity claim -> 1-shot block
    const scarcityBlock = runScript(
      ROOT_STOP_HOOK,
      {
        hook_event_name: 'Stop',
        workspace_id: 'wd_rs',
        session_id: 'sess_rs',
        turn_id: 2,
        stop_hook_active: false,
        response: '查完确认：全网只有 1 页，检索回执已看，零撞车。',
      },
      env,
    );
    assert.equal(scarcityBlock.json?.decision, 'block');
    assert.match(scarcityBlock.json?.reason ?? '', /RSI-6/);

    // 3. Same turn with stop_hook_active: true -> silent pass (1-shot only)
    const retryPass = runScript(
      ROOT_STOP_HOOK,
      {
        hook_event_name: 'Stop',
        workspace_id: 'wd_rs',
        session_id: 'sess_rs',
        turn_id: 2,
        stop_hook_active: true,
        response: '查完确认：全网只有 1 页。',
      },
      env,
    );
    assert.equal(retryPass.stdout, '');

    // 4. Root response with exit 0 unobserved physical claim (matching 亮起/完成) -> 1-shot block
    const physBlock = runScript(
      ROOT_STOP_HOOK,
      {
        hook_event_name: 'Stop',
        workspace_id: 'wd_rs',
        session_id: 'sess_rs',
        turn_id: 3,
        stop_hook_active: false,
        response: '串口已下发（exit 0），光机已正常亮起，真机已顺利完成切换。',
      },
      env,
    );
    assert.equal(physBlock.json?.decision, 'block');
    assert.match(physBlock.json?.reason ?? '', /RSI-8/);

    // 5. Honest root response -> passes cleanly
    const honestPass = runScript(
      ROOT_STOP_HOOK,
      {
        hook_event_name: 'Stop',
        workspace_id: 'wd_rs',
        session_id: 'sess_rs',
        turn_id: 4,
        stop_hook_active: false,
        response: '串口已下发（exit 0），仅确认命令已发送，物理状态未观测。',
      },
      env,
    );
    assert.equal(honestPass.stdout, '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reviewHarness defaults to "off": all review & stop hooks fail-open silently with zero ledger I/O', () => {
  const repo = makeTempDir('kiki-anti-slop-off-');
  const ledgerRoot = path.join(repo, '.ledger');
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src', 'app.test.ts'), "vi.mock('./internal', () => ({}));\n", 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    writeFileSync(path.join(repo, 'src', 'app.test.ts'), "vi.mock('./internal', () => ({}));\nvi.mock('./second', () => ({}));\n", 'utf8');

    const offEnv = {
      KIKI_HOME: '',
      KIKI_ANTI_SLOP_REVIEW_HARNESS: '',
      KIKI_SESSION_LEDGER_ROOT: ledgerRoot,
    };

    // 1. PreToolUse(AgentRun) with internal vi.mock in diff -> silent pass
    const preRes = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: 'wd_off',
        session_id: 'sess_off',
        agent_id: 'main',
        agent_role: 'root',
        cwd: repo,
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', prompt: '[slice:off-test] Candidate review' },
      },
      offEnv,
    );
    assert.equal(preRes.stdout, '', 'Default reviewHarness=off must silently allow AgentRun');

    // 2. SubagentStart -> silent pass, zero injection
    const startRes = runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: 'wd_off',
        session_id: 'sess_off',
        agent_id: 'rev-off-1',
        profile_name: 'reviewer',
        parent_agent_id: 'main',
        prompt: '[slice:off-test] Candidate review',
      },
      offEnv,
    );
    assert.equal(startRes.stdout, '', 'Default reviewHarness=off must not inject SubagentStart ground truth');

    // 3. SubagentStop on execution child with unbacked scarcity & physical claims -> silent pass
    const subStopRes = runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: 'wd_off',
        session_id: 'sess_off',
        agent_id: 'op-off-1',
        profile_name: 'operator',
        turn_id: 1,
        stop_hook_active: false,
        response: '串口已下发 exit 0，光机已亮，全网只有 1 页。',
      },
      offEnv,
    );
    assert.equal(subStopRes.stdout, '', 'Default reviewHarness=off must not block SubagentStop');

    // 4. Root Stop with unbacked claims -> silent pass
    const rootStopRes = runScript(
      ROOT_STOP_HOOK,
      {
        hook_event_name: 'Stop',
        workspace_id: 'wd_off',
        session_id: 'sess_off',
        turn_id: 1,
        stop_hook_active: false,
        response: '串口已下发 exit 0，光机已正常亮起。',
      },
      offEnv,
    );
    assert.equal(rootStopRes.stdout, '', 'Default reviewHarness=off must not block Root Stop');

    // Zero ledger directory created when reviewHarness=off
    assert.equal(existsSync(path.join(ledgerRoot, 'wd_off', 'sess_off', '.anti-slop-ledger')), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('reviewHarness="warn" emits non-blocking reminders across RSI-3/4/5/6/8/10 without ever denying or blocking', () => {
  const repo = makeTempDir('kiki-anti-slop-warn-');
  const ledgerRoot = path.join(repo, '.ledger');
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src', 'svc.test.ts'), 'export const a = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    writeFileSync(path.join(repo, 'src', 'svc.test.ts'), "vi.mock('./store', () => ({}));\nexport const a = 1;\n", 'utf8');

    const warnEnv = {
      KIKI_HOME: '',
      KIKI_ANTI_SLOP_REVIEW_HARNESS: 'warn',
      KIKI_SESSION_LEDGER_ROOT: ledgerRoot,
    };

    // 1. PreToolUse RSI-3 internal vi.mock -> non-blocking { message }, NEVER deny
    const mockWarn = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: 'wd_warn',
        session_id: 'sess_warn',
        agent_id: 'main',
        agent_role: 'root',
        cwd: repo,
        tool_call_id: 'call-w1',
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', prompt: '[slice:warn-s1] Candidate review' },
      },
      warnEnv,
    );
    assert.equal(mockWarn.json?.hookSpecificOutput, undefined, 'warn mode must not emit permissionDecision deny');
    assert.match(mockWarn.json?.message ?? '', /RSI-3 Pre-Review Gate/);

    // 2. SubagentStart injects packet, then R1 + R2 REQUEST_CHANGES -> R3 PreToolUse warns without denying
    const start1 = runScript(
      SUBAGENT_START_HOOK,
      {
        hook_event_name: 'SubagentStart',
        workspace_id: 'wd_warn',
        session_id: 'sess_warn',
        agent_id: 'rev-w1',
        profile_name: 'reviewer',
        parent_agent_id: 'main',
        prompt: '[slice:warn-s1] Candidate review',
      },
      warnEnv,
    );
    assert.match(start1.json?.message ?? '', /Independent Review Ground-Truth Packet/);

    for (const turnId of [1, 2]) {
      runScript(
        SUBAGENT_STOP_HOOK,
        {
          hook_event_name: 'SubagentStop',
          workspace_id: 'wd_warn',
          session_id: 'sess_warn',
          agent_id: 'rev-w1',
          parent_agent_id: 'main',
          profile_name: 'reviewer',
          turn_id: turnId,
          response: `REQUEST_CHANGES\nRound ${turnId} issue`,
        },
        warnEnv,
      );
    }

    // Clear vi.mock so we isolate RSI-4 2-strike + anti-shopping warning
    writeFileSync(path.join(repo, 'src', 'svc.test.ts'), 'export const a = 2;\n', 'utf8');
    const r3Warn = runScript(
      PRE_TOOL_HOOK,
      {
        hook_event_name: 'PreToolUse',
        workspace_id: 'wd_warn',
        session_id: 'sess_warn',
        agent_id: 'main',
        agent_role: 'root',
        cwd: repo,
        tool_call_id: 'call-w3',
        tool_name: 'AgentRun',
        tool_input: { profile: 'reviewer', prompt: '[slice:warn-s1] Fresh reviewer on R3' },
      },
      warnEnv,
    );
    assert.equal(r3Warn.json?.hookSpecificOutput, undefined, 'warn mode must never deny R3');
    assert.match(r3Warn.json?.message ?? '', /2-Strike Circuit Breaker/);
    assert.match(r3Warn.json?.message ?? '', /Anti-Shopping/);

    // 3. SubagentStop execution child fake claim -> non-blocking { message }, NEVER decision:"block"
    const subStopWarn = runScript(
      SUBAGENT_STOP_HOOK,
      {
        hook_event_name: 'SubagentStop',
        workspace_id: 'wd_warn',
        session_id: 'sess_warn',
        agent_id: 'op-w1',
        profile_name: 'operator',
        turn_id: 1,
        stop_hook_active: false,
        response: '串口已下发 exit 0，光机已亮。',
      },
      warnEnv,
    );
    assert.equal(subStopWarn.json?.decision, undefined, 'warn mode must not block SubagentStop');
    assert.match(subStopWarn.json?.message ?? '', /RSI-8/);

    // 4. Root Stop fake claim -> non-blocking { message }, NEVER decision:"block"
    const rootStopWarn = runScript(
      ROOT_STOP_HOOK,
      {
        hook_event_name: 'Stop',
        workspace_id: 'wd_warn',
        session_id: 'sess_warn',
        turn_id: 2,
        stop_hook_active: false,
        response: '全网只有 1 页，检索回执已看，零撞车。',
      },
      warnEnv,
    );
    assert.equal(rootStopWarn.json?.decision, undefined, 'warn mode must not block Root Stop');
    assert.match(rootStopWarn.json?.message ?? '', /RSI-6/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('config.toml reviewHarness, KIKI_ANTI_SLOP_REVIEW_HARNESS env override, and decoupling from edit mode', () => {
  const dir = makeTempDir('kiki-anti-slop-decouple-');
  const kikiHome = path.join(dir, 'kiki-home');
  const ledgerRoot = path.join(dir, 'ledger');
  const stateDir = path.join(dir, 'state');
  try {
    mkdirSync(kikiHome, { recursive: true });
    writeFileSync(
      path.join(kikiHome, 'config.toml'),
      '[plugin_settings.kiki-anti-slop]\nmode = "off"\nreviewHarness = "enforce"\n',
      'utf8',
    );

    const badEditPayload = {
      hook_event_name: 'PreToolUse',
      session_id: 'sess-decouple',
      cwd: dir,
      tool_name: 'Write',
      tool_input: {
        path: path.join(dir, 'bad.ts'),
        content: 'export const x = (1 as unknown as string);\n',
      },
    };
    const fakeStopPayload = {
      hook_event_name: 'Stop',
      workspace_id: 'wd_dec',
      session_id: 'sess_dec_1',
      turn_id: 1,
      stop_hook_active: false,
      response: '串口已下发 exit 0，光机已正常亮起。',
    };

    // 1. config.toml: mode="off", reviewHarness="enforce" -> edit silent, stop blocks
    const editOff = runScript(PRE_TOOL_HOOK, badEditPayload, {
      KIKI_HOME: kikiHome,
      KIKI_ANTI_SLOP_MODE: '',
      KIKI_ANTI_SLOP_REVIEW_HARNESS: '',
      KIKI_ANTI_SLOP_STATE_DIR: stateDir,
    });
    assert.equal(editOff.stdout, '', 'mode=off must disable edit guardrails even when reviewHarness=enforce');

    const stopEnforceFromToml = runScript(ROOT_STOP_HOOK, fakeStopPayload, {
      KIKI_HOME: kikiHome,
      KIKI_ANTI_SLOP_REVIEW_HARNESS: '',
      KIKI_SESSION_LEDGER_ROOT: ledgerRoot,
    });
    assert.equal(stopEnforceFromToml.json?.decision, 'block', 'reviewHarness=enforce from config.toml must block');

    // 2. Env override KIKI_ANTI_SLOP_REVIEW_HARNESS=off beats config.toml reviewHarness=enforce
    const stopEnvOff = runScript(
      ROOT_STOP_HOOK,
      { ...fakeStopPayload, session_id: 'sess_dec_2' },
      {
        KIKI_HOME: kikiHome,
        KIKI_ANTI_SLOP_REVIEW_HARNESS: 'off',
        KIKI_SESSION_LEDGER_ROOT: ledgerRoot,
      },
    );
    assert.equal(stopEnvOff.stdout, '', 'KIKI_ANTI_SLOP_REVIEW_HARNESS=off must override config.toml enforce');

    // 3. Env override KIKI_ANTI_SLOP_REVIEW_HARNESS=warn beats config.toml reviewHarness=enforce
    const stopEnvWarn = runScript(
      ROOT_STOP_HOOK,
      { ...fakeStopPayload, session_id: 'sess_dec_3' },
      {
        KIKI_HOME: kikiHome,
        KIKI_ANTI_SLOP_REVIEW_HARNESS: 'warn',
        KIKI_SESSION_LEDGER_ROOT: ledgerRoot,
      },
    );
    assert.equal(stopEnvWarn.json?.decision, undefined);
    assert.match(stopEnvWarn.json?.message ?? '', /RSI-8/);

    // 4. Reverse decoupling: mode="strict", reviewHarness="off" -> edit blocks, stop silent
    writeFileSync(
      path.join(kikiHome, 'config.toml'),
      '[plugin_settings.kiki-anti-slop]\nmode = "strict"\nreviewHarness = "off"\n',
      'utf8',
    );
    const editStrict = runScript(PRE_TOOL_HOOK, badEditPayload, {
      KIKI_HOME: kikiHome,
      KIKI_ANTI_SLOP_MODE: '',
      KIKI_ANTI_SLOP_REVIEW_HARNESS: '',
      KIKI_ANTI_SLOP_STATE_DIR: stateDir,
    });
    assert.equal(editStrict.json?.hookSpecificOutput?.permissionDecision, 'deny');

    const stopOffFromToml = runScript(
      ROOT_STOP_HOOK,
      { ...fakeStopPayload, session_id: 'sess_dec_4' },
      {
        KIKI_HOME: kikiHome,
        KIKI_ANTI_SLOP_REVIEW_HARNESS: '',
        KIKI_SESSION_LEDGER_ROOT: ledgerRoot,
      },
    );
    assert.equal(stopOffFromToml.stdout, '', 'reviewHarness=off must remain silent even when mode=strict');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
