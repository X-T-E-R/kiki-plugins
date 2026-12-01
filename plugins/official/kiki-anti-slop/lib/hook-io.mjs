import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Run a Kiki external hook with strict Fail-Open semantics:
 * always exits 0, short-circuits >2 MiB stdin, and swallows unexpected errors silently.
 */
export function runFailOpenHook(evaluate) {
  process.on('uncaughtException', () => {
    process.exit(0);
  });
  process.on('unhandledRejection', () => {
    process.exit(0);
  });

  const chunks = [];
  let totalBytes = 0;

  process.stdin.on('data', (chunk) => {
    try {
      totalBytes += chunk.length;
      if (totalBytes > MAX_STDIN_BYTES) {
        process.stdin.destroy();
        process.exit(0);
      }
      chunks.push(chunk);
    } catch {
      process.exit(0);
    }
  });

  process.stdin.on('error', () => {
    process.exit(0);
  });

  process.stdin.on('end', () => {
    try {
      if (totalBytes === 0) {
        process.exit(0);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        process.exit(0);
      }
      const payload = JSON.parse(raw);
      const output = evaluate(payload, process.env);
      if (output !== null && output !== undefined && typeof output === 'object') {
        process.stdout.write(JSON.stringify(output));
      }
    } catch {
      // Fail-open on malformed JSON, I/O errors, or unexpected exceptions.
    }
    process.exit(0);
  });
}

/**
 * Returns true when the hook payload targets a remote SSH / non-local runtime or UNC path.
 */
export function isRemoteExecution(payload) {
  if (!payload || typeof payload !== 'object') return false;

  const target = typeof payload.execution_target === 'string' ? payload.execution_target.trim() : '';
  if (target.length > 0 && target !== 'local') {
    return true;
  }

  const cwd = typeof payload.cwd === 'string' ? payload.cwd.trim() : '';
  if (/^ssh:\/\//i.test(cwd) || /^\\\\/.test(cwd)) {
    return true;
  }

  const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : null;
  if (toolInput) {
    const host = typeof toolInput.host === 'string' ? toolInput.host.trim() : '';
    if (host.length > 0 && host !== 'local') {
      return true;
    }
    for (const key of ['path', 'file_path', 'filePath', 'workDir']) {
      const val = typeof toolInput[key] === 'string' ? toolInput[key].trim() : '';
      if (/^ssh:\/\//i.test(val) || /^\\\\/.test(val)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Resolve Kiki home from KIKI_HOME or plugin install location (<kiki_home>/plugins/{sources,managed}/kiki-anti-slop/lib).
 */
export function resolveKikiHome(env = process.env) {
  const fromEnv = typeof env?.KIKI_HOME === 'string' ? env.KIKI_HOME.trim() : '';
  if (fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  return path.resolve(SCRIPT_DIR, '../../../..');
}

function isSafePathSegment(segment) {
  if (typeof segment !== 'string' || segment.length === 0 || segment.length > 180) return false;
  if (segment === '.' || segment === '..') return false;
  return !/[\\/\0]/.test(segment);
}

/**
 * Resolve the existing session directory for ledger & wire access.
 * In production (without KIKI_SESSION_LEDGER_ROOT), requires <session_dir> to already exist
 * so synthetic/test IDs never pollute ~/.kiki/sessions.
 */
export function resolveSessionDir(payload, env = process.env) {
  const sessionId = typeof payload?.session_id === 'string' ? payload.session_id.trim() : '';
  const workspaceId = typeof payload?.workspace_id === 'string' ? payload.workspace_id.trim() : '';
  if (!isSafePathSegment(sessionId)) return null;

  const overrideRoot = typeof env?.KIKI_SESSION_LEDGER_ROOT === 'string' ? env.KIKI_SESSION_LEDGER_ROOT.trim() : '';
  if (overrideRoot.length > 0) {
    const base = path.resolve(overrideRoot);
    const dir = isSafePathSegment(workspaceId)
      ? path.join(base, workspaceId, sessionId)
      : path.join(base, sessionId);
    return { sessionDir: dir, allowCreate: true };
  }

  if (!isSafePathSegment(workspaceId)) return null;
  const kikiHome = resolveKikiHome(env);
  const sessionDir = path.join(kikiHome, 'sessions', workspaceId, sessionId);
  try {
    if (existsSync(sessionDir) && statSync(sessionDir).isDirectory()) {
      return { sessionDir, allowCreate: false };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Detect Mode 1 pre-implementation Frame Audit prompts while avoiding false matches
 * on candidate reviews that merely mention an earlier frame audit decision.
 */
export function isFrameAuditPrompt(text) {
  if (typeof text !== 'string' || text.trim().length === 0) return false;
  const head = text.slice(0, 1200);
  if (/\b(?:candidate\s+review|focused\s+recheck)\b/i.test(head) || /(?:候选审查|成品审查|聚焦复审|复审核验)/.test(head)) {
    return false;
  }
  if (/\bmode\s*[:=]\s*frame[_-]?audit\b/i.test(head)) return true;
  if (/\bframe\s+audit\b/i.test(head)) return true;
  if (/(?:前置(?:框架|方案|蓝图|定标)审(?:查|核|计)|定标(?:前置)?审(?:查|核)|架构前审)/.test(head)) return true;
  return false;
}
