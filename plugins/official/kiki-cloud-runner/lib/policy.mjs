import { createHash } from 'node:crypto';
import path from 'node:path';

export const HARD_PROTECTED_PATTERNS = Object.freeze([
  '.env*',
  '*.pem',
  '*.key',
  '**/secrets/**',
  '**/credentials*',
]);

export const SOFT_PROTECTED_PATTERNS = Object.freeze([
  '.github/workflows/**',
  '*.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'AGENTS.md',
]);

export const DEFAULT_MAX_PATCH_FILES = 50;
export const DEFAULT_MAX_PATCH_BYTES = 512 * 1024;

const SECRET_PATTERNS = [
  { kind: 'private_key_block', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { kind: 'aws_access_key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'github_token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: 'devin_token', regex: /\bcog_[A-Za-z0-9_-]{16,}\b/g },
  { kind: 'openai_anthropic_key', regex: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'bearer_token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}\b/gi },
];

export function parseCsvPatterns(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function normalizePosixPath(filePath) {
  return String(filePath ?? '')
    .replaceAll('\\', '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

function matchesGlobPattern(normalizedFile, pattern) {
  const cleanPattern = normalizePosixPath(pattern);
  if (!cleanPattern) return false;
  if (path.posix.matchesGlob(normalizedFile, cleanPattern)) return true;
  if (!cleanPattern.includes('/')) {
    return path.posix.matchesGlob(normalizedFile, `**/${cleanPattern}`);
  }
  return false;
}

export function getProtectedPolicy(extraPatternsRaw) {
  const extra = parseCsvPatterns(extraPatternsRaw);
  return {
    hard: [...HARD_PROTECTED_PATTERNS, ...extra],
    soft: [...SOFT_PROTECTED_PATTERNS],
  };
}

export function evaluateProtectedPaths(files, { extraPatternsRaw = '', allowProtected = false } = {}) {
  const policy = getProtectedPolicy(extraPatternsRaw);
  const hardBlocked = [];
  const softFlagged = [];

  for (const rawFile of files) {
    const file = normalizePosixPath(rawFile);
    if (!file) continue;
    const hardHit = policy.hard.find((pattern) => matchesGlobPattern(file, pattern));
    if (hardHit) {
      hardBlocked.push({ path: file, pattern: hardHit });
      continue;
    }
    const softHit = policy.soft.find((pattern) => matchesGlobPattern(file, pattern));
    if (softHit) {
      softFlagged.push({ path: file, pattern: softHit });
    }
  }

  return {
    hard_blocked: hardBlocked,
    soft_flagged: softFlagged,
    soft_allowed: Boolean(allowProtected && softFlagged.length > 0),
    blocked_by_hard: hardBlocked.length > 0,
    blocked_by_soft: softFlagged.length > 0 && !allowProtected,
  };
}

export function evaluatePatchGate({
  files,
  totalBytes,
  conflicts = [],
  extraPatternsRaw = '',
  allowProtected = false,
  maxFiles = DEFAULT_MAX_PATCH_FILES,
  maxBytes = DEFAULT_MAX_PATCH_BYTES,
}) {
  const protectedCheck = evaluateProtectedPaths(files, { extraPatternsRaw, allowProtected });
  const budgetExceeded = files.length > maxFiles || totalBytes > maxBytes;
  const hasConflicts = conflicts.length > 0;

  let status = 'pass';
  const reasons = [];

  if (protectedCheck.blocked_by_hard) {
    status = 'blocked_hard_protected';
    reasons.push(`Hard-blocked protected files touched: ${protectedCheck.hard_blocked.map((x) => x.path).join(', ')}`);
  } else if (protectedCheck.blocked_by_soft) {
    status = 'blocked_soft_protected';
    reasons.push(`Soft-protected files touched (pass allow_protected=true to approve): ${protectedCheck.soft_flagged.map((x) => x.path).join(', ')}`);
  } else if (budgetExceeded) {
    status = 'blocked_budget_exceeded';
    reasons.push(`Patch budget exceeded: ${files.length}/${maxFiles} files, ${totalBytes}/${maxBytes} bytes`);
  } else if (hasConflicts) {
    status = 'conflict_detected';
    reasons.push(`Merge conflicts detected in ${conflicts.length} file(s): ${conflicts.join(', ')}`);
  } else if (protectedCheck.soft_allowed) {
    status = 'pass_with_warnings';
    reasons.push(`Soft-protected files explicitly approved: ${protectedCheck.soft_flagged.map((x) => x.path).join(', ')}`);
  }

  return {
    status,
    reasons,
    files_changed: files.length,
    total_bytes: totalBytes,
    budget: {
      max_files: maxFiles,
      max_bytes: maxBytes,
      exceeded: budgetExceeded,
    },
    protected: {
      hard_blocked: protectedCheck.hard_blocked,
      soft_flagged: protectedCheck.soft_flagged,
      soft_allowed: protectedCheck.soft_allowed,
    },
    conflicts,
  };
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function sha256Hex(input) {
  return createHash('sha256').update(String(input)).digest('hex');
}

export function deriveWorkKey({ runner, mode, repo, base_ref, prompt }) {
  const digest = sha256Hex(canonicalJson({
    runner,
    mode,
    repo: repo ?? null,
    base_ref: base_ref ?? null,
    prompt,
  }));
  return `wk_${digest.slice(0, 16)}`;
}

export function computePayloadHash({ runner, mode, repo, base_ref, prompt, attempts, max_acu_limit }) {
  return sha256Hex(canonicalJson({
    runner,
    mode,
    repo: repo ?? null,
    base_ref: base_ref ?? null,
    prompt,
    attempts: attempts ?? 1,
    max_acu_limit: max_acu_limit ?? null,
  }));
}

export function buildIsolatedBranchName(runner, workKey) {
  const rawSlug = String(workKey)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-./]+|[-./]+$/g, '')
    .slice(0, 36) || 'task';
  // 64-bit (16 hex chars) collision-resistant hash suffix over exact (runner, workKey)
  const hash64 = sha256Hex(`${runner}\0${workKey}`).slice(0, 16);
  const safeRunner = String(runner).toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  return `kiki/cloud/${safeRunner}/${rawSlug}-${hash64}`;
}

export function parseUnifiedDiff(diffText) {
  const text = String(diffText ?? '');
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const fileSet = new Set();
  let additions = 0;
  let deletions = 0;

  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (match) fileSet.add(normalizePosixPath(match[2]));
    } else if (line.startsWith('+++ b/')) {
      fileSet.add(normalizePosixPath(line.slice(6).trim()));
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      additions += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1;
    }
  }

  return {
    files: [...fileSet].sort(),
    additions,
    deletions,
    total_bytes: totalBytes,
  };
}

export function scanTextForSecrets(text, sourceLabel = 'summary') {
  const content = String(text ?? '');
  const findings = [];
  for (const { kind, regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    let count = 0;
    while (regex.exec(content) !== null) {
      count += 1;
    }
    if (count > 0) {
      findings.push({ source: sourceLabel, kind, count });
    }
  }
  return findings;
}

export function redactSecrets(text, secrets = []) {
  let safe = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      safe = safe.split(secret).join('[redacted]');
    }
  }
  return safe
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[redacted]')
    .replace(/\b(cog_|ghp_|gho_|github_pat_|sk-)[A-Za-z0-9_-]{12,}/g, '$1[redacted]');
}

export function compileWorkOrder({
  runId,
  workKey,
  runner,
  mode,
  prompt,
  repo,
  baseRef,
  baseSha,
  targetBranch,
  extraPatternsRaw = '',
}) {
  const policy = getProtectedPolicy(extraPatternsRaw);
  const lines = [
    `# Kiki Cloud Work Order (${runId})`,
    '',
    `- **Work Key**: \`${workKey}\``,
    `- **Runner**: \`${runner}\``,
    `- **Mode**: \`${mode}\``,
  ];

  if (repo) lines.push(`- **Repository**: \`${repo}\``);
  if (baseRef) lines.push(`- **Base Ref**: \`${baseRef}\`${baseSha ? ` (\`${baseSha.slice(0, 12)}\`)` : ''}`);
  if (mode === 'code' && targetBranch) lines.push(`- **Target Branch**: \`${targetBranch}\``);

  lines.push('', '## Objective', '', prompt.trim(), '');

  if (mode === 'code') {
    lines.push(
      '## Execution Contract (Mandatory)',
      '',
      `- ONLY commit and push changes to branch \`${targetBranch}\`. Never push to \`main\` / \`master\` or create unrelated branches.`,
      `- Never modify hard-blocked paths: ${policy.hard.map((p) => `\`${p}\``).join(', ')}.`,
      `- Avoid modifying soft-protected paths unless explicitly required by the task: ${policy.soft.map((p) => `\`${p}\``).join(', ')}.`,
      `- Keep patch scope disciplined (default review gate: <= ${DEFAULT_MAX_PATCH_FILES} files, <= ${Math.round(DEFAULT_MAX_PATCH_BYTES / 1024)} KiB).`,
      '- End your final response with a single machine-readable line:',
      `  \`KIKI-RESULT branch=${targetBranch} head=<sha> pr=<url|none> tests=<pass|fail|not_run>\``,
      '',
    );
  } else if (mode === 'audit') {
    lines.push(
      '## Read-Only Audit Contract (Mandatory)',
      '',
      '- READ-ONLY: Do NOT create branches, commit files, push commits, or open pull requests.',
      `- Anchor all file references and findings to \`${repo ?? 'the specified repository'}\`${baseRef ? ` at \`${baseRef}\`` : ''}${baseSha ? ` (commit \`${baseSha.slice(0, 12)}\`)` : ''}.`,
      '- Never include plaintext secrets, tokens, or credentials in the audit report.',
      '- End your final response with:',
      '  `KIKI-RESULT mode=audit status=<complete|blocked> findings=<count>`',
      '',
    );
  } else {
    lines.push(
      '## Prototype Contract',
      '',
      '- No git repository push is required. Deliver a runnable preview link or exportable bundle.',
      '- Never embed real API keys, private tokens, or credentials in generated output.',
      '- End your final response with:',
      '  `KIKI-RESULT mode=prototype preview=<url|none> artifact=<description>`',
      '',
    );
  }

  return lines.join('\n');
}
