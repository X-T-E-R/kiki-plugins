import { getRunnerSpec } from './catalog.mjs';
import { DEFAULT_COOLDOWN_MS } from './ledger.mjs';
import { checkRemoteBranchHead } from './git-bus.mjs';
import { buildCollectHandoff, buildSubmitHandoff } from './adapters/web-handoff.mjs';
import { reconcileCopilotRun, resolveGithubToken } from './adapters/copilot.mjs';
import { reconcileCodexCloudRun } from './adapters/codex-cli.mjs';
import { reconcileDevinRun } from './adapters/devin-v3.mjs';

const ACTIVE_STATUSES = new Set(['pending_handoff', 'outcome_unknown', 'running', 'waiting_input']);

export function isNonGithubWebRun(spec, run) {
  return spec?.transport === 'web_handoff' && (spec.artifact_channel !== 'github_pr' || run.mode !== 'code');
}

export async function reconcileSingleRun({
  run,
  ledger,
  settings,
  workspaceRoot,
  signal,
  now,
  nowIso,
  fetchImpl,
  execFileImpl,
  devinApiBaseUrl,
  githubApiBaseUrl,
}) {
  const spec = getRunnerSpec(run.runner);
  if (!spec || !ACTIVE_STATUSES.has(run.status)) {
    return { run, needs_operator_handoff: false, handoff: null };
  }

  if (spec.transport === 'web_handoff') {
    if (run.status === 'pending_handoff') {
      return {
        run,
        needs_operator_handoff: true,
        handoff: buildSubmitHandoff({
          runnerSpec: spec,
          seat: { account_id: run.account_id, ego_profile: run.ego_profile },
          briefFile: run.brief_file,
          mode: run.mode,
        }),
      };
    }

    if (run.status === 'running' && run.mode === 'code' && spec.artifact_channel === 'github_pr' && run.target_branch && workspaceRoot) {
      const remoteHead = await checkRemoteBranchHead(workspaceRoot, run.target_branch, { execFileImpl, signal });
      if (remoteHead && run.base_sha && remoteHead !== run.base_sha) {
        const updated = ledger.updateRun(run.run_id, {
          status: 'completed',
          output_kind: 'branch',
          last_checked_at: nowIso,
          updated_at: nowIso,
        });
        return { run: updated, needs_operator_handoff: false, handoff: null };
      }
    }

    if (run.status === 'running' && isNonGithubWebRun(spec, run)) {
      const updated = ledger.updateRun(run.run_id, { last_checked_at: nowIso });
      return {
        run: updated,
        needs_operator_handoff: true,
        handoff: buildCollectHandoff({ runnerSpec: spec, run: updated }),
      };
    }

    const updated = ledger.updateRun(run.run_id, { last_checked_at: nowIso });
    return { run: updated, needs_operator_handoff: false, handoff: null };
  }

  if (run.runner === 'devin_api' && run.external_id) {
    const apiKey = typeof settings.devinApiKey === 'string' ? settings.devinApiKey.trim() : '';
    const orgId = typeof settings.devinOrgId === 'string' ? settings.devinOrgId.trim() : '';
    if (apiKey && orgId) {
      const update = await reconcileDevinRun({
        run,
        orgId,
        apiKey,
        apiBaseUrl: devinApiBaseUrl,
        fetchImpl,
        signal,
      });
      if (update) {
        if (update.quota_exhausted) {
          const limitedUntil = new Date(now() + DEFAULT_COOLDOWN_MS).toISOString();
          ledger.setAccountHold({
            runner: 'devin_api',
            accountId: run.account_id || `org:${orgId}`,
            limitedAt: nowIso,
            limitedUntil,
            reason: update.quota_reason || 'out_of_quota',
          });
        }
        const updated = ledger.updateRun(run.run_id, {
          status: update.status,
          session_url: update.session_url,
          pr_url: update.pr_url,
          output_kind: update.output_kind,
          summary: update.summary,
          last_checked_at: nowIso,
          updated_at: nowIso,
        });
        return { run: updated, needs_operator_handoff: false, handoff: null };
      }
    }
    return { run, needs_operator_handoff: false, handoff: null };
  }

  if (run.runner === 'copilot_cloud' && run.external_id) {
    const token = await resolveGithubToken({ settings, execFileImpl, signal });
    if (token) {
      const update = await reconcileCopilotRun({
        run,
        token,
        apiBaseUrl: githubApiBaseUrl,
        fetchImpl,
        signal,
      });
      if (update) {
        const updated = ledger.updateRun(run.run_id, {
          status: update.status,
          output_kind: update.output_kind,
          pr_url: update.pr_url,
          target_branch: update.target_branch,
          last_checked_at: nowIso,
          updated_at: nowIso,
        });
        return { run: updated, needs_operator_handoff: false, handoff: null };
      }
    }
    return { run, needs_operator_handoff: false, handoff: null };
  }

  if (run.runner === 'codex_cloud' && run.external_id) {
    const update = await reconcileCodexCloudRun({
      run,
      cwd: workspaceRoot,
      execFileImpl,
      signal,
    });
    if (update) {
      const updated = ledger.updateRun(run.run_id, {
        status: update.status,
        session_url: update.session_url ?? run.session_url,
        output_kind: update.output_kind,
        attempts: update.attempt_total ?? run.attempts,
        summary: update.summary,
        last_checked_at: nowIso,
        updated_at: nowIso,
      });
      return { run: updated, needs_operator_handoff: false, handoff: null };
    }
  }

  return { run, needs_operator_handoff: false, handoff: null };
}
