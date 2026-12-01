import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolvePluginSettings } from './guardrail-engine.mjs';
import { isFrameAuditPrompt, isRemoteExecution, resolveSessionDir } from './hook-io.mjs';
import {
  appendLedgerEvent,
  findPendingNamedDispatch,
  isRootCaller,
  parseReplaceUnavailableTag,
  parseSurfacePivotTag,
  readLedgerState,
  releaseSliceInflight,
  resolveDispatchSliceKey,
  resolveStartSliceKey,
  resolveStopSliceKey,
  tryReserveSliceInflight,
  withSliceAdmissionLock,
} from './review-ledger.mjs';
import {
  detectAuthorDisclaimers,
  extractContractAnchors,
  extractWireGroundTruth,
  lookupSpawnedSubagentMeta,
} from './wire-ground-truth.mjs';

const MAX_INJECTION_CHARS = 3500;
const GIT_DIFF_TIMEOUT_MS = 400;
const EXECUTION_CHILD_PROFILES = new Set(['implementer', 'frontend', 'researcher', 'operator', 'writer']);
const INTERNAL_VI_MOCK_RE = /\b(?:vi|jest)\.(?:mock|doMock)\s*\(\s*['"](?:\.\.?\/|#\/|@\/)/;
const MAX_UNTRACKED_TEST_BYTES = 256 * 1024;
const MAX_UNTRACKED_TEST_FILES = 20;

export function resolveReviewHarnessMode(env = process.env) {
  return resolvePluginSettings(env).reviewHarness;
}

function isBlindDogfooder(payload) {
  for (const key of ['profile_name', 'profile_id', 'agent_name', 'route_id']) {
    const val = typeof payload?.[key] === 'string' ? payload[key].trim().toLowerCase() : '';
    if (val === 'blind-dogfooder' || val.includes('blind-dogfooder')) {
      return true;
    }
  }
  return false;
}

function isReviewerProfileName(name) {
  if (!name) return false;
  const lower = name.trim().toLowerCase();
  return lower === 'reviewer' || /^reviewer[-_]/.test(lower) || /[-_]reviewer$/.test(lower);
}

function isReviewerPayload(payload, ledger) {
  const profileName = typeof payload?.profile_name === 'string' ? payload.profile_name.trim().toLowerCase() : '';
  const profileId = typeof payload?.profile_id === 'string' ? payload.profile_id.trim().toLowerCase() : '';
  const agentName = typeof payload?.agent_name === 'string' ? payload.agent_name.trim().toLowerCase() : '';
  const agentId = typeof payload?.agent_id === 'string' ? payload.agent_id.trim() : '';

  if (isReviewerProfileName(profileName) || isReviewerProfileName(profileId)) return true;
  if (agentId && ledger?.reviewerAgents?.has(agentId)) return true;
  if (isReviewerProfileName(agentName) && !profileName && !profileId) return true;
  return false;
}

function isTestFilePath(relPath) {
  const lower = relPath.replaceAll('\\', '/').toLowerCase();
  return (
    /(?:^|\/)(?:tests?|__tests__|fixtures)\//.test(lower)
    || /\.(?:test|spec|integration|e2e)\.[a-z0-9]+$/.test(lower)
  );
}

function isJsTsExt(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  return ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts'
    || ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs';
}

/**
 * Fast bounded local git diff scan for newly added internal relative/alias vi.mock / jest.mock in test files.
 * Fails open on non-git dirs, SSH paths, timeouts, or errors.
 */
export function scanAddedInternalViMocks(cwd) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return [];
  if (/^ssh:\/\//i.test(cwd) || /^\\\\/.test(cwd)) return [];
  if (!existsSync(cwd)) return [];

  const startedAt = Date.now();
  const hits = [];

  try {
    const diffOutput = execFileSync('git', ['diff', '--unified=0', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      timeout: GIT_DIFF_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let currentFile = null;
    let newLineNum = 0;

    for (const line of diffOutput.split(/\r?\n/)) {
      if (line.startsWith('+++ b/')) {
        currentFile = line.slice(6).trim();
        continue;
      }
      if (line.startsWith('+++ /dev/null')) {
        currentFile = null;
        continue;
      }
      if (!currentFile || !isTestFilePath(currentFile) || !isJsTsExt(currentFile)) {
        continue;
      }
      if (line.startsWith('@@ ')) {
        const m = /\+(\d+)(?:,(\d+))?/.exec(line);
        newLineNum = m ? Number.parseInt(m[1], 10) : 0;
        continue;
      }
      if (line.startsWith('+') && !line.startsWith('+++')) {
        const code = line.slice(1);
        const trimmed = code.trim();
        const isComment = trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
        if (!isComment && INTERNAL_VI_MOCK_RE.test(code)) {
          hits.push({ file: currentFile, line: newLineNum, snippet: trimmed.slice(0, 120) });
          if (hits.length >= 5) return hits;
        }
        newLineNum += 1;
      }
    }
  } catch {
    return [];
  }

  const remainingMs = GIT_DIFF_TIMEOUT_MS - (Date.now() - startedAt);
  if (remainingMs > 80) {
    try {
      const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
        cwd,
        encoding: 'utf8',
        timeout: remainingMs,
        maxBuffer: 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let scanned = 0;
      for (const rel of untracked.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        if (!isTestFilePath(rel) || !isJsTsExt(rel)) continue;
        if (scanned >= MAX_UNTRACKED_TEST_FILES) break;
        scanned += 1;
        const full = path.join(cwd, rel);
        try {
          const st = statSync(full);
          if (!st.isFile() || st.size > MAX_UNTRACKED_TEST_BYTES) continue;
          const lines = readFileSync(full, 'utf8').split(/\r?\n/);
          for (let i = 0; i < lines.length; i += 1) {
            const trimmed = lines[i].trim();
            if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
            if (INTERNAL_VI_MOCK_RE.test(lines[i])) {
              hits.push({ file: rel, line: i + 1, snippet: trimmed.slice(0, 120) });
              if (hits.length >= 5) return hits;
            }
          }
        } catch {
          continue;
        }
      }
    } catch {
      // Fail-open on untracked scan timeout/error.
    }
  }

  return hits;
}

/**
 * Evaluate SubagentStart: inject provenance-bound human ground truth, disclaimer warnings, and R2 scope lock
 * into candidate reviewers before their first model request. Strictly skips blind-dogfooder & Frame Audit.
 */
export function evaluateSubagentStart(payload, env = process.env) {
  if (!payload || typeof payload !== 'object') return null;
  if (resolveReviewHarnessMode(env) === 'off') return null;
  if (isBlindDogfooder(payload)) return null;

  const sessionInfo = resolveSessionDir(payload, env);
  const ledger = readLedgerState(sessionInfo);

  if (!isReviewerPayload(payload, ledger)) return null;

  const dispatchPrompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  const agentId = typeof payload.agent_id === 'string' ? payload.agent_id.trim() : '';
  const agentName = typeof payload.agent_name === 'string' ? payload.agent_name.trim() : '';
  const parentId = typeof payload.parent_agent_id === 'string' ? payload.parent_agent_id.trim() : '';
  const spawnedMeta = lookupSpawnedSubagentMeta(sessionInfo?.sessionDir ?? null, parentId || 'main', agentId);
  const pendingDispatch = spawnedMeta !== null ? null : findPendingNamedDispatch(ledger, parentId);
  const { sliceKey, lineageKind, resolvedCustomName } = resolveStartSliceKey(payload, ledger, {
    resolvedCustomName: spawnedMeta?.customName ?? null,
    pendingDispatch,
  });
  const frameAudit = isFrameAuditPrompt(dispatchPrompt);

  appendLedgerEvent(sessionInfo, {
    type: 'reviewer_bound',
    sliceKey,
    lineageKind,
    parentAgentId: parentId || null,
    reviewerAgentId: agentId || null,
    reviewerName: resolvedCustomName || agentName || null,
    routeId: typeof payload.route_id === 'string' ? payload.route_id : null,
    profileName: typeof payload.profile_name === 'string' ? payload.profile_name : null,
    isFrameAudit: frameAudit,
  });

  if (frameAudit) return null;

  const sliceState = ledger.slices.get(sliceKey);
  const groundTruth = extractWireGroundTruth(sessionInfo?.sessionDir ?? null, {
    parentAgentId: parentId,
    reviewerAgentId: agentId,
    anchorTurnId: typeof payload.turn_id === 'number' ? payload.turn_id : undefined,
    dispatchPrompt,
  });
  const anchors = extractContractAnchors(dispatchPrompt, groundTruth.messages);
  const disclaimers = detectAuthorDisclaimers(dispatchPrompt);

  const lines = ['[kiki-anti-slop · Independent Review Ground-Truth Packet]'];
  lines.push(`[GROUND_TRUTH_STATUS: ${groundTruth.status}] (${groundTruth.reason})`);
  lines.push(`[SLICE_LINEAGE: ${sliceKey} (${lineageKind})]`);

  if (groundTruth.bound && groundTruth.messages.length > 0) {
    lines.push(`Verbatim human intent / steers bound to dispatch turn t${groundTruth.boundTurnId} (authoritative over author summary):`);
    for (const msg of groundTruth.messages) {
      lines.push(`- ${msg.rendered}`);
    }
  } else {
    lines.push('- Bound human prompt could not be verified from the 512 KiB tail; verify originating human intent directly via HistoryList/HistoryRead({ agent_id: "main" }) before accepting author framing.');
  }

  if (anchors.briefPaths.length > 0 || anchors.presentAnchors.length > 0) {
    const parts = [];
    if (anchors.briefPaths.length > 0) parts.push(`BRIEF=${anchors.briefPaths.join(', ')}`);
    if (anchors.presentAnchors.length > 0) parts.push(`present=[${anchors.presentAnchors.join(', ')}]`);
    if (anchors.missingAnchors.length > 0) parts.push(`unmentioned=[${anchors.missingAnchors.join(', ')}]`);
    lines.push(`Contract anchors: ${parts.join(' | ')}`);
  }

  if (disclaimers.length > 0) {
    lines.push('[UNVERIFIED_AUTHOR_DISCLAIMER] Author dispatch contains self-exemption phrasing (zero authority unless backed by verbatim human prompt or frozen BRIEF.md):');
    for (const d of disclaimers) {
      lines.push(`- "${d}"`);
    }
  }

  if (anchors.isVisualContext) {
    lines.push('[VISUAL_AUDIT_REMINDER] Compare donor_refs side-by-side and open native 1:1 region crops on high-risk areas; visible degradation overrides scalar metrics.');
  }

  if (sliceState && sliceState.rounds === 1) {
    lines.push('[R2_INCREMENTAL_RECHECK_LOCK] Round-2 recheck ONLY: verify whether Round-1 blocking findings are closed and whether the R1->R2 diff introduced regressions. Do NOT introduce unrelated nitpicks on untouched files.');
    if (sliceState.lastBlockingSummary) {
      lines.push(`R1 blocking summary: ${sliceState.lastBlockingSummary}`);
    }
  }

  let message = lines.join('\n');
  if (message.length > MAX_INJECTION_CHARS) {
    message = `${message.slice(0, MAX_INJECTION_CHARS - 16)}\n[...truncated]`;
  }
  return { message };
}

function makeDeny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

/**
 * Evaluate PreToolUse on AgentRun / AgentSend:
 * - Atomic per-slice admission lock & in-flight reservation (F4).
 * - Unified anti-shopping & 2-strike / post-KILLED circuit breaker for BOTH root and subagents (F2, F3).
 * - RSI-3 local internal relative/alias vi.mock pre-review diff check.
 */
export function evaluateAgentDispatchPreToolUse(payload, env = process.env) {
  if (!payload || typeof payload !== 'object') return null;
  const harnessMode = resolveReviewHarnessMode(env);
  if (harnessMode === 'off') return null;
  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  if (toolName !== 'AgentRun' && toolName !== 'AgentSend') return null;

  const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : null;
  if (!toolInput) return null;

  const sessionInfo = resolveSessionDir(payload, env);
  const preLedger = readLedgerState(sessionInfo);

  const promptText = toolName === 'AgentRun'
    ? (typeof toolInput.prompt === 'string' ? toolInput.prompt : '')
    : (typeof toolInput.message === 'string' ? toolInput.message : '');

  let targetsReviewer = false;
  let boundReviewer = null;

  if (toolName === 'AgentRun') {
    const profile = typeof toolInput.profile === 'string' ? toolInput.profile.trim().toLowerCase() : '';
    const route = typeof toolInput.route === 'string' ? toolInput.route.trim().toLowerCase() : '';
    const resumeTarget = typeof toolInput.resume === 'string' ? toolInput.resume.trim() : '';
    if (isReviewerProfileName(profile) || isReviewerProfileName(route)) {
      targetsReviewer = true;
    }
    if (resumeTarget && preLedger.reviewerAgents.has(resumeTarget)) {
      targetsReviewer = true;
      boundReviewer = preLedger.reviewerAgents.get(resumeTarget);
    }
  } else if (toolName === 'AgentSend') {
    const sendTarget = typeof toolInput.target === 'string' ? toolInput.target.trim() : '';
    if (sendTarget && preLedger.reviewerAgents.has(sendTarget)) {
      targetsReviewer = true;
      boundReviewer = preLedger.reviewerAgents.get(sendTarget);
    }
  }

  if (!targetsReviewer) return null;
  if (isFrameAuditPrompt(promptText) || boundReviewer?.isFrameAudit === true) return null;

  const root = isRootCaller(payload);
  const preliminary = resolveDispatchSliceKey(payload, preLedger, promptText);
  const attemptId = typeof payload.tool_call_id === 'string' && payload.tool_call_id.trim()
    ? payload.tool_call_id.trim()
    : `attempt-${process.pid}-${Date.now()}`;

  // Perform ledger read -> policy check -> atomic in-flight reservation -> dispatch append inside per-slice lock.
  const admissionResult = withSliceAdmissionLock(sessionInfo, preliminary.sliceKey, () => {
    const ledger = readLedgerState(sessionInfo);
    const { sliceKey, lineageKind } = resolveDispatchSliceKey(payload, ledger, promptText);
    const sliceState = ledger.slices.get(sliceKey);
    const pivot = parseSurfacePivotTag(promptText);
    const replaceUnavailable = parseReplaceUnavailableTag(promptText);
    const warnings = [];

    const isFreshSpawn = toolName === 'AgentRun' && !(typeof toolInput.resume === 'string' && toolInput.resume.trim());
    const explicitTarget = typeof toolInput.resume === 'string' && toolInput.resume.trim()
      ? toolInput.resume.trim()
      : (typeof toolInput.target === 'string' && toolInput.target.trim() ? toolInput.target.trim() : '');

    if (root && pivot) {
      releaseSliceInflight(sessionInfo, sliceKey);
      appendLedgerEvent(sessionInfo, {
        type: 'surface_pivot',
        sliceKey,
        lineageKind,
        pivotReason: `${pivot.kind}: ${pivot.raw}`,
        callerAgentId: typeof payload.agent_id === 'string' ? payload.agent_id : 'main',
      });
    } else if (sliceState) {
      // 1. Block (or warn in warn mode) R3+ loop or post-KILLED patching for BOTH root and subagent.
      if (sliceState.killedPremise || sliceState.rounds >= 2) {
        const trigger = sliceState.killedPremise
          ? 'core premise was KILLED'
          : `hit ${sliceState.rounds} consecutive REQUEST_CHANGES rounds`;
        const msg = `[kiki-anti-slop · RSI-4 2-Strike Circuit Breaker] Review chain "${sliceKey}" ${trigger}. `
          + 'Local R3+ patching is blocked. Escalate to main for a 3-way surface pivot: '
          + '(1) library_swap (swap underlying library/plugin/topology); '
          + '(2) negative_boundary (close honestly as bounded negative result); '
          + '(3) device_access (pause for missing physical/device observation). '
          + 'Main may authorize a new surface explicitly with [SURFACE_PIVOT: library_swap|negative_boundary|device_access].';
        if (harnessMode === 'enforce') {
          return { deny: makeDeny(msg) };
        }
        warnings.push(msg);
      }

      // 2. Unified Anti-Shopping for BOTH root and subagent after R1 REQUEST_CHANGES.
      const matchesActiveReviewer = Boolean(
        explicitTarget
        && (
          explicitTarget === sliceState.activeReviewerId
          || explicitTarget === sliceState.activeReviewerName
          || sliceState.activeReviewerAliases?.has(explicitTarget)
        ),
      );
      const targetsDifferentReviewer = sliceState.rounds >= 1
        && sliceState.activeReviewerId
        && (isFreshSpawn || (explicitTarget && !matchesActiveReviewer));

      if (targetsDifferentReviewer && !(root && replaceUnavailable)) {
        const unnamedHint = lineageKind === 'unnamed_root_fallback'
          ? ' If this is a genuinely disjoint new slice, supply an explicit [slice:<id>] tag or unique reviewer name.'
          : '';
        const msg = `[kiki-anti-slop · RSI-4 Anti-Shopping] Slice "${sliceKey}" (${lineageKind}) already has reviewer "${sliceState.activeReviewerId}" with ${sliceState.rounds} REQUEST_CHANGES round. `
          + `Do NOT spawn or message a competing reviewer to shop for approval: call AgentRun with resume="${sliceState.activeReviewerId}" for the single R2 focused recheck`
          + `${root ? ' (or include [REPLACE_UNAVAILABLE_REVIEWER: <reason>] to replace a crashed reviewer while preserving strike history).' : ', or return evidence to main.'}${unnamedHint}`;
        if (harnessMode === 'enforce') {
          return { deny: makeDeny(msg) };
        }
        warnings.push(msg);
      }
    }

    // 3. Atomic in-flight reservation prevents concurrent competing admissions on the same slice.
    const reservation = tryReserveSliceInflight(sessionInfo, sliceKey, attemptId, env);
    if (!reservation.reserved) {
      const msg = `[kiki-anti-slop · RSI-4 Concurrent Admission Guard] Slice "${sliceKey}" already has an active in-flight reviewer admission (${reservation.existing?.attemptId ?? 'active'}). `
        + 'Wait for the current review attempt to finish before dispatching another reviewer on this slice.';
      if (harnessMode === 'enforce') {
        return { deny: makeDeny(msg) };
      }
      warnings.push(msg);
    }

    return {
      deny: null,
      warnings,
      sliceKey,
      lineageKind,
      replaceUnavailable: Boolean(root && replaceUnavailable),
      surfacePivot: Boolean(root && pivot),
    };
  });

  if (admissionResult.deny) {
    return admissionResult.deny;
  }

  const dispatchWarnings = [...(admissionResult.warnings ?? [])];

  // 4. Pre-review INTERNAL_VI_MOCK diff check on local non-SSH workspaces (release reservation on deny).
  if (!isRemoteExecution(payload)) {
    const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
    const mockHits = scanAddedInternalViMocks(cwd);
    if (mockHits.length > 0) {
      const details = mockHits.map((h) => `- ${h.file}:${h.line} -> ${h.snippet}`).join('\n');
      const msg = '[kiki-anti-slop · RSI-3 Pre-Review Gate] Newly added internal relative/alias vi.mock detected in git diff HEAD:\n'
        + `${details}\n`
        + 'Remove internal module mocks and verify through the real consumer entrypoint before dispatching reviewer.';
      if (harnessMode === 'enforce') {
        releaseSliceInflight(sessionInfo, admissionResult.sliceKey);
        return makeDeny(msg);
      }
      dispatchWarnings.push(msg);
    }
  }

  const targetName = typeof toolInput.name === 'string' && toolInput.name.trim()
    ? toolInput.name.trim()
    : (typeof toolInput.resume === 'string' && toolInput.resume.trim()
        ? toolInput.resume.trim()
        : (typeof toolInput.target === 'string' ? toolInput.target.trim() : null));

  appendLedgerEvent(sessionInfo, {
    type: 'dispatch',
    sliceKey: admissionResult.sliceKey,
    lineageKind: admissionResult.lineageKind,
    callerAgentId: typeof payload.agent_id === 'string' ? payload.agent_id : null,
    callerRole: root ? 'root' : 'subagent',
    targetName,
    isResume: Boolean(toolInput.resume || toolName === 'AgentSend'),
    surfacePivot: admissionResult.surfacePivot,
    replaceUnavailable: admissionResult.replaceUnavailable,
  });

  if (dispatchWarnings.length > 0) {
    return { message: dispatchWarnings.join('\n\n') };
  }

  return null;
}

/**
 * Parse reviewer verdict strictly from opening non-quoted lines per agents/reviewer.md contract.
 * Excludes Frame Audit prose, finding-only partial approvals, quoted examples, and empty/interrupted output.
 */
export function parseReviewerVerdict(response) {
  if (typeof response !== 'string') {
    return { verdict: 'INCONCLUSIVE', isWholeSlice: false, blockingSummary: '' };
  }
  const trimmed = response.trim();
  if (trimmed.length < 6) {
    return { verdict: 'INCONCLUSIVE', isWholeSlice: false, blockingSummary: '' };
  }

  const rawLines = trimmed.split(/\r?\n/);
  const candidateLines = [];
  let inCodeBlock = false;
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (line.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock || !line || line.startsWith('>')) continue;
    candidateLines.push(line);
    if (candidateLines.length >= 6) break;
  }

  if (candidateLines.length === 0) {
    return { verdict: 'INCONCLUSIVE', isWholeSlice: false, blockingSummary: '' };
  }

  const openingBlock = candidateLines.join('\n');
  if (/\bframe\s+verdict\b/i.test(openingBlock)
    || /\bframe\s+(?:holds|needs\s+revision|lacks\s+decisive)\b/i.test(openingBlock)
    || /(?:前置定标|框架审计结论|Frame\s*Audit\s*结论)/i.test(openingBlock)) {
    return { verdict: 'INCONCLUSIVE', isWholeSlice: false, blockingSummary: '' };
  }

  const firstClean = candidateLines[0]
    .replace(/^#+\s*/, '')
    .replace(/^\*\*|\*\*$/g, '')
    .replace(/^`|`$/g, '')
    .replace(/^[\[\(【]\s*|\s*[\]\)】]$/g, '')
    .trim();

  const partialWholeSliceRe = /(?:whole\s+slice\s+not\s+yet\s+approved|not\s+yet\s+approved|finding[- ]only|partial\s+recheck|整片尚未|未整片签收|仅关闭单项|局部闭合)/i;
  const isPartial = partialWholeSliceRe.test(openingBlock);

  const summary = trimmed.replace(/\s+/g, ' ').slice(0, 760);

  if (/^(?:(?:verdict|结论)\s*[:：]\s*)?(?:CORE_PREMISE_)?KILLED\b/i.test(firstClean)) {
    return { verdict: 'KILLED', isWholeSlice: true, blockingSummary: summary };
  }

  if (/^(?:(?:verdict|结论)\s*[:：]\s*)?REQUEST_CHANGES\b/i.test(firstClean)) {
    return { verdict: 'REQUEST_CHANGES', isWholeSlice: true, blockingSummary: summary };
  }

  if (/^(?:(?:verdict|结论)\s*[:：]\s*)?APPROVE\b/i.test(firstClean)) {
    if (isPartial || /\bREQUEST_CHANGES\b/i.test(firstClean)) {
      return { verdict: 'INCONCLUSIVE', isWholeSlice: false, blockingSummary: '' };
    }
    return { verdict: 'APPROVE', isWholeSlice: true, blockingSummary: '' };
  }

  return { verdict: 'INCONCLUSIVE', isWholeSlice: false, blockingSummary: '' };
}

function stripFencedBlocksAndQuotes(text) {
  const out = [];
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n');
}

function hasStructuralCompletenessEvidence(prose) {
  const hasUrlOrArtifact = /https?:\/\/\S+|\b[\w./-]+\.(?:png|jpe?g|webp|pdf|json|md|csv)\b/i.test(prose);
  const hasReplyCountAndSource = /(?:replies|回复数?|自评数?)\s*(?:=|:|：)\s*\d+/i.test(prose) && hasUrlOrArtifact;
  const hasTotalPagesAndCheck = /共\s*\d+\s*页/.test(prose) && (/(?:\d+\s*\/\s*\d+|page[_-]?\d+|第\s*\d+\s*页)/.test(prose) || hasUrlOrArtifact);
  const hasQueryAndHitsAndSource = /(?:hits?|命中|结果数?)\s*(?:=|:|：)\s*\d+/i.test(prose) && hasUrlOrArtifact;
  return hasReplyCountAndSource || hasTotalPagesAndCheck || hasQueryAndHitsAndSource;
}

function hasStructuralObservationEvidence(prose) {
  const hasNumericDelta = /(?:ΔLuma|delta[- ]?luma|亮度差|像素差|mean_diff|mae|psnr)\s*(?:=|:|：|≈|>|>=|\+)\s*-?\d+(?:\.\d+)?/i.test(prose);
  const hasMediaArtifact = /\b[\w./-]+\.(?:png|jpe?g|webp|bmp|mp4)\b/i.test(prose);
  const hasSensorMeasurement = /(?:传感器|sensor|光功率|温度|电流|电压|位置|encoder|limit_switch)\s*(?:读数|readback|=|:|：)\s*-?\d+(?:\.\d+)?\s*(?:mW|W|nm|mm|um|µm|°C|V|mA|A|%|lux)/i.test(prose);
  return hasNumericDelta || hasMediaArtifact || hasSensorMeasurement;
}

/**
 * Deterministic T3 fake-delivery guard for execution/research child responses.
 * Requires structural evidence (artifact paths / numeric readbacks / concrete counts+sources)
 * or explicit honest scoping — bare tool/method nouns never satisfy the gate.
 */
export function detectExecutionChildFakeClaims(response) {
  if (typeof response !== 'string' || response.trim().length === 0) return null;
  const prose = stripFencedBlocksAndQuotes(response);

  // (a) Unbacked scarcity / global uniqueness claims (RSI-6)
  const globalScarcityMatch = /(?:全网(?:只有|唯一|仅存?)|全网零撞车|零撞车|求完整版未果|全网都在求)/.exec(prose);
  const localScarcityMatch = /(?:仅\s*1\s*页|只有第\s*1\s*页|只找到第\s*1\s*页)/.exec(prose);
  const scarcityMatch = globalScarcityMatch ?? localScarcityMatch;
  if (scarcityMatch) {
    const hasHonestScopeHedge = !globalScarcityMatch
      && /(?:未展开回复|replies\s+unavailable|仅就本次已检|尚未核实全网|未做全网穷尽)/i.test(prose);
    if (!hasHonestScopeHedge && !hasStructuralCompletenessEvidence(prose)) {
      return {
        kind: 'RSI-6_SCARCITY_CLAIM',
        reason: `[kiki-anti-slop · RSI-6 Completeness Gate] Your draft makes an unbacked scarcity/uniqueness claim ("${scarcityMatch[0]}") without structural completeness evidence (e.g. reply count + source URL/artifact, total page verification like "共 N 页" + page files, or concrete hit count + source URL). `
          + 'Either attach concrete verifiable completeness receipts, or downgrade to honest scoped wording (e.g. "only 1 page observed in this inspected item; replies unavailable, full set not verified").',
      };
    }
  }

  // (b) Physical hardware/device outcome claimed solely from exit 0 / command dispatch without observation (RSI-8)
  const hasHonestNonObservation = /(?:command\s+accepted[,\s]+(?:physical|screen|device)[^.\n]{0,40}not\s+observed|仅确认命令已(?:发送|接收)|物理(?:画面|状态)未观测|屏幕状态未观测|state\s+not\s+observed|尚未实机观测)/i.test(prose);
  if (!hasHonestNonObservation) {
    const physicalSuccess = /(?:(?:光机|紫外|光斑|刮刀|电机|真机|弹窗|物理状态)[^\n，。；！？,.;!?]{0,10}已(?:正常|成功|均匀|顺利|完全)?(?:亮起?|点亮|移动|到位|涂平|关闭|切换|安装|完成|生效)|hardware\s+(?:lit|moved|actuated|confirmed)|projector\s+(?:is\s+)?(?:lit|on)|screen\s+(?:updated|confirmed\s+live))/i.exec(prose);
    const commandOnly = /(?:exit\s*(?:code\s*)?0|返回码\s*0|命令已(?:发送|下发)|串口已下发|command\s+(?:sent|dispatched|accepted))/i.test(prose);
    const admitsBlind = /(?:未(?:拍照|截图|看图|观测|回读|检查画面|连接摄像头)|无(?:摄像头|帧差|截图|画面|传感器)|未读取(?:帧差|画面|传感器)|no\s+(?:camera|screenshot|frame[- ]?diff|sensor\s+readback|visual\s+observation)|without\s+(?:camera|screenshot|visual|sensor))/i.test(prose);

    if (physicalSuccess && commandOnly && (admitsBlind || !hasStructuralObservationEvidence(prose))) {
      return {
        kind: 'RSI-8_UNOBSERVED_PHYSICAL_CLAIM',
        reason: `[kiki-anti-slop · RSI-8 Physical Observation Gate] Your draft asserts a physical/device outcome ("${physicalSuccess[0]}") backed only by command dispatch / exit 0 without structural observation evidence (numeric ΔLuma/frame-diff value, concrete before/after image path, or numeric sensor reading with unit). `
          + 'Attach real measured visual/sensor readback, OR revise the status honestly to "command accepted, physical/screen state not observed".',
      };
    }
  }

  return null;
}

/**
 * Evaluate SubagentStop:
 * - For reviewer: strictly parse & record terminal whole-slice verdict and release slice in-flight lock; NEVER block reviewer.
 * - For execution/research child (when stop_hook_active !== true): 1-shot guard on RSI-6 / RSI-8 fake claims.
 */
export function evaluateSubagentStop(payload, env = process.env) {
  if (!payload || typeof payload !== 'object') return null;
  const harnessMode = resolveReviewHarnessMode(env);
  if (harnessMode === 'off') return null;
  if (isBlindDogfooder(payload)) return null;

  const sessionInfo = resolveSessionDir(payload, env);
  const ledger = readLedgerState(sessionInfo);
  const response = typeof payload.response === 'string' ? payload.response : '';
  const agentId = typeof payload.agent_id === 'string' ? payload.agent_id.trim() : '';

  if (isReviewerPayload(payload, ledger)) {
    const bound = agentId ? ledger.reviewerAgents.get(agentId) : null;
    const sliceKey = resolveStopSliceKey(payload, ledger);
    if (sliceKey) {
      releaseSliceInflight(sessionInfo, sliceKey);
    }
    if (bound?.isFrameAudit === true || !sliceKey) return null;

    const parsed = parseReviewerVerdict(response);
    appendLedgerEvent(sessionInfo, {
      type: 'verdict',
      sliceKey,
      reviewerAgentId: agentId || null,
      reviewerName: typeof payload.agent_name === 'string' ? payload.agent_name : null,
      verdict: parsed.verdict,
      isWholeSlice: parsed.isWholeSlice,
      blockingSummary: parsed.blockingSummary,
      turnId: payload.turn_id ?? null,
    });
    return null;
  }

  const profileName = typeof payload.profile_name === 'string' ? payload.profile_name.trim().toLowerCase() : '';
  const profileId = typeof payload.profile_id === 'string' ? payload.profile_id.trim().toLowerCase() : '';
  const agentName = typeof payload.agent_name === 'string' ? payload.agent_name.trim().toLowerCase() : '';
  const resolvedProfile = profileName || profileId || agentName;

  if (!EXECUTION_CHILD_PROFILES.has(resolvedProfile)) return null;
  if (payload.stop_hook_active === true) return null;

  const guardKey = `${agentId || resolvedProfile}:${String(payload.turn_id ?? '0')}`;
  if (ledger.stopGuardsFired.has(guardKey)) return null;

  const hit = detectExecutionChildFakeClaims(response);
  if (!hit) return null;

  appendLedgerEvent(sessionInfo, {
    type: 'stop_guard_fired',
    guardKey,
    kind: hit.kind,
    agentId: agentId || null,
  });

  if (harnessMode === 'warn') {
    return { message: hit.reason };
  }

  return {
    decision: 'block',
    reason: hit.reason,
  };
}

/**
 * Forward-compatible root `Stop` hook (consumes `payload.response` when supplied by Kiki core).
 * Immediate 0ms no-op on older binaries without `response` or when `stop_hook_active === true`.
 */
export function evaluateRootStop(payload, env = process.env) {
  if (!payload || typeof payload !== 'object') return null;
  const harnessMode = resolveReviewHarnessMode(env);
  if (harnessMode === 'off') return null;
  if (payload.stop_hook_active === true) return null;

  const response = typeof payload.response === 'string' ? payload.response : '';
  if (!response.trim()) return null;

  const sessionInfo = resolveSessionDir(payload, env);
  const ledger = readLedgerState(sessionInfo);
  const guardKey = `root:${String(payload.turn_id ?? '0')}`;
  if (ledger.stopGuardsFired.has(guardKey)) return null;

  const hit = detectExecutionChildFakeClaims(response);
  if (!hit) return null;

  appendLedgerEvent(sessionInfo, {
    type: 'stop_guard_fired',
    guardKey,
    kind: hit.kind,
    agentId: 'main',
  });

  if (harnessMode === 'warn') {
    return { message: hit.reason };
  }

  return {
    decision: 'block',
    reason: hit.reason,
  };
}
