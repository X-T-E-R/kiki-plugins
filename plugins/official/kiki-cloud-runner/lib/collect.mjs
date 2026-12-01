import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { evaluatePatchGate, redactSecrets, scanTextForSecrets } from './policy.mjs';
import { collectRemoteBranchDiff, GitBusError } from './git-bus.mjs';
import { buildCollectHandoff, buildSubmitHandoff } from './adapters/web-handoff.mjs';
import { collectCodexCloudDiffs } from './adapters/codex-cli.mjs';

const MAX_SCAN_FILE_BYTES = 512 * 1024;

export async function collectRunOutput({
  run,
  spec,
  args,
  dataDir,
  settings,
  secrets,
  workspaceRoot,
  execFileImpl,
  signal,
}) {
  const artifactDir = path.join(dataDir, 'artifacts', run.run_id);

  // Non-code modes (audit / prototype): never run git fetch or merge-tree
  if (run.mode === 'audit' || run.mode === 'prototype') {
    const hasArchivedOutput = Boolean(run.summary || run.preview_url || run.artifact_paths.length > 0);
    if (spec.transport === 'web_handoff' && run.status !== 'completed' && !hasArchivedOutput) {
      const handoff = run.status === 'pending_handoff'
        ? buildSubmitHandoff({
            runnerSpec: spec,
            seat: { account_id: run.account_id, ego_profile: run.ego_profile },
            briefFile: run.brief_file,
            mode: run.mode,
          })
        : buildCollectHandoff({ runnerSpec: spec, run });
      return {
        ok: true,
        mode: run.mode,
        run_id: run.run_id,
        status: 'needs_operator_handoff',
        handoff,
      };
    }

    const findings = [];
    if (run.summary) {
      findings.push(...scanTextForSecrets(run.summary, 'summary'));
    }
    const scannedFiles = [];
    for (const filePath of run.artifact_paths) {
      try {
        const info = await stat(filePath);
        if (!info.isFile()) continue;
        if (info.size > MAX_SCAN_FILE_BYTES) {
          scannedFiles.push({ path: filePath, scanned: false, reason: 'exceeds_text_scan_limit' });
          continue;
        }
        const buf = await readFile(filePath);
        if (buf.includes(0)) {
          scannedFiles.push({ path: filePath, scanned: false, reason: 'binary_file' });
          continue;
        }
        findings.push(...scanTextForSecrets(buf.toString('utf8'), filePath));
        scannedFiles.push({ path: filePath, scanned: true });
      } catch (error) {
        scannedFiles.push({ path: filePath, scanned: false, reason: error?.code || 'unreadable' });
      }
    }

    return {
      ok: true,
      mode: run.mode,
      run_id: run.run_id,
      status: run.status,
      summary: run.summary,
      preview_url: run.preview_url,
      artifact_paths: run.artifact_paths,
      secret_scan: {
        clean: findings.length === 0,
        findings,
        files: scannedFiles,
      },
    };
  }

  // Code mode: Codex Cloud CLI unified diff channel
  if (run.runner === 'codex_cloud') {
    const collected = await collectCodexCloudDiffs({
      run,
      attempt: args.attempt,
      artifactDir,
      cwd: workspaceRoot,
      execFileImpl,
      signal,
    });

    const evaluatedAttempts = collected.map((entry) => ({
      ...entry,
      gate: evaluatePatchGate({
        files: entry.files,
        totalBytes: entry.total_bytes,
        conflicts: [],
        extraPatternsRaw: settings.protectedPathsExtra,
        allowProtected: Boolean(args.allow_protected),
      }),
    }));

    const primary = args.attempt
      ? evaluatedAttempts[0]
      : (evaluatedAttempts.find((a) => a.gate.status === 'pass' || a.gate.status === 'pass_with_warnings') ?? evaluatedAttempts[0]);

    return {
      ok: true,
      mode: 'code',
      channel: 'codex_diff',
      run_id: run.run_id,
      attempt_selected: primary?.attempt ?? 1,
      attempts: evaluatedAttempts,
      gate: primary?.gate ?? null,
    };
  }

  // Code mode: GitHub / Git branch channel (non-invasive fetch to refs/kiki-cloud/<run_id>)
  try {
    const diff = await collectRemoteBranchDiff({
      repoDir: workspaceRoot,
      runId: run.run_id,
      baseRef: run.base_ref,
      baseSha: run.base_sha,
      targetBranch: run.target_branch,
      artifactDir,
      execFileImpl,
      signal,
    });

    const gate = evaluatePatchGate({
      files: diff.files,
      totalBytes: diff.total_bytes,
      conflicts: diff.conflicts,
      extraPatternsRaw: settings.protectedPathsExtra,
      allowProtected: Boolean(args.allow_protected),
    });

    return {
      ok: true,
      mode: 'code',
      channel: 'git_branch',
      run_id: run.run_id,
      local_ref: diff.local_ref,
      base_sha: diff.base_sha,
      merge_target_sha: diff.merge_target_sha,
      head_sha: diff.head_sha,
      patch_file: diff.patch_file,
      files: diff.files,
      additions: diff.additions,
      deletions: diff.deletions,
      total_bytes: diff.total_bytes,
      gate,
    };
  } catch (error) {
    if (error instanceof GitBusError) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    return {
      ok: false,
      error: {
        code: 'git_collect_failed',
        message: redactSecrets(error?.message ?? String(error), secrets),
      },
    };
  }
}
