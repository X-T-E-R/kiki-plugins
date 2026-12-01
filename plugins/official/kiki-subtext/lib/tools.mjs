/**
 * Core tool and panel handlers for `kiki-subtext`.
 * Connects Kiki agents and the Decision Inbox workspace panel to Subtext (`nb-hub` `/v1` + local `subtext` gate).
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { buildConsoleUrl, createSubtextClient, SubtextHttpError } from './client.mjs';
import {
  publicConnectionInfo,
  readLocalGates,
  redactSecrets,
  resolveConnection,
  resolveContextCwd,
  resolveSubtextHome,
  scrubValue,
} from './config.mjs';

const execFileAsync = promisify(execFile);

const MAX_PLAN_SUMMARY_CHARS = 5000;
const VALID_SCOPES = new Set(['mine', 'all']);
const VALID_INBOX_TYPES = new Set(['all', 'plan_approval', 'pr_review', 'ab_choice', 'alert', 'item_due', 'local_gates']);
const VALID_KINDS = new Set(['todo', 'follow', 'signal']);
const VALID_DECIDE_ACTIONS = new Set([
  'plan_approve',
  'plan_revise',
  'plan_reject',
  'pr_approve',
  'pr_select_variant',
  'pr_merge',
  'item_note',
  'item_close',
  'alert_handle',
]);

function trimStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

export function makeInputError(code, message) {
  return new SubtextHttpError({
    status: 400,
    code: redactSecrets(code),
    message: redactSecrets(message),
  });
}

export function formatErrorResult(err) {
  if (err instanceof SubtextHttpError) {
    return {
      ok: false,
      error: scrubValue(err.toJSON()),
    };
  }
  return {
    ok: false,
    error: {
      status: 0,
      code: 'internal_error',
      message: redactSecrets(err instanceof Error ? err.message : String(err)),
    },
  };
}

export function compilePlanSummary({ problem_summary, options, recommendation }) {
  const sections = [trimStr(problem_summary)];

  if (Array.isArray(options) && options.length > 0) {
    const lines = ['Options:'];
    for (const opt of options) {
      if (!opt || typeof opt !== 'object') continue;
      const label = trimStr(opt.label);
      const summary = trimStr(opt.summary);
      if (!label || !summary) continue;
      const tag = opt.recommended ? '[Recommended] ' : '';
      lines.push(`- ${tag}${label} — ${summary}`);
    }
    if (lines.length > 1) sections.push(lines.join('\n'));
  }

  const rec = trimStr(recommendation);
  if (rec) {
    sections.push(`Recommendation: ${rec}`);
  }

  const joined = sections.filter(Boolean).join('\n\n');
  if (joined.length <= MAX_PLAN_SUMMARY_CHARS) return joined;
  return `${joined.slice(0, MAX_PLAN_SUMMARY_CHARS - 1)}…`;
}

function compileItemBody({ compiledSummary, context }) {
  const provenance = [];
  if (trimStr(context?.sessionId)) provenance.push(`session=${trimStr(context.sessionId)}`);
  if (trimStr(context?.workspaceId)) provenance.push(`workspace=${trimStr(context.workspaceId)}`);
  if (provenance.length === 0) return compiledSummary;
  return `${compiledSummary}\n\n---\nFiled from Kiki (${provenance.join(', ')})`;
}

function buildLocalGateEntry(gate) {
  return {
    type: 'local_gate',
    id: gate.key,
    item_id: null,
    urgency: gate.last_verdict === 'HELD_FOR_LEAD' ? 0 : gate.open_findings.length > 0 ? 1 : 2,
    at: gate.updated_at || '',
    gate,
  };
}

export async function queueDecision(args = {}, context = {}, deps = {}) {
  const title = trimStr(args.title);
  const problemSummary = trimStr(args.problem_summary);
  if (!title) throw makeInputError('invalid_title', 'title is required.');
  if (!problemSummary) throw makeInputError('invalid_problem_summary', 'problem_summary is required.');

  const conn = resolveConnection({
    profile: args.profile,
    baseUrl: args.baseUrl || args.base_url,
    settings: context.settings,
    cwd: resolveContextCwd(context),
    configPath: deps.configPath,
    env: deps.env,
  });
  const client = createSubtextClient(conn, {
    fetchImpl: deps.fetchImpl,
    env: deps.env,
    signal: context.signal,
  });

  const compiledSummary = compilePlanSummary({
    problem_summary: problemSummary,
    options: args.options,
    recommendation: args.recommendation,
  });

  const existingItemId = trimStr(args.item_id);
  let resolvedItemId = existingItemId;
  let resolvedTitle = title;
  let createdNewItem = false;

  if (!existingItemId) {
    const kind = VALID_KINDS.has(args.kind) ? args.kind : 'todo';
    const priority = clampInt(args.priority, 1, 4, 2);
    const hoursRaw = Number(args.next_check_hours);
    const nextCheckHours = Number.isFinite(hoursRaw) && hoursRaw >= 0.25 && hoursRaw <= 8760 ? hoursRaw : 24;
    const nextCheckAt = new Date(Date.now() + nextCheckHours * 3_600_000).toISOString();

    const meta = {
      source: 'kiki-subtext',
      ...(trimStr(context.sessionId) ? { kiki_session_id: trimStr(context.sessionId) } : {}),
      ...(trimStr(context.workspaceId) ? { kiki_workspace_id: trimStr(context.workspaceId) } : {}),
    };

    const itemPayload = {
      kind,
      title,
      priority,
      body: compileItemBody({ compiledSummary, context }),
      next_check_at: nextCheckAt,
      meta,
      ...(trimStr(args.target_repo) ? { target_repo: trimStr(args.target_repo) } : {}),
      ...(trimStr(args.project) ? { project_id: trimStr(args.project) } : {}),
    };

    const itemRes = await client.post('/v1/items', itemPayload);
    const createdItem = itemRes?.item || itemRes;
    resolvedItemId = trimStr(createdItem?.item_id);
    if (!resolvedItemId) {
      throw new SubtextHttpError({
        status: 502,
        code: 'invalid_item_response',
        message: 'Subtext server did not return an item_id after POST /v1/items.',
      });
    }
    resolvedTitle = trimStr(createdItem?.title) || title;
    createdNewItem = true;
  }

  const proposedFiles = Array.isArray(args.proposed_files)
    ? args.proposed_files.map((f) => trimStr(f)).filter(Boolean)
    : undefined;

  const planPayload = {
    problem_summary: compiledSummary,
    ...(proposedFiles && proposedFiles.length > 0 ? { proposed_files: proposedFiles } : {}),
    ...(trimStr(args.interaction_delta) ? { interaction_delta: trimStr(args.interaction_delta) } : {}),
    ...(trimStr(args.verification_plan) ? { verification_plan: trimStr(args.verification_plan) } : {}),
    ...(args.ab_compare !== undefined ? { ab_compare: Boolean(args.ab_compare) } : {}),
    notify_im: args.notify_im === true,
  };

  let planRes;
  try {
    planRes = await client.post(`/v1/items/${encodeURIComponent(resolvedItemId)}/plans`, planPayload);
  } catch (err) {
    if (createdNewItem && err instanceof SubtextHttpError) {
      const existingDetails = err.details && typeof err.details === 'object' && !Array.isArray(err.details)
        ? err.details
        : (err.details !== undefined ? { upstream: err.details } : {});
      throw new SubtextHttpError({
        status: err.status,
        code: err.code,
        message: `${err.message} (Item ${resolvedItemId} was created; retry with item_id="${resolvedItemId}" to avoid duplicates.)`,
        details: {
          ...existingDetails,
          created_item_id: resolvedItemId,
          retry_with_item_id: resolvedItemId,
        },
        method: err.method,
        path: err.path,
      });
    }
    throw err;
  }

  const plan = planRes?.plan || planRes || {};
  const planId = trimStr(plan.plan_id);
  if (!planId) {
    throw new SubtextHttpError({
      status: 502,
      code: 'invalid_plan_response',
      message: `Subtext server did not return a plan_id after POST /v1/items/${resolvedItemId}/plans.`,
      ...(createdNewItem
        ? { details: { created_item_id: resolvedItemId, retry_with_item_id: resolvedItemId } }
        : {}),
    });
  }

  const secrets = conn.key ? [conn.key] : [];
  return scrubValue({
    ok: true,
    profile: conn.profileName,
    base_url: conn.url,
    console_url: buildConsoleUrl(conn.url, resolvedItemId),
    item_id: resolvedItemId,
    plan_id: planId,
    version: Number(plan.version ?? 1),
    status: trimStr(plan.status) || 'awaiting_approval',
    title: resolvedTitle,
    created_new_item: createdNewItem,
  }, secrets);
}

export async function fetchInbox(args = {}, context = {}, deps = {}) {
  const defaultScope = VALID_SCOPES.has(context.settings?.defaultScope) ? context.settings.defaultScope : 'mine';
  const scope = VALID_SCOPES.has(args.scope) ? args.scope : defaultScope;
  const type = VALID_INBOX_TYPES.has(args.type) ? args.type : 'all';
  const limit = clampInt(args.limit, 1, 100, 30);
  const includeLocalGates = args.include_local_gates !== false;

  const conn = resolveConnection({
    profile: args.profile,
    baseUrl: args.baseUrl || args.base_url,
    settings: context.settings,
    cwd: resolveContextCwd(context),
    configPath: deps.configPath,
    env: deps.env,
  });

  const local = (includeLocalGates || type === 'local_gates')
    ? readLocalGates({
        subtextHome: deps.subtextHome,
        settings: context.settings,
        env: deps.env,
      })
    : { subtext_home: resolveSubtextHome({ settings: context.settings, env: deps.env }), branches: [] };

  const secrets = conn.key ? [conn.key] : [];
  const localGateEntries = local.branches.map(buildLocalGateEntry);

  if (type === 'local_gates') {
    return scrubValue({
      ok: true,
      ...publicConnectionInfo(conn),
      console_url: buildConsoleUrl(conn.url),
      profiles: conn.profiles,
      scope,
      type,
      counts: {
        total: localGateEntries.length,
        plan_approval: 0,
        pr_review: 0,
        ab_choice: 0,
        alert: 0,
        item_due: 0,
        local_gates: localGateEntries.length,
        triage_queue: 0,
      },
      entries: localGateEntries.slice(0, limit),
      local_gates: local.branches,
      truncated: localGateEntries.length > limit,
    }, secrets);
  }

  if (!conn.configured) {
    return scrubValue({
      ok: true,
      ...publicConnectionInfo(conn),
      console_url: buildConsoleUrl(conn.url),
      profiles: conn.profiles,
      scope,
      type,
      counts: {
        total: localGateEntries.length,
        plan_approval: 0,
        pr_review: 0,
        ab_choice: 0,
        alert: 0,
        item_due: 0,
        local_gates: localGateEntries.length,
        triage_queue: 0,
      },
      entries: localGateEntries.slice(0, limit),
      local_gates: local.branches,
      truncated: localGateEntries.length > limit,
    }, secrets);
  }

  const client = createSubtextClient(conn, {
    fetchImpl: deps.fetchImpl,
    env: deps.env,
    signal: context.signal,
  });
  const remoteLimit = type === 'all' ? limit : Math.min(Math.max(limit * 3, 50), 100);
  const remote = await client.get('/v1/decision-inbox', {
    query: { scope, limit: remoteLimit },
  });

  const remoteEntries = Array.isArray(remote?.entries) ? remote.entries : [];
  const remoteCounts = remote?.counts && typeof remote.counts === 'object' ? remote.counts : {};

  let entriesOut;
  let remoteTruncated = Boolean(remote?.truncated);
  if (type === 'all') {
    const combined = includeLocalGates ? [...remoteEntries, ...localGateEntries] : remoteEntries;
    remoteTruncated = remoteTruncated || combined.length > limit;
    entriesOut = combined.slice(0, limit);
  } else if (type === 'ab_choice') {
    const matched = remoteEntries.filter((e) => e?.type === 'pr_review' && Boolean(e.has_ab_choice));
    remoteTruncated = remoteTruncated || matched.length > limit;
    entriesOut = matched.slice(0, limit);
  } else {
    const matched = remoteEntries.filter((e) => e?.type === type);
    remoteTruncated = remoteTruncated || matched.length > limit;
    entriesOut = matched.slice(0, limit);
  }

  const counts = {
    total: Number(remoteCounts.total ?? remoteEntries.length) + (includeLocalGates ? localGateEntries.length : 0),
    plan_approval: Number(remoteCounts.plan_approval ?? 0),
    pr_review: Number(remoteCounts.pr_review ?? 0),
    ab_choice: Number(remoteCounts.ab_choice ?? 0),
    alert: Number(remoteCounts.alert ?? 0),
    item_due: Number(remoteCounts.item_due ?? 0),
    local_gates: localGateEntries.length,
    triage_queue: Number(remoteCounts.triage_queue ?? 0),
  };

  return scrubValue({
    ok: true,
    ...publicConnectionInfo(conn),
    console_url: buildConsoleUrl(conn.url),
    profiles: conn.profiles,
    scope: remote?.scope || scope,
    type,
    counts,
    entries: entriesOut,
    local_gates: local.branches,
    truncated: remoteTruncated,
  }, secrets);
}

export async function executeDecisionWithClient(args = {}, conn, client) {
  const action = trimStr(args.action);
  if (!VALID_DECIDE_ACTIONS.has(action)) {
    throw makeInputError('invalid_action', `Unsupported decision action "${action}".`);
  }

  const note = trimStr(args.note);
  let result;
  let targetItemId = trimStr(args.item_id) || null;

  if (action === 'plan_approve' || action === 'plan_revise' || action === 'plan_reject') {
    const planId = trimStr(args.plan_id);
    if (!planId) throw makeInputError('missing_plan_id', `plan_id is required for ${action}.`);
    const decision = action === 'plan_approve' ? 'approved' : action === 'plan_revise' ? 'revised' : 'rejected';
    const body = {
      decision,
      ...(note ? { note } : {}),
      ...(action === 'plan_approve' && args.queue_run !== undefined ? { queue_run: Boolean(args.queue_run) } : {}),
      ...(action === 'plan_reject' && args.cancel_item !== undefined ? { cancel_item: Boolean(args.cancel_item) } : {}),
    };
    result = await client.post(`/v1/plans/${encodeURIComponent(planId)}/decide`, body);
    targetItemId = trimStr(result?.item?.item_id || result?.plan?.item_id) || targetItemId;
  } else if (action === 'pr_approve') {
    const prId = trimStr(args.pr_id);
    if (!prId) throw makeInputError('missing_pr_id', 'pr_id is required for pr_approve.');
    const body = {
      ...(trimStr(args.head_sha) ? { head_sha: trimStr(args.head_sha) } : {}),
      ...(note ? { note } : {}),
    };
    result = await client.post(`/v1/pull-requests/${encodeURIComponent(prId)}/approve`, body);
    targetItemId = trimStr(result?.pull_request?.item_id) || targetItemId;
  } else if (action === 'pr_select_variant') {
    const prId = trimStr(args.pr_id);
    const variant = trimStr(args.variant).toUpperCase();
    if (!prId) throw makeInputError('missing_pr_id', 'pr_id is required for pr_select_variant.');
    if (variant !== 'A' && variant !== 'B') {
      throw makeInputError('invalid_variant', 'variant must be "A" or "B" for pr_select_variant.');
    }
    const body = { variant, ...(note ? { note } : {}) };
    result = await client.post(`/v1/pull-requests/${encodeURIComponent(prId)}/select-variant`, body);
    targetItemId = trimStr(result?.pull_request?.item_id) || targetItemId;
  } else if (action === 'pr_merge') {
    const prId = trimStr(args.pr_id);
    if (!prId) throw makeInputError('missing_pr_id', 'pr_id is required for pr_merge.');
    const body = {
      ...(trimStr(args.head_sha) ? { expected_head_sha: trimStr(args.head_sha) } : {}),
      ...(trimStr(args.merge_method) ? { merge_method: trimStr(args.merge_method) } : {}),
      ...(args.delete_branch !== undefined ? { delete_branch: Boolean(args.delete_branch) } : {}),
    };
    result = await client.post(`/v1/pull-requests/${encodeURIComponent(prId)}/merge`, body);
    targetItemId = trimStr(result?.pull_request?.item_id || result?.item?.item_id) || targetItemId;
  } else if (action === 'item_note') {
    const itemId = trimStr(args.item_id);
    if (!itemId) throw makeInputError('missing_item_id', 'item_id is required for item_note.');
    if (!note) throw makeInputError('missing_note', 'note is required for item_note.');
    result = await client.post('/v1/notes', { subject_id: itemId, body: note, kind: 'comment' });
    targetItemId = itemId;
  } else if (action === 'item_close') {
    const itemId = trimStr(args.item_id);
    if (!itemId) throw makeInputError('missing_item_id', 'item_id is required for item_close.');
    const state = args.state === 'dropped' ? 'dropped' : 'done';
    const resolution = trimStr(args.resolution) || note;
    result = await client.post(`/v1/items/${encodeURIComponent(itemId)}/close`, {
      state,
      ...(resolution ? { resolution } : {}),
    });
    targetItemId = itemId;
  } else if (action === 'alert_handle') {
    const alertId = trimStr(args.alert_id);
    if (!alertId) throw makeInputError('missing_alert_id', 'alert_id is required for alert_handle.');
    result = await client.post(`/v1/alerts/${encodeURIComponent(alertId)}/handle`, {});
    targetItemId = trimStr(result?.alert?.item_id) || targetItemId;
  }

  const secrets = conn?.key ? [conn.key] : [];
  return scrubValue({
    ok: true,
    action,
    profile: conn.profileName,
    base_url: conn.url,
    console_url: buildConsoleUrl(conn.url, targetItemId),
    result,
  }, secrets);
}

export async function executeDecision(args = {}, context = {}, deps = {}) {
  const action = trimStr(args.action);
  if (!VALID_DECIDE_ACTIONS.has(action)) {
    throw makeInputError('invalid_action', `Unsupported decision action "${action}".`);
  }

  // Agent tool boundary: strictly uses API key credentials from ~/.config/nb-hub/credentials.json
  // and NEVER reads or sends any panel human session cookie.
  const conn = resolveConnection({
    profile: args.profile,
    baseUrl: args.baseUrl || args.base_url,
    settings: context.settings,
    cwd: resolveContextCwd(context),
    configPath: deps.configPath,
    env: deps.env,
  });
  const client = createSubtextClient(conn, {
    fetchImpl: deps.fetchImpl,
    env: deps.env,
    signal: context.signal,
  });
  return executeDecisionWithClient(args, conn, client);
}

export function buildSubtextLaunch(
  subtextScript,
  cliArgs,
  {
    execPath = process.execPath,
    versions = process.versions,
    env = process.env,
    scriptExists = existsSync(subtextScript),
  } = {},
) {
  const baseEnv = { ...(env || {}) };
  if (!scriptExists) {
    return { bin: 'subtext', args: [...cliArgs], env: baseEnv, mode: 'path_subtext' };
  }

  const execName = basename(String(execPath || '').replaceAll('\\', '/')).toLowerCase();
  const isNode = /^node(?:[0-9._-]|$)/u.test(execName);
  const isElectron = versions?.electron !== undefined;

  if (isNode) {
    return { bin: execPath, args: [subtextScript, ...cliArgs], env: baseEnv, mode: 'node' };
  }

  if (isElectron) {
    return {
      bin: execPath,
      args: [subtextScript, ...cliArgs],
      env: { ...baseEnv, ELECTRON_RUN_AS_NODE: '1' },
      mode: 'electron',
    };
  }

  const isKikiSea =
    execName.startsWith('kiki')
    || execName.startsWith('kimi')
    || Boolean(trimStr(baseEnv.KIKI_PLUGIN_HOST_RUNNER))
    || Boolean(trimStr(baseEnv.KIKI_PLUGIN_ROOT));
  if (isKikiSea) {
    delete baseEnv.KIKI_PLUGIN_ROOT;
    baseEnv.KIKI_NODE_SHIM = '1';
    return {
      bin: execPath,
      args: ['__plugin_run_node', subtextScript, ...cliArgs],
      env: baseEnv,
      mode: 'kiki_sea',
    };
  }

  return { bin: 'node', args: [subtextScript, ...cliArgs], env: baseEnv, mode: 'node_fallback' };
}

export async function runGate(args = {}, context = {}, deps = {}) {
  const action = trimStr(args.action) || 'status';
  if (action !== 'status' && action !== 'approve') {
    throw makeInputError('invalid_gate_action', `Unsupported gate action "${action}". Expected "status" or "approve".`);
  }

  const subtextHome = deps.subtextHome || resolveSubtextHome({ settings: context.settings, env: deps.env });

  if (action === 'status') {
    const state = readLocalGates({
      subtextHome,
      settings: context.settings,
      env: deps.env,
      repo: trimStr(args.repo) || undefined,
      branch: trimStr(args.branch) || undefined,
      includeClosed: args.include_closed === true,
    });
    const heldCount = state.branches.filter(
      (b) => !b.closed && (b.last_verdict === 'HELD_FOR_LEAD' || b.last_verdict === 'CHANGES_REQUESTED' || b.open_findings.length > 0),
    ).length;
    return scrubValue({
      ok: true,
      action: 'status',
      subtext_home: state.subtext_home,
      state_path: state.state_path,
      exists: state.exists,
      count: state.branches.length,
      held_count: heldCount,
      branches: state.branches,
    });
  }

  const branch = trimStr(args.branch);
  if (!branch) throw makeInputError('missing_branch', 'branch is required for subtext_gate approve.');
  if (branch.startsWith('-')) throw makeInputError('invalid_branch', 'branch name must not start with "-".');

  const headSha = trimStr(args.head_sha);
  if (headSha && !/^[0-9a-f]{4,64}$/iu.test(headSha)) {
    throw makeInputError('invalid_head_sha', 'head_sha must be a hexadecimal git commit SHA.');
  }

  const repo = trimStr(args.repo);
  const reason = trimStr(args.reason);
  const cliArgs = ['approve', branch];
  if (repo) cliArgs.push('--repo', repo);
  if (headSha) cliArgs.push('--sha', headSha);
  if (reason) cliArgs.push('--reason', reason);
  if (args.land === true) cliArgs.push('--land');
  cliArgs.push('--json');

  const execFn = deps.execFileImpl || execFileAsync;
  const subtextScript = join(subtextHome, 'bin', 'subtext.mjs');
  const launch = buildSubtextLaunch(subtextScript, cliArgs, {
    execPath: deps.execPath ?? process.execPath,
    versions: deps.versions ?? process.versions,
    env: {
      ...(deps.env || process.env),
      ...(subtextHome ? { SUBTEXT_HOME: subtextHome } : {}),
    },
    scriptExists: deps.scriptExists ?? existsSync(subtextScript),
  });

  try {
    const { stdout } = await execFn(launch.bin, launch.args, {
      shell: false,
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: launch.env,
      signal: context.signal,
    });
    const text = trimStr(stdout);
    let parsed = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    }
    return scrubValue({
      ok: true,
      action: 'approve',
      branch,
      ...(repo ? { repo } : {}),
      ...(headSha ? { head_sha: headSha } : {}),
      entry: parsed,
    });
  } catch (err) {
    const detail = redactSecrets(
      trimStr(err?.stderr) || trimStr(err?.stdout) || (err instanceof Error ? err.message : String(err)),
    );
    throw new SubtextHttpError({
      status: 0,
      code: err?.code === 'ENOENT' ? 'subtext_cli_not_found' : 'subtext_gate_failed',
      message: `subtext approve failed: ${detail}`,
    });
  }
}

export async function bootstrapPanel(args = {}, context = {}, deps = {}) {
  const defaultScope = VALID_SCOPES.has(context.settings?.defaultScope) ? context.settings.defaultScope : 'mine';
  const scope = VALID_SCOPES.has(args.scope) ? args.scope : defaultScope;
  const inbox = await fetchInbox(
    {
      profile: args.profile,
      baseUrl: args.baseUrl || args.base_url,
      scope,
      type: 'all',
      limit: clampInt(args.limit, 1, 100, 50),
      include_local_gates: true,
    },
    context,
    deps,
  );
  return {
    ...inbox,
    subtext_home: deps.subtextHome || resolveSubtextHome({ settings: context.settings, env: deps.env }),
  };
}
