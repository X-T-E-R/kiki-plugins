import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  discoverWebSeats,
  getRunnerSpec,
  inferAndValidateMode,
  listRunnerSpecs,
} from './catalog.mjs';
import { CloudRunnerLedger, DEFAULT_COOLDOWN_MS } from './ledger.mjs';
import {
  buildIsolatedBranchName,
  compileWorkOrder,
  computePayloadHash,
  deriveWorkKey,
  redactSecrets,
  sha256Hex,
} from './policy.mjs';
import {
  defaultExecFile,
  GitBusError,
  prepareIsolatedRemoteBranch,
  resolveBaseRefReadOnly,
} from './git-bus.mjs';
import { buildFollowUpHandoff, buildSubmitHandoff } from './adapters/web-handoff.mjs';
import {
  dispatchCopilotRun,
  followUpCopilotRun,
  parseOwnerRepo,
  resolveGithubToken,
  stopCopilotRun,
} from './adapters/copilot.mjs';
import { dispatchCodexCloudRun, probeCodexCli } from './adapters/codex-cli.mjs';
import { dispatchDevinRun, followUpDevinRun, stopDevinRun } from './adapters/devin-v3.mjs';
import { reconcileSingleRun } from './reconcile.mjs';
import { collectRunOutput } from './collect.mjs';

function err(code, message, extra = {}) {
  return {
    ok: false,
    error: {
      code,
      message,
      ...extra,
    },
  };
}

export function resolveDataDir(context) {
  const kikiHome = context?.kikiHome;
  if (typeof kikiHome !== 'string' || !kikiHome.trim()) {
    return {
      ok: false,
      error: err('kiki_home_missing', 'The host did not provide context.kikiHome; kiki-cloud-runner requires context.kikiHome to locate plugin-data/kiki-cloud-runner.'),
    };
  }
  return {
    ok: true,
    kikiHome: kikiHome.trim(),
    dataDir: path.join(kikiHome.trim(), 'plugin-data', 'kiki-cloud-runner'),
  };
}

function parseIsoOrNull(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
}

export function createCloudRunnerService(deps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const execFileImpl = deps.execFileImpl ?? defaultExecFile;
  const now = deps.now ?? (() => Date.now());
  const devinApiBaseUrl = deps.devinApiBaseUrl;
  const githubApiBaseUrl = deps.githubApiBaseUrl;

  function openLedger(dataDir) {
    return new CloudRunnerLedger(path.join(dataDir, 'ledger.sqlite'));
  }

  function settingsOf(context) {
    return context?.settings && typeof context.settings === 'object' ? context.settings : {};
  }

  function secretsOf(settings) {
    return [settings.devinApiKey, settings.githubToken].filter((v) => typeof v === 'string' && v.trim());
  }

  async function selectWebSeat({ kikiHome, settings, spec, ledger, requestedAccountId, nowIso }) {
    const discovered = await discoverWebSeats({
      kikiHome,
      webSeatOverrides: settings.webSeatOverrides,
      runnerSpec: spec,
    });
    const activeHolds = ledger.listActiveHolds(nowIso, spec.id);
    const holdByAccount = new Map(activeHolds.map((h) => [h.account_id, h]));

    if (requestedAccountId) {
      const matched = discovered.find((s) => s.account_id === requestedAccountId || s.ego_profile === requestedAccountId) ?? {
        account_id: requestedAccountId,
        ego_profile: null,
        ai_autonomous: false,
        source: 'explicit',
      };
      const hold = holdByAccount.get(matched.account_id);
      if (hold) {
        return {
          ok: false,
          error: err('account_on_cooldown', `Account "${matched.account_id}" for ${spec.id} is on cooldown until ${hold.limited_until}.`, {
            account_id: matched.account_id,
            limited_until: hold.limited_until,
          }),
        };
      }
      return { ok: true, seat: matched, discovered };
    }

    if (discovered.length === 0) {
      return {
        ok: false,
        error: err(
          'runner_unconfigured',
          `No Ego browser seat discovered for ${spec.id} (${spec.domain}). Configure webSeatOverrides, add the domain to ego-profiles/site-profiles.json, or pass an explicit account_id.`,
        ),
      };
    }

    const available = discovered.find((s) => !holdByAccount.has(s.account_id));
    if (!available) {
      return {
        ok: false,
        error: err('all_seats_on_cooldown', `All discovered web seats for ${spec.id} are currently on cooldown.`, {
          next_available_at: activeHolds[0]?.limited_until ?? null,
          holds: activeHolds,
        }),
      };
    }
    return { ok: true, seat: available, discovered };
  }

  async function cloudRunners(args = {}, context = {}) {
    const loc = resolveDataDir(context);
    if (!loc.ok) return loc.error;

    const settings = settingsOf(context);
    const signal = context?.signal;
    const nowIso = new Date(now()).toISOString();
    const view = args.view ?? 'runners';

    const ledger = openLedger(loc.dataDir);
    try {
      if (view === 'runs') {
        const rows = ledger.listRuns({
          runIds: args.run_ids,
          runner: args.runner,
          status: args.status,
          limit: args.limit ?? 20,
        });

        const projected = [];
        for (const row of rows) {
          if (args.refresh) {
            try {
              const reconciled = await reconcileSingleRun({
                run: row,
                ledger,
                settings,
                workspaceRoot: context?.workspaceRoot,
                signal,
                now,
                nowIso,
                fetchImpl,
                execFileImpl,
                devinApiBaseUrl,
                githubApiBaseUrl,
              });
              projected.push({
                ...reconciled.run,
                ...(reconciled.handoff ? { needs_operator_handoff: true, handoff: reconciled.handoff } : {}),
              });
            } catch (error) {
              projected.push({
                ...row,
                reconcile_error: redactSecrets(error?.message ?? String(error), secretsOf(settings)),
              });
            }
          } else {
            const spec = getRunnerSpec(row.runner);
            if (row.status === 'pending_handoff' && spec?.transport === 'web_handoff') {
              projected.push({
                ...row,
                needs_operator_handoff: true,
                handoff: buildSubmitHandoff({
                  runnerSpec: spec,
                  seat: { account_id: row.account_id, ego_profile: row.ego_profile },
                  briefFile: row.brief_file,
                  mode: row.mode,
                }),
              });
            } else {
              projected.push({ ...row });
            }
          }
        }

        return {
          ok: true,
          view: 'runs',
          refreshed: Boolean(args.refresh),
          runs: projected,
        };
      }

      const activeHolds = ledger.listActiveHolds(nowIso);
      const holdsByRunner = new Map();
      for (const hold of activeHolds) {
        if (!holdsByRunner.has(hold.runner)) holdsByRunner.set(hold.runner, []);
        holdsByRunner.get(hold.runner).push(hold);
      }

      const specs = listRunnerSpecs().filter((s) => !args.runner || s.id === args.runner);
      const [ghToken, codexReady] = await Promise.all([
        specs.some((s) => s.id === 'copilot_cloud')
          ? resolveGithubToken({ settings, execFileImpl, signal })
          : Promise.resolve(null),
        specs.some((s) => s.id === 'codex_cloud')
          ? probeCodexCli({ execFileImpl, signal })
          : Promise.resolve(false),
      ]);

      const runners = [];
      for (const spec of specs) {
        const runnerHolds = holdsByRunner.get(spec.id) ?? [];
        const holdByAccount = new Map(runnerHolds.map((h) => [h.account_id, h]));

        let configured = false;
        let seats = [];

        if (spec.id === 'devin_api') {
          const orgId = typeof settings.devinOrgId === 'string' ? settings.devinOrgId.trim() : '';
          const hasKey = typeof settings.devinApiKey === 'string' && settings.devinApiKey.trim().length > 0;
          configured = Boolean(hasKey && orgId);
          const accountId = orgId ? `org:${orgId}` : 'default';
          const hold = holdByAccount.get(accountId);
          seats = [{
            account_id: accountId,
            status: hold ? 'cooldown' : configured ? 'available' : 'unconfigured',
            ...(hold ? { limited_until: hold.limited_until, reason: hold.reason } : {}),
          }];
        } else if (spec.id === 'copilot_cloud') {
          configured = Boolean(ghToken);
          const hold = holdByAccount.get('github-default');
          seats = [{
            account_id: 'github-default',
            status: hold ? 'cooldown' : configured ? 'available' : 'unconfigured',
            ...(hold ? { limited_until: hold.limited_until, reason: hold.reason } : {}),
          }];
        } else if (spec.id === 'codex_cloud') {
          configured = Boolean(codexReady);
          const hold = holdByAccount.get('codex-cli');
          seats = [{
            account_id: 'codex-cli',
            status: hold ? 'cooldown' : configured ? 'available' : 'unconfigured',
            ...(hold ? { limited_until: hold.limited_until, reason: hold.reason } : {}),
          }];
        } else if (spec.transport === 'web_handoff') {
          const discovered = await discoverWebSeats({
            kikiHome: loc.kikiHome,
            webSeatOverrides: settings.webSeatOverrides,
            runnerSpec: spec,
          });
          configured = discovered.length > 0;
          seats = discovered.map((seat) => {
            const hold = holdByAccount.get(seat.account_id);
            return {
              account_id: seat.account_id,
              ego_profile: seat.ego_profile,
              ai_autonomous: seat.ai_autonomous,
              source: seat.source,
              status: hold ? 'cooldown' : 'available',
              ...(hold ? { limited_until: hold.limited_until, reason: hold.reason } : {}),
            };
          });
        }

        runners.push({
          id: spec.id,
          label: spec.label,
          transport: spec.transport,
          modes: [...spec.modes],
          supports_attempts: spec.supports_attempts,
          supports_follow_up: spec.supports_follow_up,
          supports_remote_stop: spec.supports_remote_stop,
          artifact_channel: spec.artifact_channel,
          configured,
          seats,
          active_holds: runnerHolds,
        });
      }

      return { ok: true, view: 'runners', runners };
    } finally {
      ledger.close();
    }
  }

  async function cloudDispatch(args = {}, context = {}) {
    const loc = resolveDataDir(context);
    if (!loc.ok) return loc.error;

    const spec = getRunnerSpec(args.runner);
    if (!spec) return err('unknown_runner', `Unknown runner "${args.runner ?? ''}".`);
    if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
      return err('invalid_prompt', 'prompt must be a non-empty string.');
    }

    const modeCheck = inferAndValidateMode(spec, { mode: args.mode, repo: args.repo });
    if (!modeCheck.ok) return err(modeCheck.code, modeCheck.message);
    const mode = modeCheck.mode;

    const attempts = args.attempts ?? 1;
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 4) {
      return err('invalid_attempts', 'attempts must be an integer between 1 and 4.');
    }
    if (attempts > 1 && !spec.supports_attempts) {
      return err('unsupported_attempts', `Runner "${spec.id}" does not support attempts > 1.`);
    }

    const settings = settingsOf(context);
    const signal = context?.signal;
    const workspaceRoot = context?.workspaceRoot;
    const nowIso = new Date(now()).toISOString();

    const defaultAcu = Number.isFinite(Number(settings.defaultMaxAcu)) ? Number(settings.defaultMaxAcu) : null;
    const maxAcuLimit = args.max_acu_limit ?? (spec.id === 'devin_api' ? defaultAcu : null);

    const workKey = typeof args.work_key === 'string' && args.work_key.trim()
      ? args.work_key.trim()
      : deriveWorkKey({
          runner: spec.id,
          mode,
          repo: args.repo,
          base_ref: args.base_ref,
          prompt: args.prompt,
        });

    const payloadHash = computePayloadHash({
      runner: spec.id,
      mode,
      repo: args.repo,
      base_ref: args.base_ref,
      prompt: args.prompt,
      attempts,
      max_acu_limit: maxAcuLimit,
    });

    const ledger = openLedger(loc.dataDir);
    try {
      const existing = ledger.getRunByWorkKey(spec.id, workKey);
      if (existing) {
        if (existing.payload_hash === payloadHash) {
          const response = { ok: true, idempotent_replay: true, run: existing };
          if (existing.status === 'pending_handoff' && spec.transport === 'web_handoff') {
            response.status = 'needs_operator_handoff';
            response.handoff = buildSubmitHandoff({
              runnerSpec: spec,
              seat: { account_id: existing.account_id, ego_profile: existing.ego_profile },
              briefFile: existing.brief_file,
              mode: existing.mode,
            });
          }
          return response;
        }
        return err(
          'work_key_conflict',
          `work_key "${workKey}" for runner "${spec.id}" already exists with a different payload (existing run_id=${existing.run_id}, status=${existing.status}).`,
          { existing_run_id: existing.run_id, existing_status: existing.status },
        );
      }

      let accountId = args.account_id ?? null;
      let egoProfile = null;
      let resolvedGithubToken = null;
      let devinApiKey = null;
      let devinOrgId = null;

      if (spec.transport === 'web_handoff') {
        const seatResult = await selectWebSeat({
          kikiHome: loc.kikiHome,
          settings,
          spec,
          ledger,
          requestedAccountId: args.account_id,
          nowIso,
        });
        if (!seatResult.ok) return seatResult.error;
        accountId = seatResult.seat.account_id;
        egoProfile = seatResult.seat.ego_profile;
      } else if (spec.id === 'devin_api') {
        devinApiKey = typeof settings.devinApiKey === 'string' ? settings.devinApiKey.trim() : '';
        devinOrgId = typeof settings.devinOrgId === 'string' ? settings.devinOrgId.trim() : '';
        if (!devinApiKey || !devinOrgId) {
          return err('runner_unconfigured', 'devin_api requires both devinApiKey and devinOrgId in plugin settings.');
        }
        accountId = accountId || `org:${devinOrgId}`;
      } else if (spec.id === 'copilot_cloud') {
        if (!parseOwnerRepo(args.repo)) {
          return err('invalid_repo', 'copilot_cloud requires repo in "owner/repo" format.');
        }
        resolvedGithubToken = await resolveGithubToken({ settings, execFileImpl, signal });
        if (!resolvedGithubToken) {
          return err('runner_unconfigured', 'copilot_cloud requires githubToken in plugin settings or `gh auth token`.');
        }
        accountId = accountId || 'github-default';
      } else if (spec.id === 'codex_cloud') {
        accountId = accountId || 'codex-cli';
      }

      // Enforce active account cooldown holds before any git push or billable API/CLI submission.
      if (spec.transport !== 'web_handoff' && accountId) {
        const activeHold = ledger.listActiveHolds(nowIso, spec.id).find((h) => h.account_id === accountId);
        if (activeHold) {
          return err(
            'account_on_cooldown',
            `Account "${accountId}" for ${spec.id} is on cooldown until ${activeHold.limited_until} (${activeHold.reason || 'quota_exhausted'}).`,
            {
              account_id: accountId,
              limited_until: activeHold.limited_until,
              reason: activeHold.reason,
            },
          );
        }
      }

      let resolvedBaseRef = args.base_ref ?? null;
      let resolvedBaseSha = null;
      let targetBranch = null;

      if (mode === 'code') {
        targetBranch = buildIsolatedBranchName(spec.id, workKey);
        try {
          const gitPrep = await prepareIsolatedRemoteBranch({
            repoDir: workspaceRoot,
            baseRef: args.base_ref,
            targetBranch,
            execFileImpl,
            signal,
          });
          resolvedBaseRef = gitPrep.base_ref;
          resolvedBaseSha = gitPrep.base_sha;
        } catch (error) {
          if (error instanceof GitBusError) return err(error.code, error.message);
          throw error;
        }
      } else if (mode === 'audit') {
        const readOnlyRef = await resolveBaseRefReadOnly(workspaceRoot, args.base_ref, { execFileImpl, signal });
        resolvedBaseRef = readOnlyRef.base_ref;
        resolvedBaseSha = readOnlyRef.base_sha;
      }

      const runId = `cr_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
      const briefsDir = path.join(loc.dataDir, 'briefs');
      await mkdir(briefsDir, { recursive: true });
      const briefFile = path.join(briefsDir, `${runId}.md`);

      const briefText = compileWorkOrder({
        runId,
        workKey,
        runner: spec.id,
        mode,
        prompt: args.prompt,
        repo: args.repo,
        baseRef: resolvedBaseRef,
        baseSha: resolvedBaseSha,
        targetBranch,
        extraPatternsRaw: settings.protectedPathsExtra,
      });
      await writeFile(briefFile, briefText, 'utf8');

      // Persist before external submission so crashes/timeouts never allow blind duplicate billing.
      const initialStatus = spec.transport === 'web_handoff' ? 'pending_handoff' : 'outcome_unknown';
      const createdRun = ledger.insertRun({
        run_id: runId,
        work_key: workKey,
        payload_hash: payloadHash,
        runner: spec.id,
        transport: spec.transport,
        mode,
        account_id: accountId,
        ego_profile: egoProfile,
        repo: args.repo ?? null,
        base_ref: resolvedBaseRef,
        base_sha: resolvedBaseSha,
        target_branch: targetBranch,
        attempts,
        brief_file: briefFile,
        status: initialStatus,
        output_kind: 'none',
        created_at: nowIso,
        updated_at: nowIso,
      });

      if (spec.transport === 'web_handoff') {
        return {
          ok: true,
          idempotent_replay: false,
          status: 'needs_operator_handoff',
          run: createdRun,
          handoff: buildSubmitHandoff({
            runnerSpec: spec,
            seat: { account_id: accountId, ego_profile: egoProfile },
            briefFile,
            mode,
          }),
        };
      }

      try {
        let remoteResult;
        if (spec.id === 'devin_api') {
          remoteResult = await dispatchDevinRun({
            orgId: devinOrgId,
            apiKey: devinApiKey,
            workKey,
            brief: briefText,
            repo: args.repo,
            maxAcuLimit,
            apiBaseUrl: devinApiBaseUrl,
            fetchImpl,
            signal,
          });
        } else if (spec.id === 'copilot_cloud') {
          const shortTitle = args.prompt.trim().split(/\r?\n/)[0].slice(0, 120);
          remoteResult = await dispatchCopilotRun({
            repo: args.repo,
            workKey,
            title: shortTitle,
            brief: briefText,
            assignmentBaseBranch: resolvedBaseRef,
            workingBranch: targetBranch,
            mode,
            token: resolvedGithubToken,
            apiBaseUrl: githubApiBaseUrl,
            fetchImpl,
            signal,
          });
        } else if (spec.id === 'codex_cloud') {
          remoteResult = await dispatchCodexCloudRun({
            envLabel: args.repo,
            branch: targetBranch ?? resolvedBaseRef,
            attempts,
            brief: briefText,
            cwd: workspaceRoot,
            execFileImpl,
            signal,
          });
        }

        const settledIso = new Date(now()).toISOString();
        ledger.clearAccountHoldIfOlder(spec.id, accountId, nowIso);
        const updated = ledger.updateRun(runId, {
          external_id: remoteResult.external_id,
          session_url: remoteResult.session_url,
          status: remoteResult.status,
          output_kind: remoteResult.output_kind,
          last_checked_at: settledIso,
          updated_at: settledIso,
        });
        return { ok: true, idempotent_replay: false, run: updated };
      } catch (error) {
        const failedIso = new Date(now()).toISOString();
        const safeMessage = redactSecrets(error?.message ?? String(error), secretsOf(settings));
        const isUnknown = Boolean(error?.outcomeUnknown);
        const updated = ledger.updateRun(runId, {
          status: isUnknown ? 'outcome_unknown' : 'failed',
          summary: safeMessage,
          updated_at: failedIso,
        });
        return {
          ok: false,
          outcome_unknown: isUnknown,
          run: updated,
          error: {
            code: isUnknown ? 'outcome_unknown' : (error?.code || 'dispatch_failed'),
            message: safeMessage,
          },
        };
      }
    } finally {
      ledger.close();
    }
  }

  async function cloudTask(args = {}, context = {}) {
    const loc = resolveDataDir(context);
    if (!loc.ok) return loc.error;

    const settings = settingsOf(context);
    const signal = context?.signal;
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();

    const ledger = openLedger(loc.dataDir);
    try {
      const run = ledger.getRunById(args.run_id);
      if (!run) return err('run_not_found', `No tracked run found for run_id "${args.run_id ?? ''}".`);
      const spec = getRunnerSpec(run.runner);
      if (!spec) return err('unknown_runner', `Tracked run references unknown runner "${run.runner}".`);

      if (args.action === 'attach') {
        const incomingUrl = typeof args.session_url === 'string' && args.session_url.trim() ? args.session_url.trim() : null;
        if (incomingUrl && run.session_url && run.session_url !== incomingUrl) {
          return err(
            'session_url_conflict',
            `Refusing to silently overwrite existing session_url "${run.session_url}" with "${incomingUrl}".`,
            { existing_session_url: run.session_url },
          );
        }

        const outcome = args.outcome ?? (incomingUrl ? 'submitted' : null);
        if (!outcome) return err('invalid_attach', 'action="attach" requires either outcome or session_url.');

        if (outcome === 'quota_exhausted') {
          const discovered = spec.transport === 'web_handoff'
            ? await discoverWebSeats({
                kikiHome: loc.kikiHome,
                webSeatOverrides: settings.webSeatOverrides,
                runnerSpec: spec,
              })
            : [];
          const rawAccount = args.account_id || run.account_id || `web:${spec.domain}:default`;
          const matchedSeat = discovered.find((s) => s.account_id === rawAccount || s.ego_profile === rawAccount);
          const exhaustedAccountId = matchedSeat?.account_id ?? rawAccount;

          const parsedReset = parseIsoOrNull(args.reset_at);
          const limitedUntil = parsedReset && Date.parse(parsedReset) > nowMs
            ? parsedReset
            : new Date(nowMs + DEFAULT_COOLDOWN_MS).toISOString();

          const hold = ledger.setAccountHold({
            runner: run.runner,
            accountId: exhaustedAccountId,
            limitedAt: nowIso,
            limitedUntil,
            reason: args.summary || 'quota_exhausted',
          });

          const activeHolds = ledger.listActiveHolds(nowIso, run.runner);
          const holdSet = new Set(activeHolds.map((h) => h.account_id));
          const nextSeat = discovered.find((s) => s.account_id !== exhaustedAccountId && !holdSet.has(s.account_id)) ?? null;

          if (nextSeat) {
            const updated = ledger.updateRun(run.run_id, {
              account_id: nextSeat.account_id,
              ego_profile: nextSeat.ego_profile,
              status: 'pending_handoff',
              summary: args.summary ?? `Rotated from ${exhaustedAccountId} due to quota_exhausted`,
              updated_at: nowIso,
            });
            return {
              ok: true,
              action: 'attach',
              outcome: 'quota_exhausted',
              status: 'needs_operator_handoff',
              cooldown_recorded: hold,
              rotated_from: exhaustedAccountId,
              rotated_to: nextSeat.account_id,
              run: updated,
              handoff: buildSubmitHandoff({
                runnerSpec: spec,
                seat: nextSeat,
                briefFile: updated.brief_file,
                mode: updated.mode,
              }),
            };
          }

          const updated = ledger.updateRun(run.run_id, {
            status: 'waiting_input',
            summary: args.summary ?? `Quota exhausted on ${exhaustedAccountId}; no alternative un-cooled seat available.`,
            updated_at: nowIso,
          });
          return {
            ok: true,
            action: 'attach',
            outcome: 'quota_exhausted',
            all_seats_on_cooldown: true,
            cooldown_recorded: hold,
            next_available_at: activeHolds[0]?.limited_until ?? limitedUntil,
            run: updated,
          };
        }

        if (outcome === 'submitted') {
          if (run.status === 'completed' || run.status === 'failed' || run.status === 'stopped') {
            return err('run_already_terminal', `Run "${run.run_id}" is already in terminal status "${run.status}"; cannot regress to running.`);
          }
          const isIdempotent = Boolean(
            incomingUrl
            && run.session_url === incomingUrl
            && run.status === 'running'
            && (!args.account_id || args.account_id === run.account_id),
          );
          if (isIdempotent) return { ok: true, action: 'attach', idempotent_replay: true, run };
          const updated = ledger.updateRun(run.run_id, {
            session_url: incomingUrl ?? run.session_url,
            account_id: args.account_id ?? run.account_id,
            status: 'running',
            summary: args.summary ?? run.summary,
            last_checked_at: nowIso,
            updated_at: nowIso,
          });
          return { ok: true, action: 'attach', idempotent_replay: false, run: updated };
        }

        if (outcome === 'completed') {
          if (run.status === 'completed') {
            const sameSummary = args.summary === undefined || args.summary === run.summary;
            const samePreview = args.preview_url === undefined || args.preview_url === run.preview_url;
            const sameArtifacts = args.artifact_paths === undefined
              || JSON.stringify(args.artifact_paths) === JSON.stringify(run.artifact_paths);
            if (sameSummary && samePreview && sameArtifacts) {
              return { ok: true, action: 'attach', idempotent_replay: true, run };
            }
            return err(
              'run_already_terminal',
              `Run "${run.run_id}" is already completed; refusing to overwrite finalized completion artifacts or summary.`,
            );
          }
          if (run.status === 'failed' || run.status === 'stopped') {
            return err(
              'run_already_terminal',
              `Run "${run.run_id}" is already in terminal status "${run.status}"; cannot attach outcome="completed".`,
            );
          }
          const artifactPaths = Array.isArray(args.artifact_paths) ? args.artifact_paths : run.artifact_paths;
          const previewUrl = args.preview_url ?? run.preview_url;
          const outputKind = (artifactPaths.length > 0 || previewUrl)
            ? 'artifact'
            : (run.output_kind === 'none' && args.summary ? 'artifact' : run.output_kind);
          const updated = ledger.updateRun(run.run_id, {
            session_url: incomingUrl ?? run.session_url,
            account_id: args.account_id ?? run.account_id,
            summary: args.summary ?? run.summary,
            preview_url: previewUrl,
            artifact_paths: artifactPaths,
            status: 'completed',
            output_kind: outputKind,
            last_checked_at: nowIso,
            updated_at: nowIso,
          });
          return { ok: true, action: 'attach', idempotent_replay: false, run: updated };
        }

        if (outcome === 'login_required') {
          if (run.status === 'completed' || run.status === 'failed' || run.status === 'stopped') {
            return err('run_already_terminal', `Run "${run.run_id}" is already in terminal status "${run.status}".`);
          }
          const updated = ledger.updateRun(run.run_id, {
            session_url: incomingUrl ?? run.session_url,
            account_id: args.account_id ?? run.account_id,
            status: 'waiting_input',
            summary: args.summary ?? 'Browser session requires login before continuing.',
            updated_at: nowIso,
          });
          return { ok: true, action: 'attach', run: updated };
        }

        if (run.status === 'failed') {
          const sameSummary = args.summary === undefined || args.summary === run.summary;
          if (sameSummary) return { ok: true, action: 'attach', idempotent_replay: true, run };
          return err('run_already_terminal', `Run "${run.run_id}" is already failed; refusing to overwrite failure summary.`);
        }
        if (run.status === 'completed' || run.status === 'stopped') {
          return err('run_already_terminal', `Run "${run.run_id}" is already in terminal status "${run.status}".`);
        }
        const updated = ledger.updateRun(run.run_id, {
          session_url: incomingUrl ?? run.session_url,
          account_id: args.account_id ?? run.account_id,
          status: 'failed',
          summary: args.summary ?? 'Run reported failed.',
          updated_at: nowIso,
        });
        return { ok: true, action: 'attach', idempotent_replay: false, run: updated };
      }

      if (args.action === 'follow_up') {
        if (typeof args.message !== 'string' || !args.message.trim()) {
          return err('invalid_message', 'action="follow_up" requires a non-empty message.');
        }

        if (run.runner === 'devin_api') {
          const apiKey = typeof settings.devinApiKey === 'string' ? settings.devinApiKey.trim() : '';
          const orgId = typeof settings.devinOrgId === 'string' ? settings.devinOrgId.trim() : '';
          if (!apiKey || !orgId) {
            return err('runner_unconfigured', 'devin_api requires devinApiKey and devinOrgId for follow_up.');
          }
          try {
            await followUpDevinRun({
              run,
              orgId,
              apiKey,
              message: args.message.trim(),
              apiBaseUrl: devinApiBaseUrl,
              fetchImpl,
              signal,
            });
            const updated = ledger.updateRun(run.run_id, {
              status: 'running',
              last_checked_at: nowIso,
              updated_at: nowIso,
            });
            return { ok: true, action: 'follow_up', delivered: true, run: updated };
          } catch (error) {
            const safeMsg = redactSecrets(error?.message ?? String(error), secretsOf(settings));
            if (error?.outcomeUnknown) {
              const updated = ledger.updateRun(run.run_id, {
                status: 'outcome_unknown',
                summary: safeMsg,
                updated_at: nowIso,
              });
              return { ok: false, outcome_unknown: true, run: updated, error: { code: 'outcome_unknown', message: safeMsg } };
            }
            return err(error?.code || 'follow_up_failed', safeMsg);
          }
        }

        if (run.runner === 'copilot_cloud') {
          const token = await resolveGithubToken({ settings, execFileImpl, signal });
          if (!token) return err('runner_unconfigured', 'copilot_cloud requires githubToken or `gh auth token` for follow_up.');
          try {
            const res = await followUpCopilotRun({
              run,
              message: args.message.trim(),
              token,
              apiBaseUrl: githubApiBaseUrl,
              fetchImpl,
              signal,
            });
            const updated = ledger.updateRun(run.run_id, {
              status: 'running',
              last_checked_at: nowIso,
              updated_at: nowIso,
            });
            return {
              ok: true,
              action: 'follow_up',
              delivered: true,
              comment_url: res.comment_url,
              target_number: res.target_number,
              run: updated,
            };
          } catch (error) {
            const safeMsg = redactSecrets(error?.message ?? String(error), secretsOf(settings));
            if (error?.outcomeUnknown) {
              const updated = ledger.updateRun(run.run_id, {
                status: 'outcome_unknown',
                summary: safeMsg,
                updated_at: nowIso,
              });
              return { ok: false, outcome_unknown: true, run: updated, error: { code: 'outcome_unknown', message: safeMsg } };
            }
            return err(error?.code || 'follow_up_failed', safeMsg);
          }
        }

        if (run.session_url) {
          const briefsDir = path.join(loc.dataDir, 'briefs');
          await mkdir(briefsDir, { recursive: true });
          const followUpFile = path.join(briefsDir, `${run.run_id}-followup-${sha256Hex(`${nowIso}:${args.message}`).slice(0, 8)}.md`);
          await writeFile(followUpFile, args.message.trim() + '\n', 'utf8');
          return {
            ok: true,
            action: 'follow_up',
            delivered: false,
            supports_follow_up: false,
            status: 'needs_operator_handoff',
            detail: `Runner "${run.runner}" has no direct follow-up API; send the follow-up via operator handoff.`,
            handoff: buildFollowUpHandoff({ runnerSpec: spec, run, briefFile: followUpFile }),
            run,
          };
        }

        return err(
          'follow_up_unsupported',
          `Runner "${run.runner}" does not support direct follow_up and this run has no session_url for web handoff.`,
        );
      }

      if (args.action === 'stop') {
        let stopResult = {
          local_wait_stopped: true,
          remote_terminated: false,
          detail: `Runner "${run.runner}" has no remote stop API; local tracking stopped only. Remote execution may still be running.`,
        };

        if (run.runner === 'devin_api') {
          const apiKey = typeof settings.devinApiKey === 'string' ? settings.devinApiKey.trim() : '';
          const orgId = typeof settings.devinOrgId === 'string' ? settings.devinOrgId.trim() : '';
          stopResult = apiKey && orgId
            ? await stopDevinRun({ run, orgId, apiKey, apiBaseUrl: devinApiBaseUrl, fetchImpl, signal })
            : {
                local_wait_stopped: true,
                remote_terminated: false,
                detail: 'Devin credentials are unavailable; local tracking stopped without calling remote DELETE.',
              };
        } else if (run.runner === 'copilot_cloud') {
          const token = await resolveGithubToken({ settings, execFileImpl, signal });
          stopResult = token
            ? await stopCopilotRun({ run, token, apiBaseUrl: githubApiBaseUrl, fetchImpl, signal })
            : {
                local_wait_stopped: true,
                remote_terminated: false,
                detail: 'GitHub token is unavailable; local tracking stopped without unassigning Copilot or closing PR.',
              };
        }

        const updated = ledger.updateRun(run.run_id, {
          status: 'stopped',
          remote_terminated: stopResult.remote_terminated,
          last_checked_at: nowIso,
          updated_at: nowIso,
        });

        return {
          ok: true,
          action: 'stop',
          local_wait_stopped: true,
          remote_terminated: stopResult.remote_terminated,
          detail: stopResult.detail,
          run: updated,
        };
      }

      return err('unknown_action', `Unsupported cloud_task action "${args.action ?? ''}".`);
    } finally {
      ledger.close();
    }
  }

  async function cloudCollect(args = {}, context = {}) {
    const loc = resolveDataDir(context);
    if (!loc.ok) return loc.error;

    const settings = settingsOf(context);
    const ledger = openLedger(loc.dataDir);
    try {
      const run = ledger.getRunById(args.run_id);
      if (!run) return err('run_not_found', `No tracked run found for run_id "${args.run_id ?? ''}".`);
      const spec = getRunnerSpec(run.runner);
      if (!spec) return err('unknown_runner', `Tracked run references unknown runner "${run.runner}".`);

      return await collectRunOutput({
        run,
        spec,
        args,
        dataDir: loc.dataDir,
        settings,
        secrets: secretsOf(settings),
        workspaceRoot: context?.workspaceRoot,
        execFileImpl,
        signal: context?.signal,
      });
    } finally {
      ledger.close();
    }
  }

  return {
    cloudRunners,
    cloudDispatch,
    cloudTask,
    cloudCollect,
  };
}
