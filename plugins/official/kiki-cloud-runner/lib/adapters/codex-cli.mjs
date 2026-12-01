import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defaultExecFile } from '../git-bus.mjs';
import { parseUnifiedDiff } from '../policy.mjs';

export class CodexCliAdapterError extends Error {
  constructor(code, message, { outcomeUnknown = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CodexCliAdapterError';
    this.code = code;
    this.outcomeUnknown = outcomeUnknown;
  }
}

export function mapCodexStatus(rawStatus) {
  switch (String(rawStatus ?? '').trim().toUpperCase()) {
    case 'READY':
    case 'APPLIED':
      return 'completed';
    case 'ERROR':
    case 'FAILED':
      return 'failed';
    case 'CANCELLED':
    case 'CANCELED':
      return 'stopped';
    case 'PENDING':
    case 'RUNNING':
    case 'IN_PROGRESS':
    default:
      return 'running';
  }
}

export function parseCodexExecOutput(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const urlLine = lines.find((line) => /^https?:\/\//i.test(line)) ?? lines.at(-1) ?? '';
  if (!urlLine) return null;

  let externalId = urlLine;
  try {
    const parsed = new URL(urlLine);
    const segments = parsed.pathname.split('/').filter(Boolean);
    externalId = segments.at(-1) ?? urlLine;
  } catch {
    const segments = urlLine.split('/').filter(Boolean);
    externalId = segments.at(-1) ?? urlLine;
  }

  return {
    external_id: externalId,
    session_url: /^https?:\/\//i.test(urlLine) ? urlLine : null,
  };
}

export function parseCodexStatusText(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  const firstLine = text.split(/\r?\n/)[0]?.trim() ?? '';
  const match = firstLine.match(/^\[([A-Z_]+)\]\s*(.*)$/);
  if (!match) return null;
  return {
    raw_status: match[1],
    status: mapCodexStatus(match[1]),
    title: match[2]?.trim() || null,
  };
}

export async function probeCodexCli({ execFileImpl = defaultExecFile, signal } = {}) {
  try {
    await execFileImpl('codex', ['--version'], { signal, timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export async function dispatchCodexCloudRun({
  envLabel,
  branch,
  attempts = 1,
  brief,
  cwd,
  execFileImpl = defaultExecFile,
  signal,
}) {
  const args = ['cloud', 'exec'];
  if (envLabel) args.push('--env', envLabel);
  if (branch) args.push('--branch', branch);
  if (attempts && attempts >= 1 && attempts <= 4) args.push('--attempts', String(attempts));
  args.push('-');

  let result;
  try {
    result = await execFileImpl('codex', args, {
      cwd,
      input: brief,
      signal,
      timeout: 45_000,
    });
  } catch (cause) {
    if (cause?.code === 'ENOENT') {
      throw new CodexCliAdapterError('cli_missing', 'codex CLI is not installed or not on PATH.', { cause });
    }
    const isAmbiguous = Boolean(cause?.killed || cause?.signal || cause?.code === 'ETIMEDOUT');
    throw new CodexCliAdapterError(
      isAmbiguous ? 'outcome_unknown' : 'codex_exec_failed',
      isAmbiguous
        ? 'codex cloud exec timed out before returning a task ID; remote state is unknown. Do not auto-retry.'
        : `codex cloud exec failed: ${String(cause?.stderr ?? cause?.message ?? cause).trim()}`,
      { outcomeUnknown: isAmbiguous, cause },
    );
  }

  const parsed = parseCodexExecOutput(result.stdout);
  if (!parsed?.external_id) {
    throw new CodexCliAdapterError(
      'outcome_unknown',
      'codex cloud exec exited 0 but returned no parseable task URL or ID; remote state is unknown.',
      { outcomeUnknown: true },
    );
  }

  return {
    external_id: parsed.external_id,
    session_url: parsed.session_url,
    status: 'running',
    output_kind: 'none',
  };
}

export async function reconcileCodexCloudRun({
  run,
  cwd,
  execFileImpl = defaultExecFile,
  signal,
}) {
  if (!run.external_id) return null;

  // Primary path: structured JSON via `codex cloud list --json`
  try {
    const listArgs = ['cloud', 'list', '--limit', '20', '--json'];
    if (run.repo) listArgs.splice(2, 0, '--env', run.repo);
    const { stdout } = await execFileImpl('codex', listArgs, { cwd, signal, timeout: 20_000 });
    const payload = JSON.parse(stdout);
    const tasks = Array.isArray(payload?.tasks) ? payload.tasks : [];
    const matched = tasks.find((task) => task?.id === run.external_id || (run.session_url && task?.url === run.session_url));
    if (matched) {
      const mappedStatus = mapCodexStatus(matched.status);
      return {
        status: mappedStatus,
        session_url: matched.url ?? run.session_url,
        output_kind: mappedStatus === 'completed' ? 'diff' : run.output_kind,
        attempt_total: Number.isInteger(matched.attempt_total) ? matched.attempt_total : run.attempts,
        summary: matched.summary
          ? `Codex Cloud ${matched.status}: ${matched.summary.files_changed ?? 0} files (+${matched.summary.lines_added ?? 0}/-${matched.summary.lines_removed ?? 0})`
          : run.summary,
      };
    }
  } catch {
    // Fall through to text status parser below.
  }

  // Fallback path: `codex cloud status <id>` text parser (`[STATUS] <title>`)
  const { stdout } = await execFileImpl('codex', ['cloud', 'status', run.external_id], {
    cwd,
    signal,
    timeout: 20_000,
  });
  const parsed = parseCodexStatusText(stdout);
  if (!parsed) {
    throw new CodexCliAdapterError('status_parse_failed', `Unrecognized codex cloud status output: ${stdout.slice(0, 200)}`);
  }

  return {
    status: parsed.status,
    output_kind: parsed.status === 'completed' ? 'diff' : run.output_kind,
    summary: parsed.title ? `Codex Cloud [${parsed.raw_status}] ${parsed.title}` : run.summary,
  };
}

export async function collectCodexCloudDiffs({
  run,
  attempt,
  artifactDir,
  cwd,
  execFileImpl = defaultExecFile,
  signal,
}) {
  if (!run.external_id) {
    throw new CodexCliAdapterError('missing_external_id', 'Codex Cloud run has no external_id to diff.');
  }

  await mkdir(artifactDir, { recursive: true });
  const totalAttempts = Math.max(1, Math.min(4, Number(run.attempts) || 1));
  const indices = attempt ? [attempt] : Array.from({ length: totalAttempts }, (_, i) => i + 1);
  const collected = [];

  for (const idx of indices) {
    const args = ['cloud', 'diff', run.external_id];
    if (attempt || totalAttempts > 1) {
      args.push('--attempt', String(idx));
    }
    const { stdout } = await execFileImpl('codex', args, { cwd, signal, timeout: 30_000 });
    const patchFile = path.join(artifactDir, `attempt-${idx}.patch`);
    await writeFile(patchFile, stdout, 'utf8');
    const parsed = parseUnifiedDiff(stdout);
    collected.push({
      attempt: idx,
      patch_file: patchFile,
      files: parsed.files,
      additions: parsed.additions,
      deletions: parsed.deletions,
      total_bytes: parsed.total_bytes,
    });
  }

  return collected;
}
