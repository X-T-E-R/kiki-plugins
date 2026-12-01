import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

const LEDGER_ROOT_SUBDIR = '.anti-slop-ledger';
const EVENTS_SUBDIR = path.join(LEDGER_ROOT_SUBDIR, 'events');
const LOCKS_SUBDIR = path.join(LEDGER_ROOT_SUBDIR, 'locks');
const MAX_BLOCKING_SUMMARY_CHARS = 800;
const ADMIT_LOCK_STALE_MS = 3000;
const ADMIT_LOCK_WAIT_MS = 200;
const DEFAULT_INFLIGHT_TTL_MS = 120_000;

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback bounded wait.
    }
  }
}

export function parseSliceTag(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const match = /\[slice\s*:\s*([A-Za-z0-9._:@/-]{1,80})\]/i.exec(text);
  return match ? `slice:${match[1].trim()}` : null;
}

export function parseSurfacePivotTag(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const match = /\[SURFACE_PIVOT\s*:\s*([^\]]{1,120})\]/i.exec(text);
  if (!match) return null;
  const raw = match[1].trim();
  const normalized = raw.toLowerCase();
  if (/^library_swap\b/.test(normalized)) return { kind: 'library_swap', raw };
  if (/^negative_boundary\b/.test(normalized)) return { kind: 'negative_boundary', raw };
  if (/^device_access\b/.test(normalized)) return { kind: 'device_access', raw };
  return { kind: 'custom', raw };
}

export function parseReplaceUnavailableTag(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const match = /\[REPLACE_UNAVAILABLE_REVIEWER\s*:\s*([^\]]{1,160})\]/i.exec(text);
  return match ? match[1].trim() : null;
}

function createEmptySlice(sliceKey, lineageKind = 'unknown') {
  return {
    sliceKey,
    lineageKind,
    activeReviewerId: null,
    activeReviewerName: null,
    activeReviewerAliases: new Set(),
    knownReviewerIds: new Set(),
    rounds: 0,
    totalHistoricalStrikes: 0,
    killedPremise: false,
    lastVerdict: null,
    lastVerdictTs: 0,
    lastVerdictReviewerId: null,
    lastBlockingSummary: '',
    surfacePivotCount: 0,
    lastPivotReason: '',
    seenVerdictKeys: new Set(),
    isUnnamedRoot: false,
  };
}

function getOrCreateSlice(slices, sliceKey, lineageKind) {
  let entry = slices.get(sliceKey);
  if (!entry) {
    entry = createEmptySlice(sliceKey, lineageKind);
    slices.set(sliceKey, entry);
  } else if (lineageKind && entry.lineageKind === 'unknown') {
    entry.lineageKind = lineageKind;
  }
  return entry;
}

function eventsDirFor(sessionDir) {
  return path.join(sessionDir, EVENTS_SUBDIR);
}

function locksDirFor(sessionDir) {
  return path.join(sessionDir, LOCKS_SUBDIR);
}

function hashKey(value) {
  return createHash('sha256').update(String(value || 'default')).digest('hex').slice(0, 20);
}

function isStaleLockFile(filePath, ttlMs) {
  try {
    const st = statSync(filePath);
    if (Date.now() - st.mtimeMs > ttlMs) return true;
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed.ts === 'number' && Date.now() - parsed.ts > ttlMs) return true;
  } catch {
    return true;
  }
  return false;
}

/**
 * Execute `fn` inside a short per-slice exclusive lock (`openSync(..., 'wx')`) so concurrent
 * hook processes serialize admission decisions atomically. Fails open if lock cannot be acquired.
 */
export function withSliceAdmissionLock(sessionInfo, lockKey, fn) {
  if (!sessionInfo || !sessionInfo.sessionDir) {
    return fn({ locked: false });
  }
  if (!sessionInfo.allowCreate && !existsSync(sessionInfo.sessionDir)) {
    return fn({ locked: false });
  }

  const dir = locksDirFor(sessionInfo.sessionDir);
  const lockPath = path.join(dir, `${hashKey(lockKey)}.admit.lock`);
  let acquired = false;

  try {
    mkdirSync(dir, { recursive: true });
    const deadline = Date.now() + ADMIT_LOCK_WAIT_MS;
    while (Date.now() < deadline) {
      try {
        const fd = openSync(lockPath, 'wx');
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), lockKey }), 'utf8');
        } finally {
          closeSync(fd);
        }
        acquired = true;
        break;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          if (isStaleLockFile(lockPath, ADMIT_LOCK_STALE_MS)) {
            try {
              unlinkSync(lockPath);
            } catch {
              // Another process won cleanup race.
            }
          } else {
            sleepMs(6 + (process.pid % 7));
          }
          continue;
        }
        break;
      }
    }
  } catch {
    acquired = false;
  }

  try {
    return fn({ locked: acquired });
  } finally {
    if (acquired) {
      try {
        unlinkSync(lockPath);
      } catch {
        // Ignore cleanup failure.
      }
    }
  }
}

function inflightPathFor(sessionDir, sliceKey) {
  return path.join(locksDirFor(sessionDir), `${hashKey(sliceKey)}.inflight.json`);
}

/**
 * Atomically reserve an in-flight review slot for `sliceKey` using `O_CREAT | O_EXCL` (`'wx'`).
 * Returns `{ reserved: true }` on success, or `{ reserved: false, existing }` when another active
 * attempt already holds the slice reservation.
 */
export function tryReserveSliceInflight(sessionInfo, sliceKey, attemptId, env = process.env) {
  if (!sessionInfo || !sessionInfo.sessionDir) return { reserved: true, existing: null };
  if (!sessionInfo.allowCreate && !existsSync(sessionInfo.sessionDir)) return { reserved: true, existing: null };

  const ttlMs = Number.parseInt(env?.KIKI_ANTI_SLOP_INFLIGHT_TTL_MS ?? '', 10) || DEFAULT_INFLIGHT_TTL_MS;
  const dir = locksDirFor(sessionInfo.sessionDir);
  const filePath = inflightPathFor(sessionInfo.sessionDir, sliceKey);

  try {
    mkdirSync(dir, { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(filePath, 'wx');
        try {
          writeFileSync(
            fd,
            JSON.stringify({ sliceKey, attemptId, pid: process.pid, ts: Date.now() }),
            'utf8',
          );
        } finally {
          closeSync(fd);
        }
        return { reserved: true, existing: null };
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          if (isStaleLockFile(filePath, ttlMs)) {
            try {
              unlinkSync(filePath);
            } catch {
              // Ignore unlink race.
            }
            continue;
          }
          try {
            const existing = JSON.parse(readFileSync(filePath, 'utf8'));
            if (existing?.attemptId === attemptId) {
              return { reserved: true, existing };
            }
            return { reserved: false, existing };
          } catch {
            return { reserved: false, existing: { attemptId: 'active' } };
          }
        }
        return { reserved: true, existing: null };
      }
    }
  } catch {
    return { reserved: true, existing: null };
  }
  return { reserved: true, existing: null };
}

export function releaseSliceInflight(sessionInfo, sliceKey) {
  if (!sessionInfo || !sessionInfo.sessionDir || !sliceKey) return;
  try {
    const filePath = inflightPathFor(sessionInfo.sessionDir, sliceKey);
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // Ignore cleanup failure.
  }
}

/**
 * Append one immutable ledger event atomically via write-temp + rename.
 * Fails open on any I/O error.
 */
export function appendLedgerEvent(sessionInfo, event) {
  if (!sessionInfo || !sessionInfo.sessionDir) return false;
  try {
    if (!sessionInfo.allowCreate && !existsSync(sessionInfo.sessionDir)) {
      return false;
    }
    const dir = eventsDirFor(sessionInfo.sessionDir);
    mkdirSync(dir, { recursive: true });
    const ts = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : Date.now();
    const stamp = String(ts).padStart(14, '0');
    const rand = randomBytes(4).toString('hex');
    const finalName = `${stamp}-${process.pid}-${rand}.json`;
    const tmpPath = path.join(dir, `.tmp-${finalName}`);
    const finalPath = path.join(dir, finalName);
    const body = JSON.stringify({ ...event, ts });
    writeFileSync(tmpPath, body, 'utf8');
    try {
      renameSync(tmpPath, finalPath);
    } catch {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore temp cleanup failure.
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Fold all chronological ledger events for one session into per-slice state and reviewer identity maps.
 */
export function readLedgerState(sessionInfo) {
  const reviewerAgents = new Map();
  const slices = new Map();
  const stopGuardsFired = new Set();
  const pendingNamedDispatches = [];
  const boundNamedKeys = new Set();

  if (!sessionInfo || !sessionInfo.sessionDir) {
    return { reviewerAgents, slices, stopGuardsFired, pendingNamedDispatches };
  }

  const dir = eventsDirFor(sessionInfo.sessionDir);
  let files = [];
  try {
    if (!existsSync(dir)) {
      return { reviewerAgents, slices, stopGuardsFired, pendingNamedDispatches };
    }
    files = readdirSync(dir)
      .filter((name) => name.endsWith('.json') && !name.startsWith('.tmp-'))
      .sort();
  } catch {
    return { reviewerAgents, slices, stopGuardsFired, pendingNamedDispatches };
  }

  for (const name of files) {
    let ev;
    try {
      ev = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') continue;

    if (ev.type === 'reviewer_bound') {
      const sliceKey = typeof ev.sliceKey === 'string' && ev.sliceKey ? ev.sliceKey : null;
      const lineageKind = typeof ev.lineageKind === 'string' ? ev.lineageKind : 'unknown';
      const reviewerAgentId = typeof ev.reviewerAgentId === 'string' && ev.reviewerAgentId ? ev.reviewerAgentId : null;
      const reviewerName = typeof ev.reviewerName === 'string' && ev.reviewerName ? ev.reviewerName : null;
      const isFrameAudit = ev.isFrameAudit === true;
      const record = {
        reviewerAgentId,
        reviewerName,
        sliceKey,
        lineageKind,
        parentAgentId: typeof ev.parentAgentId === 'string' ? ev.parentAgentId : null,
        isFrameAudit,
      };
      if (reviewerAgentId) reviewerAgents.set(reviewerAgentId, record);
      if (reviewerName && reviewerName !== 'reviewer') {
        reviewerAgents.set(reviewerName, record);
        if (reviewerAgentId) boundNamedKeys.add(reviewerName);
      }
      if (sliceKey && reviewerAgentId) {
        boundNamedKeys.add(sliceKey);
      }
      if (sliceKey && !isFrameAudit) {
        const slice = getOrCreateSlice(slices, sliceKey, lineageKind);
        if (lineageKind === 'unnamed_root_fallback') slice.isUnnamedRoot = true;
        if (reviewerAgentId) {
          slice.activeReviewerId = reviewerAgentId;
          slice.activeReviewerAliases.add(reviewerAgentId);
          slice.knownReviewerIds.add(reviewerAgentId);
        }
        if (reviewerName && reviewerName !== 'reviewer') {
          slice.activeReviewerName = reviewerName;
          slice.activeReviewerAliases.add(reviewerName);
          slice.knownReviewerIds.add(reviewerName);
        }
      }
      continue;
    }

    if (ev.type === 'dispatch') {
      const sliceKey = typeof ev.sliceKey === 'string' && ev.sliceKey ? ev.sliceKey : null;
      const lineageKind = typeof ev.lineageKind === 'string' ? ev.lineageKind : 'unknown';
      const targetName = typeof ev.targetName === 'string' && ev.targetName ? ev.targetName : null;
      if (targetName && targetName !== 'reviewer' && sliceKey) {
        if (!reviewerAgents.has(targetName)) {
          reviewerAgents.set(targetName, {
            reviewerAgentId: null,
            reviewerName: targetName,
            sliceKey,
            lineageKind,
            parentAgentId: typeof ev.callerAgentId === 'string' ? ev.callerAgentId : null,
            isFrameAudit: false,
          });
        }
      }
      if (sliceKey) {
        const slice = getOrCreateSlice(slices, sliceKey, lineageKind);
        if (lineageKind === 'unnamed_root_fallback') slice.isUnnamedRoot = true;
        if (ev.replaceUnavailable === true) {
          slice.activeReviewerId = null;
          slice.activeReviewerName = null;
          slice.activeReviewerAliases.clear();
        }
        if (targetName && targetName !== 'reviewer') {
          slice.knownReviewerIds.add(targetName);
          if (!ev.isResume) {
            slice.activeReviewerAliases.add(targetName);
            if (!slice.activeReviewerName) slice.activeReviewerName = targetName;
            pendingNamedDispatches.push({
              sliceKey,
              lineageKind,
              targetName,
              callerAgentId: typeof ev.callerAgentId === 'string' ? ev.callerAgentId : null,
              callerRole: typeof ev.callerRole === 'string' ? ev.callerRole : null,
              ts: typeof ev.ts === 'number' ? ev.ts : 0,
            });
          }
          if (!slice.activeReviewerId) slice.activeReviewerId = targetName;
        }
      }
      continue;
    }

    if (ev.type === 'surface_pivot') {
      const sliceKey = typeof ev.sliceKey === 'string' && ev.sliceKey ? ev.sliceKey : null;
      if (!sliceKey) continue;
      const slice = getOrCreateSlice(slices, sliceKey);
      slice.surfacePivotCount += 1;
      slice.lastPivotReason = typeof ev.pivotReason === 'string' ? ev.pivotReason.slice(0, 160) : '';
      slice.rounds = 0;
      slice.killedPremise = false;
      slice.activeReviewerId = null;
      slice.activeReviewerName = null;
      slice.activeReviewerAliases.clear();
      slice.lastBlockingSummary = '';
      continue;
    }

    if (ev.type === 'verdict') {
      const sliceKey = typeof ev.sliceKey === 'string' && ev.sliceKey ? ev.sliceKey : null;
      const verdict = typeof ev.verdict === 'string' ? ev.verdict : 'INCONCLUSIVE';
      if (!sliceKey || verdict === 'INCONCLUSIVE' || ev.isWholeSlice !== true) continue;
      const slice = getOrCreateSlice(slices, sliceKey);
      const reviewerId = typeof ev.reviewerAgentId === 'string' && ev.reviewerAgentId ? ev.reviewerAgentId : null;
      if (reviewerId) {
        slice.activeReviewerId = reviewerId;
        slice.knownReviewerIds.add(reviewerId);
      }
      const dedupKey = ev.turnId !== undefined && ev.turnId !== null
        ? `${reviewerId ?? 'unknown'}:${String(ev.turnId)}`
        : null;
      if (dedupKey && slice.seenVerdictKeys.has(dedupKey)) {
        continue;
      }
      if (
        !dedupKey
        && slice.lastVerdictTs
        && Math.abs((ev.ts ?? 0) - slice.lastVerdictTs) <= 5000
        && slice.lastVerdict === verdict
        && slice.lastVerdictReviewerId === reviewerId
      ) {
        continue;
      }
      if (dedupKey) slice.seenVerdictKeys.add(dedupKey);

      slice.lastVerdict = verdict;
      slice.lastVerdictTs = ev.ts ?? 0;
      slice.lastVerdictReviewerId = reviewerId;
      if (verdict === 'REQUEST_CHANGES') {
        slice.rounds += 1;
        slice.totalHistoricalStrikes += 1;
        slice.lastBlockingSummary = typeof ev.blockingSummary === 'string'
          ? ev.blockingSummary.slice(0, MAX_BLOCKING_SUMMARY_CHARS)
          : '';
      } else if (verdict === 'KILLED') {
        slice.rounds += 1;
        slice.totalHistoricalStrikes += 1;
        slice.killedPremise = true;
        slice.lastBlockingSummary = typeof ev.blockingSummary === 'string'
          ? ev.blockingSummary.slice(0, MAX_BLOCKING_SUMMARY_CHARS)
          : '';
      } else if (verdict === 'APPROVE') {
        slice.rounds = 0;
        slice.killedPremise = false;
        slice.lastBlockingSummary = '';
      }
      continue;
    }

    if (ev.type === 'stop_guard_fired') {
      const key = typeof ev.guardKey === 'string' ? ev.guardKey : '';
      if (key) stopGuardsFired.add(key);
    }
  }

  const unmatchedPending = pendingNamedDispatches.filter(
    (entry) => !boundNamedKeys.has(entry.targetName) && !boundNamedKeys.has(entry.sliceKey),
  );
  return { reviewerAgents, slices, stopGuardsFired, pendingNamedDispatches: unmatchedPending };
}

/**
 * Find the most recent unmatched fresh named dispatch from the same caller (fallback when wire.jsonl
 * is unavailable, e.g. in isolated unit tests).
 */
export function findPendingNamedDispatch(ledger, parentId) {
  const list = ledger?.pendingNamedDispatches;
  if (!Array.isArray(list) || list.length === 0) return null;
  const isMain = !parentId || parentId === 'main';
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const entry = list[i];
    const matchesCaller = isMain
      ? (entry.callerRole === 'root' || entry.callerAgentId === 'main' || !entry.callerAgentId)
      : entry.callerAgentId === parentId;
    if (matchesCaller) return entry;
  }
  return null;
}

export function isRootCaller(payload) {
  const role = typeof payload?.agent_role === 'string' ? payload.agent_role.trim().toLowerCase() : '';
  if (role === 'root' || role === 'main') return true;
  if (role === 'subagent') return false;
  const agentId = typeof payload?.agent_id === 'string' ? payload.agent_id.trim() : '';
  const parentId = typeof payload?.parent_agent_id === 'string' ? payload.parent_agent_id.trim() : '';
  if (agentId === 'main' || (!parentId && agentId === '')) return true;
  return !parentId;
}

/**
 * Find any unresolved rejected/killed unnamed root slice so unnamed fresh root dispatches
 * cannot silently escape the 2-strike / anti-shopping ledger by minting random keys.
 */
export function findUnresolvedUnnamedRootSlice(ledger) {
  for (const slice of ledger.slices.values()) {
    if (slice.isUnnamedRoot && (slice.rounds >= 1 || slice.killedPremise)) {
      return slice;
    }
  }
  return null;
}

/**
 * Resolve sliceKey for PreToolUse(AgentRun|AgentSend) calls targeting a reviewer.
 * Explicit `[slice:<id>]` ALWAYS wins over parent/agent fallbacks for both root and subagents.
 */
export function resolveDispatchSliceKey(payload, ledger, promptText) {
  const agentId = typeof payload?.agent_id === 'string' ? payload.agent_id.trim() : '';
  const toolInput = payload?.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};

  // 1. Explicit [slice:<id>] always wins regardless of caller role (root or subagent).
  const explicitTag = parseSliceTag(promptText);
  if (explicitTag) {
    return { sliceKey: explicitTag, lineageKind: 'explicit_slice' };
  }

  // 2. Existing bound reviewer identity via resume / target / name.
  const targetRef = typeof toolInput.resume === 'string' && toolInput.resume.trim()
    ? toolInput.resume.trim()
    : (typeof toolInput.target === 'string' && toolInput.target.trim()
        ? toolInput.target.trim()
        : (typeof toolInput.name === 'string' && toolInput.name.trim() ? toolInput.name.trim() : ''));

  if (targetRef) {
    const bound = ledger.reviewerAgents.get(targetRef);
    if (bound?.sliceKey) {
      return { sliceKey: bound.sliceKey, lineageKind: bound.lineageKind || 'bound_reviewer' };
    }
    if (isRootCaller(payload)) {
      return { sliceKey: `reviewer:${targetRef}`, lineageKind: 'named_reviewer' };
    }
  }

  // 3. Subagent fallback when no explicit [slice:<id>] tag was supplied.
  if (!isRootCaller(payload) && agentId) {
    return { sliceKey: `subagent:${agentId}`, lineageKind: 'subagent_fallback' };
  }

  // 4. Unnamed root dispatch: bind to an unresolved unnamed root slice if one exists (anti-shopping),
  // otherwise create a fresh unnamed_root_fallback key.
  const unresolvedUnnamed = findUnresolvedUnnamedRootSlice(ledger);
  if (unresolvedUnnamed) {
    return { sliceKey: unresolvedUnnamed.sliceKey, lineageKind: 'unnamed_root_fallback' };
  }

  const callId = typeof payload?.tool_call_id === 'string' && payload.tool_call_id.trim()
    ? payload.tool_call_id.trim()
    : `anon-${Date.now()}`;
  return { sliceKey: `reviewer:unnamed:${callId}`, lineageKind: 'unnamed_root_fallback' };
}

/**
 * Resolve sliceKey on SubagentStart for a reviewer child.
 * Explicit `[slice:<id>]` ALWAYS wins over parent fallback; resolved custom `AgentRun.name`
 * (from parent wire `subagent.spawned.name` or unmatched pending `dispatch`) prevents split-brain
 * between `PreToolUse` (`reviewer:<customName>`) and `SubagentStart` (`agent_name: "reviewer"`).
 */
export function resolveStartSliceKey(payload, ledger, extra = {}) {
  const agentId = typeof payload?.agent_id === 'string' ? payload.agent_id.trim() : '';
  const agentName = typeof payload?.agent_name === 'string' ? payload.agent_name.trim() : '';
  const parentId = typeof payload?.parent_agent_id === 'string' ? payload.parent_agent_id.trim() : '';
  const promptText = typeof payload?.prompt === 'string' ? payload.prompt : '';

  const rawCustomName = typeof extra?.resolvedCustomName === 'string' ? extra.resolvedCustomName.trim() : '';
  const pendingDispatch = extra?.pendingDispatch ?? null;

  const isGenericName = (name) => (
    !name
    || name === 'reviewer'
    || name === payload?.profile_name
    || name === payload?.route_id
  );

  const effectiveCustomName = !isGenericName(rawCustomName)
    ? rawCustomName
    : (!isGenericName(agentName)
        ? agentName
        : (!isGenericName(pendingDispatch?.targetName) ? pendingDispatch.targetName : null));

  // 1. Existing bound reviewer agentId (resume) preserves original sliceKey.
  if (agentId && ledger.reviewerAgents.has(agentId)) {
    const existing = ledger.reviewerAgents.get(agentId);
    if (existing?.sliceKey) {
      return {
        sliceKey: existing.sliceKey,
        lineageKind: existing.lineageKind || 'bound_reviewer',
        resolvedCustomName: existing.reviewerName && !isGenericName(existing.reviewerName)
          ? existing.reviewerName
          : effectiveCustomName,
      };
    }
  }

  // 2. Explicit [slice:<id>] ALWAYS wins for both root and subagent parents.
  const explicitTag = parseSliceTag(promptText);
  if (explicitTag) {
    return {
      sliceKey: explicitTag,
      lineageKind: 'explicit_slice',
      resolvedCustomName: effectiveCustomName,
    };
  }

  // 3. Resolved custom named reviewer (from wire `subagent.spawned.name`, payload `agent_name`, or pending dispatch).
  if (effectiveCustomName) {
    const existingByName = ledger.reviewerAgents.get(effectiveCustomName);
    if (existingByName?.sliceKey) {
      return {
        sliceKey: existingByName.sliceKey,
        lineageKind: existingByName.lineageKind || 'named_reviewer',
        resolvedCustomName: effectiveCustomName,
      };
    }
    if (!parentId || parentId === 'main') {
      return {
        sliceKey: `reviewer:${effectiveCustomName}`,
        lineageKind: 'named_reviewer',
        resolvedCustomName: effectiveCustomName,
      };
    }
  }

  // 3b. Pending dispatch fallback when caller has an unmatched named dispatch.
  if (pendingDispatch?.sliceKey) {
    return {
      sliceKey: pendingDispatch.sliceKey,
      lineageKind: pendingDispatch.lineageKind || 'named_reviewer',
      resolvedCustomName: pendingDispatch.targetName || effectiveCustomName,
    };
  }

  // 4. Subagent parent fallback.
  if (parentId && parentId !== 'main') {
    return {
      sliceKey: `subagent:${parentId}`,
      lineageKind: 'subagent_fallback',
      resolvedCustomName: effectiveCustomName,
    };
  }

  // 5. Unnamed root reviewer fallback (tracked as unnamed_root_fallback for F3 anti-shopping).
  return {
    sliceKey: agentId ? `reviewer:${agentId}` : 'reviewer:unknown',
    lineageKind: 'unnamed_root_fallback',
    resolvedCustomName: null,
  };
}

/**
 * Resolve sliceKey on SubagentStop for a reviewer child.
 */
export function resolveStopSliceKey(payload, ledger) {
  const agentId = typeof payload?.agent_id === 'string' ? payload.agent_id.trim() : '';
  const agentName = typeof payload?.agent_name === 'string' ? payload.agent_name.trim() : '';
  const parentId = typeof payload?.parent_agent_id === 'string' ? payload.parent_agent_id.trim() : '';

  if (agentId && ledger.reviewerAgents.has(agentId)) {
    const existing = ledger.reviewerAgents.get(agentId);
    if (existing?.sliceKey) return existing.sliceKey;
  }
  if (agentName && agentName !== 'reviewer' && ledger.reviewerAgents.has(agentName)) {
    const existing = ledger.reviewerAgents.get(agentName);
    if (existing?.sliceKey) return existing.sliceKey;
  }
  if (parentId && parentId !== 'main') {
    return `subagent:${parentId}`;
  }
  return agentId ? `reviewer:${agentId}` : null;
}
