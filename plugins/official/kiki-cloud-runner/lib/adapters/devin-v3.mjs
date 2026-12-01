import { redactSecrets } from '../policy.mjs';

const DEFAULT_DEVIN_API_BASE = 'https://api.devin.ai/v3';

export class DevinAdapterError extends Error {
  constructor(code, message, { outcomeUnknown = false, status = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'DevinAdapterError';
    this.code = code;
    this.outcomeUnknown = outcomeUnknown;
    this.status = status;
  }
}

export function mapDevinSessionStatus(session) {
  const detail = String(session?.status_detail ?? '').trim().toLowerCase();
  const status = String(session?.status ?? '').trim().toLowerCase();

  // status_detail takes precedence: status="running" with status_detail="finished" or "waiting_for_user" is already done/waiting!
  if (detail === 'finished') return { status: 'completed', quotaExhausted: false };
  if (detail === 'waiting_for_user' || detail === 'waiting_for_approval' || detail === 'inactivity') {
    return { status: 'waiting_input', quotaExhausted: false };
  }
  if (detail === 'out_of_quota' || detail === 'out_of_credits' || detail === 'usage_limit_exceeded') {
    return { status: 'failed', quotaExhausted: true, reason: detail };
  }
  if (detail === 'error') return { status: 'failed', quotaExhausted: false };
  if (detail === 'working') return { status: 'running', quotaExhausted: false };

  if (status === 'exit') return { status: 'completed', quotaExhausted: false };
  if (status === 'error') return { status: 'failed', quotaExhausted: false };
  if (status === 'suspended') return { status: 'waiting_input', quotaExhausted: false };
  return { status: 'running', quotaExhausted: false };
}

async function devinFetch({
  apiBaseUrl = DEFAULT_DEVIN_API_BASE,
  apiKey,
  method = 'GET',
  endpoint,
  body,
  fetchImpl = fetch,
  signal,
  timeoutMs = 30_000,
}) {
  const url = `${apiBaseUrl.replace(/\/+$/, '')}${endpoint}`;
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const isMutating = method !== 'GET' && method !== 'HEAD';

  let response;
  try {
    response = await fetchImpl(url, {
      method,
      signal: combined,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'error',
    });
  } catch (cause) {
    throw new DevinAdapterError(
      isMutating ? 'outcome_unknown' : 'network_error',
      isMutating
        ? 'Devin API mutating request timed out or lost connection; remote session state is unknown. Do not auto-retry.'
        : `Devin API request failed: ${redactSecrets(cause?.message ?? String(cause), [apiKey])}`,
      { outcomeUnknown: isMutating, cause },
    );
  }

  let data = null;
  const text = await response.text().catch(() => '');
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (isMutating && response.ok) {
        throw new DevinAdapterError(
          'outcome_unknown',
          'Devin API returned unreadable JSON after mutating request; remote state is unknown.',
          { outcomeUnknown: true, status: response.status },
        );
      }
      data = { raw: redactSecrets(text.slice(0, 400), [apiKey]) };
    }
  }

  if (!response.ok) {
    const msg = redactSecrets(data?.detail ?? data?.message ?? `HTTP ${response.status}`, [apiKey]);
    const ambiguous = isMutating && response.status >= 500;
    throw new DevinAdapterError(
      ambiguous ? 'outcome_unknown' : response.status === 401 || response.status === 403 ? 'auth_failed' : 'devin_api_error',
      `Devin API ${method} ${endpoint} failed (${response.status}): ${msg}`,
      { outcomeUnknown: ambiguous, status: response.status },
    );
  }

  return data;
}

export async function dispatchDevinRun({
  orgId,
  apiKey,
  workKey,
  brief,
  repo,
  maxAcuLimit,
  apiBaseUrl = DEFAULT_DEVIN_API_BASE,
  fetchImpl = fetch,
  signal,
}) {
  const payload = {
    prompt: brief,
    title: `kiki:${workKey}`,
    resumable: true,
    tags: ['kiki-cloud-runner', `wk:${workKey}`],
    ...(repo ? { repos: [repo] } : {}),
    ...(Number.isFinite(maxAcuLimit) ? { max_acu_limit: maxAcuLimit } : {}),
  };

  const session = await devinFetch({
    apiBaseUrl,
    apiKey,
    method: 'POST',
    endpoint: `/organizations/${encodeURIComponent(orgId)}/sessions`,
    body: payload,
    fetchImpl,
    signal,
  });

  if (!session?.session_id) {
    throw new DevinAdapterError(
      'outcome_unknown',
      'Devin API did not return a session_id; remote session state is unknown.',
      { outcomeUnknown: true },
    );
  }

  return {
    external_id: session.session_id,
    session_url: session.url ?? `https://app.devin.ai/sessions/${session.session_id}`,
    status: mapDevinSessionStatus(session).status,
    output_kind: 'none',
  };
}

export async function reconcileDevinRun({
  run,
  orgId,
  apiKey,
  apiBaseUrl = DEFAULT_DEVIN_API_BASE,
  fetchImpl = fetch,
  signal,
}) {
  if (!run.external_id) return null;

  const session = await devinFetch({
    apiBaseUrl,
    apiKey,
    method: 'GET',
    endpoint: `/organizations/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(run.external_id)}`,
    fetchImpl,
    signal,
  });

  const mapped = mapDevinSessionStatus(session);
  const firstPr = Array.isArray(session?.pull_requests) ? session.pull_requests.find((pr) => pr?.pr_url) : null;
  const structuredSummary = session?.structured_output
    ? (typeof session.structured_output === 'string'
      ? session.structured_output
      : JSON.stringify(session.structured_output))
    : null;

  return {
    status: mapped.status,
    quota_exhausted: mapped.quotaExhausted,
    quota_reason: mapped.reason ?? null,
    session_url: session?.url ?? run.session_url,
    pr_url: firstPr?.pr_url ?? run.pr_url,
    output_kind: firstPr?.pr_url ? 'pr' : (structuredSummary ? 'artifact' : run.output_kind),
    summary: structuredSummary ?? run.summary,
    status_detail: session?.status_detail ?? null,
  };
}

export async function followUpDevinRun({
  run,
  orgId,
  apiKey,
  message,
  apiBaseUrl = DEFAULT_DEVIN_API_BASE,
  fetchImpl = fetch,
  signal,
}) {
  if (!run.external_id) {
    throw new DevinAdapterError('missing_external_id', 'Devin run has no external_id for follow-up.');
  }

  await devinFetch({
    apiBaseUrl,
    apiKey,
    method: 'POST',
    endpoint: `/organizations/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(run.external_id)}/messages`,
    body: { message },
    fetchImpl,
    signal,
  });

  return { delivered: true };
}

export async function stopDevinRun({
  run,
  orgId,
  apiKey,
  apiBaseUrl = DEFAULT_DEVIN_API_BASE,
  fetchImpl = fetch,
  signal,
}) {
  if (!run.external_id) {
    return {
      local_wait_stopped: true,
      remote_terminated: false,
      detail: 'Devin run has no external_id; local tracking stopped only.',
    };
  }

  try {
    await devinFetch({
      apiBaseUrl,
      apiKey,
      method: 'DELETE',
      endpoint: `/organizations/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(run.external_id)}?archive=true`,
      fetchImpl,
      signal,
    });
    return {
      local_wait_stopped: true,
      remote_terminated: true,
      detail: `Devin session ${run.external_id} terminated and archived remotely.`,
    };
  } catch (error) {
    return {
      local_wait_stopped: true,
      remote_terminated: false,
      detail: `Local tracking stopped, but remote Devin termination failed: ${redactSecrets(error?.message ?? String(error), [apiKey])}`,
    };
  }
}
