import { execFile as nodeExecFile } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizePosixPath } from './policy.mjs';

export class GitBusError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'GitBusError';
    this.code = code;
  }
}

// Reuses the official kiki-sites Windows Node .cmd shim resolution pattern so CLIs like `codex.cmd` run with shell: false.
export async function resolveExecutable(command, env = process.env, platform = process.platform) {
  if (platform !== 'win32') return { command, prefix: [] };
  const pathEnv = env.PATH || env.Path || '';
  const candidates = path.isAbsolute(command)
    ? [command]
    : pathEnv
        .split(path.delimiter)
        .filter(Boolean)
        .flatMap((dir) => [
          path.join(dir, `${command}.exe`),
          path.join(dir, `${command}.cmd`),
          path.join(dir, command),
        ]);

  for (const candidate of candidates) {
    try {
      await access(candidate);
    } catch {
      continue;
    }
    if (/\.(?:mjs|js|cjs)$/i.test(candidate)) {
      return { command: process.execPath, prefix: [candidate] };
    }
    if (candidate.toLowerCase().endsWith('.cmd')) {
      const shim = await readFile(candidate, 'utf8');
      const match = shim.match(/"%dp0%\\([^"\r\n]+\.(?:js|mjs|cjs))"/i)
        || shim.match(/"%~dp0\\?([^"\r\n]+\.(?:js|mjs|cjs))"/i)
        || shim.match(/SET\s+"NPM_CLI_JS=%~dp0\\([^"\r\n]+\.js)"/i);
      if (match) {
        const jsEntry = path.resolve(path.dirname(candidate), match[1].replaceAll('\\', '/'));
        try {
          await access(jsEntry);
          return { command: process.execPath, prefix: [jsEntry] };
        } catch {
          continue;
        }
      }
    }
    return { command: candidate, prefix: [] };
  }
  return { command, prefix: [] };
}

export async function defaultExecFile(file, args, options = {}) {
  const env = options.env ?? process.env;
  const resolved = await resolveExecutable(file, env);
  return new Promise((resolve, reject) => {
    const child = nodeExecFile(
      resolved.command,
      [...resolved.prefix, ...args],
      {
        cwd: options.cwd,
        env,
        timeout: options.timeout ?? 60_000,
        maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
        signal: options.signal,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout ?? '';
          error.stderr = stderr ?? '';
          reject(error);
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
    if (child.stdin) {
      if (options.input !== undefined) {
        child.stdin.end(options.input, 'utf8');
      } else {
        child.stdin.end();
      }
    }
  });
}

async function runGit(repoDir, args, { execFileImpl = defaultExecFile, signal, timeout = 60_000 } = {}) {
  return execFileImpl('git', args, {
    cwd: repoDir,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    signal,
    timeout,
  });
}

export async function resolveBaseRefReadOnly(repoDir, baseRef, opts = {}) {
  if (!repoDir) return { base_ref: baseRef ?? null, base_sha: null };
  try {
    await runGit(repoDir, ['rev-parse', '--is-inside-work-tree'], opts);
  } catch {
    return { base_ref: baseRef ?? null, base_sha: null };
  }

  let resolvedRef = baseRef;
  if (!resolvedRef) {
    try {
      const { stdout } = await runGit(repoDir, ['symbolic-ref', '--short', 'HEAD'], opts);
      resolvedRef = stdout.trim() || 'HEAD';
    } catch {
      resolvedRef = 'HEAD';
    }
  }

  try {
    const { stdout } = await runGit(repoDir, ['rev-parse', '--verify', `${resolvedRef}^{commit}`], opts);
    return { base_ref: resolvedRef, base_sha: stdout.trim() || null };
  } catch {
    return { base_ref: resolvedRef, base_sha: null };
  }
}

export async function prepareIsolatedRemoteBranch({
  repoDir,
  baseRef,
  targetBranch,
  remote = 'origin',
  execFileImpl = defaultExecFile,
  signal,
}) {
  if (!repoDir) {
    throw new GitBusError(
      'no_push_remote',
      'Code mode requires a local git workspace with a writable push remote; pass a workspace git repository or use mode="audit".',
    );
  }

  try {
    await runGit(repoDir, ['rev-parse', '--is-inside-work-tree'], { execFileImpl, signal });
  } catch (cause) {
    throw new GitBusError(
      'no_push_remote',
      `Directory "${repoDir}" is not a git work tree; configure a writable git remote or use mode="audit".`,
      { cause },
    );
  }

  let pushUrl = '';
  try {
    const { stdout } = await runGit(repoDir, ['remote', 'get-url', '--push', remote], { execFileImpl, signal });
    pushUrl = stdout.trim();
  } catch (cause) {
    throw new GitBusError(
      'no_push_remote',
      `No writable push remote "${remote}" is configured; add a writable origin or use mode="audit".`,
      { cause },
    );
  }

  if (!pushUrl || pushUrl === 'no_push' || pushUrl === 'DISABLED') {
    throw new GitBusError(
      'no_push_remote',
      `Remote "${remote}" push URL is disabled; configure a writable origin or use mode="audit".`,
    );
  }

  const resolved = await resolveBaseRefReadOnly(repoDir, baseRef, { execFileImpl, signal });
  if (!resolved.base_sha) {
    throw new GitBusError(
      'invalid_base_ref',
      `Cannot resolve base_ref "${baseRef ?? 'HEAD'}" to a commit in "${repoDir}".`,
    );
  }

  // Push commit directly to remote isolated branch without changing local HEAD, index, or working tree.
  try {
    await runGit(
      repoDir,
      ['push', remote, `${resolved.base_sha}:refs/heads/${targetBranch}`],
      { execFileImpl, signal, timeout: 60_000 },
    );
  } catch (cause) {
    const stderr = String(cause?.stderr ?? cause?.message ?? '').trim();
    throw new GitBusError(
      'no_push_remote',
      `Failed to push isolated branch "${targetBranch}" to remote "${remote}"${stderr ? `: ${stderr}` : ''}`,
      { cause },
    );
  }

  return {
    base_ref: resolved.base_ref,
    base_sha: resolved.base_sha,
    target_branch: targetBranch,
    remote,
  };
}

export async function collectRemoteBranchDiff({
  repoDir,
  runId,
  baseRef,
  baseSha,
  targetBranch,
  remote = 'origin',
  artifactDir,
  execFileImpl = defaultExecFile,
  signal,
}) {
  if (!repoDir) {
    throw new GitBusError('missing_workspace', 'Code collection requires a local git workspace.');
  }
  if (!targetBranch) {
    throw new GitBusError('missing_target_branch', 'Run has no target_branch to fetch.');
  }

  const localRef = `refs/kiki-cloud/${runId}`;

  // Non-invasive fetch directly into refs/kiki-cloud/<run_id>: never touches HEAD or working tree.
  await runGit(
    repoDir,
    ['fetch', remote, `+refs/heads/${targetBranch}:${localRef}`],
    { execFileImpl, signal, timeout: 60_000 },
  );

  const { stdout: headOut } = await runGit(repoDir, ['rev-parse', localRef], { execFileImpl, signal });
  const headSha = headOut.trim();

  const effectiveBaseSha = baseSha || (await resolveBaseRefReadOnly(repoDir, baseRef, { execFileImpl, signal })).base_sha;
  if (!effectiveBaseSha) {
    throw new GitBusError('invalid_base_ref', 'Unable to determine base commit for diff comparison.');
  }

  const { stdout: numstatOut } = await runGit(
    repoDir,
    ['diff', '--numstat', `${effectiveBaseSha}..${localRef}`],
    { execFileImpl, signal },
  );
  const fileSet = new Set();
  let additions = 0;
  let deletions = 0;
  for (const line of numstatOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [addRaw, delRaw, ...rest] = line.split('\t');
    const filePath = rest.join('\t').trim();
    if (filePath) fileSet.add(normalizePosixPath(filePath));
    const add = Number.parseInt(addRaw, 10);
    const del = Number.parseInt(delRaw, 10);
    if (Number.isFinite(add)) additions += add;
    if (Number.isFinite(del)) deletions += del;
  }
  const files = [...fileSet].sort();

  const { stdout: patchText } = await runGit(
    repoDir,
    ['diff', `${effectiveBaseSha}..${localRef}`],
    { execFileImpl, signal },
  );
  const totalBytes = Buffer.byteLength(patchText, 'utf8');

  let patchFile = null;
  if (artifactDir) {
    await mkdir(artifactDir, { recursive: true });
    patchFile = path.join(artifactDir, 'diff.patch');
    await writeFile(patchFile, patchText, 'utf8');
  }

  // Side-effect-free conflict check via git merge-tree --write-tree against current base_ref (or base_sha).
  let currentBase = effectiveBaseSha;
  if (baseRef) {
    try {
      const { stdout } = await runGit(repoDir, ['rev-parse', '--verify', `${baseRef}^{commit}`], { execFileImpl, signal });
      if (stdout.trim()) currentBase = stdout.trim();
    } catch {
      // Fall back to effectiveBaseSha when baseRef is no longer locally resolvable.
    }
  }
  const conflicts = await detectMergeTreeConflicts(repoDir, currentBase, localRef, { execFileImpl, signal });

  return {
    local_ref: localRef,
    base_sha: effectiveBaseSha,
    merge_target_sha: currentBase,
    head_sha: headSha,
    files,
    additions,
    deletions,
    total_bytes: totalBytes,
    patch_file: patchFile,
    conflicts,
  };
}

export async function detectMergeTreeConflicts(repoDir, baseTreeish, incomingRef, { execFileImpl = defaultExecFile, signal } = {}) {
  try {
    await runGit(
      repoDir,
      ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', baseTreeish, incomingRef],
      { execFileImpl, signal },
    );
    return [];
  } catch (error) {
    const code = error?.code ?? error?.status;
    if (code === 1) {
      const stdout = String(error?.stdout ?? '');
      // With -z: "<tree_oid>\0<file1>\0<file2>\0\0..."
      const parts = stdout.split('\0');
      const conflicts = [];
      for (let i = 1; i < parts.length; i += 1) {
        if (!parts[i]) break;
        conflicts.push(normalizePosixPath(parts[i]));
      }
      return [...new Set(conflicts)].sort();
    }
    throw new GitBusError(
      'merge_tree_failed',
      `git merge-tree failed: ${String(error?.stderr ?? error?.message ?? error).trim()}`,
      { cause: error },
    );
  }
}

export async function checkRemoteBranchHead(repoDir, targetBranch, { remote = 'origin', execFileImpl = defaultExecFile, signal } = {}) {
  if (!repoDir || !targetBranch) return null;
  try {
    const { stdout } = await runGit(repoDir, ['ls-remote', '--heads', remote, targetBranch], { execFileImpl, signal, timeout: 15_000 });
    const first = stdout.trim().split(/\s+/)[0];
    return first && /^[0-9a-f]{40}$/i.test(first) ? first : null;
  } catch {
    return null;
  }
}
