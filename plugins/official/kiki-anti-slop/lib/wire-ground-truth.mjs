import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';

export const WIRE_TAIL_READ_BYTES = 512 * 1024;
export const HUMAN_CONTEXT_CHAR_BUDGET = 1800;

const ANCHOR_NAMES = [
  'donor_refs',
  'user_evidence_refs',
  'reuse_primitives',
  'negative_kill_list',
  'reality_budget',
];

const DISCLAIMER_PATTERNS = [
  /已知限制[^。\n;；]{0,90}/g,
  /已知边界[^。\n;；]{0,90}/g,
  /已知缺陷[^。\n;；]{0,90}/g,
  /本轮暂不[^。\n;；]{0,80}/g,
  /暂不(?:修复|处理|覆盖|支持)[^。\n;；]{0,80}/g,
  /不在本轮范围[^。\n;；]{0,80}/g,
  /受限于[^。\n;；]{0,40}(?:固有|本身|模型|引擎|贴图|骨架|权限)[^。\n;；]{0,60}/g,
  /反隐报[^。\n;；]{0,60}/g,
  /\bknown\s+(?:limitation|boundary|tradeoff|issue)s?\b[^.\n;]{0,90}/gi,
  /\bout\s+of\s+scope(?:\s+for\s+now)?\b[^.\n;]{0,80}/gi,
  /\bdeferred\s+to\s+(?:later|follow-?up|phase\s*2|next\s+phase)\b[^.\n;]{0,80}/gi,
  /\bacceptable\s+(?:limitation|tradeoff|boundary)\b[^.\n;]{0,80}/gi,
  /\binherent\s+(?:limitation|artifact|defect)\b[^.\n;]{0,80}/gi,
];

function extractTextFromParts(value) {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  const parts = [];
  for (const part of value) {
    if (typeof part === 'string') {
      parts.push(part);
    } else if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text);
    }
  }
  return parts.join('\n').trim();
}

function isSubstantiveHumanText(text) {
  if (!text) return false;
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (/^<system-reminder>[\s\S]*<\/system-reminder>$/i.test(trimmed)) return false;
  if (/^<notification\b/i.test(trimmed)) return false;
  return true;
}

function parseExplicitHumanTurnAnchor(dispatchPrompt) {
  if (typeof dispatchPrompt !== 'string' || dispatchPrompt.length === 0) return null;
  const match = /(?:\[human_turn\s*:\s*(\d+)\]|main#t(\d+))/i.exec(dispatchPrompt);
  if (!match) return null;
  const num = Number.parseInt(match[1] ?? match[2], 10);
  return Number.isInteger(num) ? num : null;
}

function extractTurnIdFromWireEvent(obj) {
  if (typeof obj?.turnId === 'number') return obj.turnId;
  if (typeof obj?.delivery?.turnId === 'number') return obj.delivery.turnId;
  if (typeof obj?.message?.source?.turnId === 'number') return obj.message.source.turnId;
  return null;
}

function extractUserRecord(obj) {
  if (!obj || typeof obj !== 'object') return null;

  const origin = obj.origin ?? obj.message?.origin;
  if (!origin || origin.kind !== 'user') return null;

  let text = '';
  if (obj.type === 'turn.prompt' || obj.type === 'turn.steer') {
    text = extractTextFromParts(obj.input ?? obj.prompt ?? obj.content);
  } else if (obj.type === 'prompt.enqueued' || obj.type === 'prompt.queued' || obj.type === 'prompt.steer') {
    text = extractTextFromParts(obj.message?.content ?? obj.content ?? obj.prompt ?? obj.promptText);
  } else if (obj.type === 'context.append_message') {
    if (obj.message?.role && obj.message.role !== 'user') return null;
    text = extractTextFromParts(obj.message?.content);
  } else {
    text = extractTextFromParts(obj.input ?? obj.content ?? obj.promptText ?? obj.prompt ?? obj.text ?? obj.message?.content);
  }

  if (!isSubstantiveHumanText(text)) return null;

  const isSteer = obj.isSteer === true
    || obj.is_steer === true
    || origin.variant === 'steer'
    || /steer/i.test(String(obj.type ?? ''));

  const dedupId = typeof obj.promptId === 'string' && obj.promptId
    ? obj.promptId
    : (typeof obj.userMessageId === 'string' && obj.userMessageId ? obj.userMessageId : null);

  return {
    text,
    isSteer,
    turnId: extractTurnIdFromWireEvent(obj),
    dedupId,
  };
}

function isSafeAgentSegment(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && id !== '.' && id !== '..' && !/[\\/\0]/.test(id);
}

/**
 * Fast bounded tail lookup (<=512 KiB) on the parent agent's wire.jsonl to resolve the real
 * custom `name`, `subagentName`, and `ownerTurnId` from Kiki's `subagent.spawned` record.
 */
export function lookupSpawnedSubagentMeta(sessionDir, parentAgentId, childAgentId, maxBytes = WIRE_TAIL_READ_BYTES) {
  if (!sessionDir || typeof childAgentId !== 'string' || !childAgentId.trim()) return null;
  const safeParent = isSafeAgentSegment(parentAgentId) ? parentAgentId.trim() : 'main';
  const targetChild = childAgentId.trim();
  const wirePath = path.join(sessionDir, 'agents', safeParent, 'wire.jsonl');
  if (!existsSync(wirePath)) return null;

  let rawText = '';
  let truncated = false;
  let fd = -1;
  try {
    fd = openSync(wirePath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) return null;
    const toRead = Math.min(st.size, maxBytes);
    const startOffset = st.size - toRead;
    truncated = startOffset > 0;
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, startOffset);
    rawText = buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }

  let lines = rawText.split(/\r?\n/);
  if (truncated && lines.length > 0) lines = lines.slice(1);

  let lastSeenTurnId = null;
  let match = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const evTurnId = extractTurnIdFromWireEvent(obj);
    if (evTurnId !== null) lastSeenTurnId = evTurnId;

    if (obj.type === 'subagent.spawned') {
      const childId = (typeof obj.subagentId === 'string' && obj.subagentId.trim())
        ? obj.subagentId.trim()
        : (typeof obj.agentId === 'string' ? obj.agentId.trim() : '');
      if (childId === targetChild) {
        const ownerTurn = typeof obj.ownerTurnId === 'number'
          ? obj.ownerTurnId
          : (evTurnId !== null ? evTurnId : lastSeenTurnId);
        match = {
          customName: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : null,
          subagentName: typeof obj.subagentName === 'string' && obj.subagentName.trim() ? obj.subagentName.trim() : null,
          ownerTurnId: typeof ownerTurn === 'number' ? ownerTurn : null,
        };
      }
    }
  }
  return match;
}

function formatBudgetedMessages(records, charBudget) {
  const selected = [];
  let used = 0;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const item = records[i];
    const tag = item.isSteer ? '[HUMAN_STEER]' : '[HUMAN_PROMPT]';
    const turnTag = item.turnId !== null ? ` (t${item.turnId})` : '';
    const prefix = `${tag}${turnTag}: `;
    const remaining = charBudget - used;
    if (remaining <= prefix.length + 24) {
      if (selected.length === 0) {
        selected.unshift({
          ...item,
          rendered: `${prefix}${item.text.slice(0, Math.max(80, charBudget - prefix.length - 15))} [...truncated]`,
        });
      }
      break;
    }
    if (prefix.length + item.text.length <= remaining) {
      selected.unshift({ ...item, rendered: `${prefix}${item.text}` });
      used += prefix.length + item.text.length + 1;
    } else {
      const sliceLen = Math.max(80, remaining - prefix.length - 15);
      selected.unshift({ ...item, rendered: `${prefix}${item.text.slice(0, sliceLen)} [...truncated]` });
      used = charBudget;
      break;
    }
  }
  return selected;
}

/**
 * Read ONLY the last <=512 KiB of <sessionDir>/agents/main/wire.jsonl (safe on multi-GiB sessions),
 * bind extracted human turns to the reviewed slice's originating dispatch turn (via subagent.spawned
 * ownerTurnId, explicit anchor, or proven single-turn match), and degrade to PARTIAL_OR_UNAVAILABLE
 * whenever relation cannot be proven — never labeling unrelated later turns as authoritative.
 */
export function extractWireGroundTruth(
  sessionDir,
  options = {},
  maxBytes = WIRE_TAIL_READ_BYTES,
  charBudget = HUMAN_CONTEXT_CHAR_BUDGET,
) {
  if (!sessionDir) {
    return {
      status: 'PARTIAL_OR_UNAVAILABLE',
      bound: false,
      boundTurnId: null,
      reason: 'missing session directory',
      messages: [],
      truncated: false,
      bytesRead: 0,
    };
  }

  const wirePath = path.join(sessionDir, 'agents', 'main', 'wire.jsonl');
  if (!existsSync(wirePath)) {
    return {
      status: 'PARTIAL_OR_UNAVAILABLE',
      bound: false,
      boundTurnId: null,
      reason: 'main wire.jsonl not found',
      messages: [],
      truncated: false,
      bytesRead: 0,
    };
  }

  let rawText = '';
  let truncated = false;
  let bytesRead = 0;
  let fd = -1;
  try {
    fd = openSync(wirePath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) {
      return {
        status: 'PARTIAL_OR_UNAVAILABLE',
        bound: false,
        boundTurnId: null,
        reason: 'main wire.jsonl is empty',
        messages: [],
        truncated: false,
        bytesRead: 0,
      };
    }
    const toRead = Math.min(st.size, maxBytes);
    const startOffset = st.size - toRead;
    truncated = startOffset > 0;
    const buf = Buffer.allocUnsafe(toRead);
    bytesRead = readSync(fd, buf, 0, toRead, startOffset);
    rawText = buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return {
      status: 'PARTIAL_OR_UNAVAILABLE',
      bound: false,
      boundTurnId: null,
      reason: 'failed to read main wire.jsonl tail',
      messages: [],
      truncated: false,
      bytesRead: 0,
    };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }

  let lines = rawText.split(/\r?\n/);
  if (truncated && lines.length > 0) {
    lines = lines.slice(1);
  }

  const extracted = [];
  const seenIds = new Set();
  const seenTexts = new Set();
  const spawnedOwnerTurns = new Map();
  let lastSeenTurnId = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const evTurnId = extractTurnIdFromWireEvent(obj);
    if (evTurnId !== null) {
      lastSeenTurnId = evTurnId;
    }

    // Track exact ownerTurnId when main spawned a subagent or reviewer (Kiki uses `subagentId`).
    if (obj.type === 'subagent.spawned' || obj.type === 'subagent.started') {
      const childId = (typeof obj.subagentId === 'string' && obj.subagentId.trim())
        ? obj.subagentId.trim()
        : (typeof obj.agentId === 'string' ? obj.agentId.trim() : '');
      const ownerTurn = typeof obj.ownerTurnId === 'number'
        ? obj.ownerTurnId
        : (evTurnId !== null ? evTurnId : lastSeenTurnId);
      if (childId && typeof ownerTurn === 'number' && !spawnedOwnerTurns.has(childId)) {
        spawnedOwnerTurns.set(childId, ownerTurn);
      }
    }

    const rec = extractUserRecord(obj);
    if (!rec) continue;

    if (rec.dedupId && seenIds.has(rec.dedupId)) {
      const prev = extracted.find((m) => m.dedupId === rec.dedupId);
      if (prev) {
        if (rec.isSteer) prev.isSteer = true;
        if (prev.turnId === null && rec.turnId !== null) prev.turnId = rec.turnId;
      }
      continue;
    }
    const norm = rec.text.replace(/\s+/g, ' ').trim();
    if (seenTexts.has(norm)) {
      const prev = extracted.find((m) => m.text.replace(/\s+/g, ' ').trim() === norm);
      if (prev && prev.turnId === null && rec.turnId !== null) {
        prev.turnId = rec.turnId;
      }
      continue;
    }

    if (rec.dedupId) seenIds.add(rec.dedupId);
    seenTexts.add(norm);
    extracted.push(rec);
  }

  if (extracted.length === 0) {
    return {
      status: 'PARTIAL_OR_UNAVAILABLE',
      bound: false,
      boundTurnId: null,
      reason: truncated
        ? 'last 512 KiB tail contained no origin.kind="user" records; read earlier turns via HistoryList/HistoryRead({ agent_id: "main" })'
        : 'no origin.kind="user" records in wire.jsonl',
      messages: [],
      truncated,
      bytesRead,
    };
  }

  const parentAgentId = typeof options?.parentAgentId === 'string' ? options.parentAgentId.trim() : '';
  const reviewerAgentId = typeof options?.reviewerAgentId === 'string' ? options.reviewerAgentId.trim() : '';
  const explicitTurnAnchor = typeof options?.anchorTurnId === 'number'
    ? options.anchorTurnId
    : parseExplicitHumanTurnAnchor(options?.dispatchPrompt ?? '');

  // Resolve proven dispatch turn binding.
  let boundTurnId = null;
  if (explicitTurnAnchor !== null) {
    boundTurnId = explicitTurnAnchor;
  } else if (parentAgentId && parentAgentId !== 'main' && spawnedOwnerTurns.has(parentAgentId)) {
    boundTurnId = spawnedOwnerTurns.get(parentAgentId);
  } else if (reviewerAgentId && spawnedOwnerTurns.has(reviewerAgentId)) {
    boundTurnId = spawnedOwnerTurns.get(reviewerAgentId);
  }

  const distinctUserTurns = new Set(extracted.filter((m) => m.turnId !== null).map((m) => m.turnId));

  // If no explicit/spawned binding exists, allow binding ONLY when there is a single unambiguous
  // human turn in the wire (either full non-truncated single-turn session, or main dispatching within
  // the sole observed turn in tail without conflicting newer turns).
  let bindingSource = 'proven_dispatch_turn';
  if (boundTurnId === null) {
    const isMainParent = !parentAgentId || parentAgentId === 'main';
    if (distinctUserTurns.size === 1 && (!truncated || isMainParent)) {
      const onlyTurn = [...distinctUserTurns][0];
      if (lastSeenTurnId === null || lastSeenTurnId === onlyTurn) {
        boundTurnId = onlyTurn;
        bindingSource = truncated ? 'single_active_turn_tail' : 'single_turn_session';
      }
    }
  }

  if (boundTurnId === null) {
    return {
      status: 'PARTIAL_OR_UNAVAILABLE',
      bound: false,
      boundTurnId: null,
      reason: 'tail human turns cannot be proven to belong to this slice dispatch turn (multi-turn or earlier dispatch); inspect the exact originating turn via HistoryList/HistoryRead({ agent_id: "main" })',
      messages: [],
      truncated,
      bytesRead,
    };
  }

  const boundMessages = extracted.filter((m) => m.turnId === boundTurnId);
  if (boundMessages.length === 0) {
    return {
      status: 'PARTIAL_OR_UNAVAILABLE',
      bound: false,
      boundTurnId,
      reason: `dispatch turn t${boundTurnId} has no origin.kind="user" records in the 512 KiB tail (earlier turn or task-originated); read t${boundTurnId} via HistoryRead({ agent_id: "main", turn: ${boundTurnId} })`,
      messages: [],
      truncated,
      bytesRead,
    };
  }

  const selected = formatBudgetedMessages(boundMessages, charBudget);
  return {
    status: 'BOUND_TO_DISPATCH_TURN',
    bound: true,
    boundTurnId,
    reason: `${bindingSource} (t${boundTurnId}${truncated ? ', 512 KiB tail' : ''})`,
    messages: selected,
    truncated,
    bytesRead,
  };
}

/**
 * Extract BRIEF.md paths and mentions of the five canonical anchors from parent dispatch + human context.
 */
export function extractContractAnchors(dispatchPrompt, humanMessages = []) {
  const combined = [dispatchPrompt || '', ...humanMessages.map((m) => m.text || '')].join('\n');

  const briefPaths = [];
  const briefRe = /(?:[A-Za-z]:[\\/][^\s"'`<>|)\]]*BRIEF\.md|(?:\/|\.\.?\/)[^\s"'`<>|)\]]*BRIEF\.md|\b[\w./-]*BRIEF\.md)/g;
  for (const m of combined.matchAll(briefRe)) {
    const p = m[0].replace(/[,.;:]+$/, '');
    if (!briefPaths.includes(p)) briefPaths.push(p);
    if (briefPaths.length >= 3) break;
  }

  const presentAnchors = [];
  const missingAnchors = [];
  for (const anchor of ANCHOR_NAMES) {
    if (new RegExp(`\\b${anchor}\\b`, 'i').test(combined)) {
      presentAnchors.push(anchor);
    } else {
      missingAnchors.push(anchor);
    }
  }

  const isVisualContext = /\b(?:donor_refs|ReadMediaFile|visual-proof|poster\.png|\.png|\.jpe?g|\.webp|\.mp4|screenshot|1:1\s*region)\b/i.test(combined)
    || /(?:截图|海报|渲染|视口|原图|画面|视觉|版式)/.test(combined);

  return { briefPaths, presentAnchors, missingAnchors, isVisualContext };
}

/**
 * Detect author self-exemption / disclaimer claims in a dispatch prompt WITHOUT deleting text.
 */
export function detectAuthorDisclaimers(dispatchPrompt) {
  if (typeof dispatchPrompt !== 'string' || dispatchPrompt.length === 0) return [];
  const hits = [];
  const seen = new Set();

  for (const pattern of DISCLAIMER_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of dispatchPrompt.matchAll(pattern)) {
      const snippet = match[0].replace(/\s+/g, ' ').trim().slice(0, 100);
      const key = snippet.toLowerCase();
      if (snippet.length < 4 || seen.has(key)) continue;
      seen.add(key);
      hits.push(snippet);
      if (hits.length >= 4) return hits;
    }
  }
  return hits;
}
