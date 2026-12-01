import { defaultExecFile } from '../git-bus.mjs';
import { redactSecrets } from '../policy.mjs';

const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
const COPILOT_ASSIGNEE = 'copilot-swe-agent[bot]';

export class CopilotAdapterError extends Error {
  constructor(code, message, { outcomeUnknown = false, status = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CopilotAdapterError';
    this.code = code;
    this.outcomeUnknown = outcomeUnknown;
    this.status = status;
  }
}

export function parseOwnerRepo(repo) {
  if (typeof repo !== 'string') return null;
  const cleaned = repo.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const parts = cleaned.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { owner: parts[0], repo: parts[1], full: `${parts[0]}/${parts[1]}` };
}

export async function resolveGithubToken({ settings = {}, execFileImpl = defaultExecFile, signal } = {}) {
  const configured = typeof settings.githubToken === 'string' ? settings.githubToken.trim() : '';
  if (configured) return configured;
  try {
    const { stdout } = await execFileImpl('gh', ['auth', 'token'], { signal, timeout: 10_000 });
    const token = stdout.trim();
    return token || null;
  } catch {
    return null;
  }
}

async function githubFetch({
  apiBaseUrl = DEFAULT_GITHUB_API_BASE,
  token,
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
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'error',
    });
  } catch (cause) {
    throw new CopilotAdapterError(
      isMutating ? 'outcome_unknown' : 'network_error',
      isMutating
        ? 'GitHub API mutation timed out or lost connection; remote issue/comment state is unknown. Do not auto-retry.'
        : `GitHub API request failed: ${redactSecrets(cause?.message ?? String(cause), [token])}`,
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
        throw new CopilotAdapterError(
          'outcome_unknown',
          'GitHub API returned unreadable JSON after mutating request; remote state is unknown.',
          { outcomeUnknown: true, status: response.status },
        );
      }
      data = { raw: redactSecrets(text.slice(0, 400), [token]) };
    }
  }

  if (!response.ok) {
    const msg = redactSecrets(data?.message ?? `HTTP ${response.status}`, [token]);
    const ambiguous = isMutating && response.status >= 500;
    throw new CopilotAdapterError(
      ambiguous ? 'outcome_unknown' : response.status === 401 || response.status === 403 ? 'auth_failed' : 'github_api_error',
      `GitHub API ${method} ${endpoint} failed (${response.status}): ${msg}`,
      { outcomeUnknown: ambiguous, status: response.status },
    );
  }

  return data;
}

export async function dispatchCopilotRun({
  repo,
  workKey,
  title,
  brief,
  assignmentBaseBranch,
  workingBranch,
  mode,
  token,
  apiBaseUrl = DEFAULT_GITHUB_API_BASE,
  fetchImpl = fetch,
  signal,
}) {
  const parsed = parseOwnerRepo(repo);
  if (!parsed) {
    throw new CopilotAdapterError('invalid_repo', `GitHub Copilot Cloud requires repo in "owner/repo" format (got "${repo ?? ''}").`);
  }

  const issueTitle = `[kiki:${workKey}] ${title}`.slice(0, 180);
  const payload = {
    title: issueTitle,
    body: brief,
    assignees: [COPILOT_ASSIGNEE],
    agent_assignment: {
      target_repo: parsed.full,
      ...(assignmentBaseBranch ? { base_branch: assignmentBaseBranch } : {}),
      custom_instructions: mode === 'audit'
        ? 'Read-only audit mode: summarize findings in the issue without opening code-modifying pull requests.'
        : `Target base branch is ${assignmentBaseBranch ?? 'the repository default branch'}. Follow the work order constraints${workingBranch ? ` (reserved working branch: ${workingBranch})` : ''}.`,
    },
  };

  const issue = await githubFetch({
    apiBaseUrl,
    token,
    method: 'POST',
    endpoint: `/repos/${parsed.owner}/${parsed.repo}/issues`,
    body: payload,
    fetchImpl,
    signal,
  });

  if (!issue || !issue.number) {
    throw new CopilotAdapterError(
      'outcome_unknown',
      'GitHub API did not return an issue number; remote state is unknown.',
      { outcomeUnknown: true },
    );
  }

  return {
    external_id: String(issue.number),
    session_url: issue.html_url ?? `https://github.com/${parsed.full}/issues/${issue.number}`,
    status: 'running',
    output_kind: 'none',
  };
}

function extractPrNumberFromUrl(prUrl) {
  if (typeof prUrl !== 'string') return null;
  const match = prUrl.match(/\/pull\/(\d+)(?:$|[/?#])/);
  return match ? Number.parseInt(match[1], 10) : null;
}

async function findLinkedPr({ parsed, issueNumber, targetBranch, token, apiBaseUrl, fetchImpl, signal }) {
  try {
    const timeline = await githubFetch({
      apiBaseUrl,
      token,
      method: 'GET',
      endpoint: `/repos/${parsed.owner}/${parsed.repo}/issues/${issueNumber}/timeline?per_page=50`,
      fetchImpl,
      signal,
    });
    if (Array.isArray(timeline)) {
      for (const event of timeline) {
        const pr = event?.source?.issue?.pull_request ? event.source.issue : null;
        if (pr?.number) {
          const fullPr = await githubFetch({
            apiBaseUrl,
            token,
            method: 'GET',
            endpoint: `/repos/${parsed.owner}/${parsed.repo}/pulls/${pr.number}`,
            fetchImpl,
            signal,
          });
          if (fullPr?.number) return fullPr;
        }
      }
    }
  } catch {
    // Timeline endpoint may be unavailable or empty; fall back to pulls listing.
  }

  const pulls = await githubFetch({
    apiBaseUrl,
    token,
    method: 'GET',
    endpoint: `/repos/${parsed.owner}/${parsed.repo}/pulls?state=all&per_page=30`,
    fetchImpl,
    signal,
  });
  if (!Array.isArray(pulls)) return null;

  const issueMarker = `#${issueNumber}`;
  return pulls.find((pr) => (
    (targetBranch && (pr.base?.ref === targetBranch || pr.head?.ref === targetBranch))
    || String(pr.body ?? '').includes(issueMarker)
    || String(pr.title ?? '').includes(issueMarker)
  )) ?? null;
}

export async function reconcileCopilotRun({
  run,
  token,
  apiBaseUrl = DEFAULT_GITHUB_API_BASE,
  fetchImpl = fetch,
  signal,
}) {
  const parsed = parseOwnerRepo(run.repo);
  if (!parsed || !run.external_id) return null;

  const issueNumber = Number.parseInt(run.external_id, 10);
  if (!Number.isFinite(issueNumber)) return null;

  const issue = await githubFetch({
    apiBaseUrl,
    token,
    method: 'GET',
    endpoint: `/repos/${parsed.owner}/${parsed.repo}/issues/${issueNumber}`,
    fetchImpl,
    signal,
  });

  const pr = await findLinkedPr({
    parsed,
    issueNumber,
    targetBranch: run.target_branch,
    token,
    apiBaseUrl,
    fetchImpl,
    signal,
  });

  let status = 'running';
  let outputKind = run.output_kind || 'none';
  let prUrl = run.pr_url || null;
  let targetBranch = run.target_branch;

  if (pr) {
    prUrl = pr.html_url ?? prUrl;
    outputKind = 'pr';
    if (pr.head?.ref) {
      targetBranch = pr.head.ref;
    }
    if (pr.merged_at) {
      status = 'completed';
    } else if (pr.state === 'open' && !pr.draft) {
      status = 'completed';
    } else if (pr.state === 'open' && pr.draft) {
      status = 'running';
    } else if (pr.state === 'closed') {
      status = issue?.state === 'closed' ? 'stopped' : 'failed';
    }
  } else if (issue?.state === 'closed') {
    status = run.mode === 'audit' ? 'completed' : 'stopped';
  }

  return {
    status,
    output_kind: outputKind,
    pr_url: prUrl,
    target_branch: targetBranch,
  };
}

export async function followUpCopilotRun({
  run,
  message,
  token,
  apiBaseUrl = DEFAULT_GITHUB_API_BASE,
  fetchImpl = fetch,
  signal,
}) {
  const parsed = parseOwnerRepo(run.repo);
  if (!parsed || !run.external_id) {
    throw new CopilotAdapterError('missing_external_id', 'Run is missing repository or GitHub issue number for follow-up.');
  }

  const targetNumber = extractPrNumberFromUrl(run.pr_url) ?? Number.parseInt(run.external_id, 10);
  const bodyText = /^\s*@copilot\b/i.test(message) ? message.trim() : `@copilot ${message.trim()}`;

  const comment = await githubFetch({
    apiBaseUrl,
    token,
    method: 'POST',
    endpoint: `/repos/${parsed.owner}/${parsed.repo}/issues/${targetNumber}/comments`,
    body: { body: bodyText },
    fetchImpl,
    signal,
  });

  return {
    delivered: true,
    comment_url: comment?.html_url ?? null,
    target_number: targetNumber,
  };
}

export async function stopCopilotRun({
  run,
  token,
  apiBaseUrl = DEFAULT_GITHUB_API_BASE,
  fetchImpl = fetch,
  signal,
}) {
  const parsed = parseOwnerRepo(run.repo);
  if (!parsed || !run.external_id) {
    return {
      local_wait_stopped: true,
      remote_terminated: false,
      detail: 'Run had no remote GitHub issue reference; local tracking stopped only.',
    };
  }

  const issueNumber = Number.parseInt(run.external_id, 10);
  const actions = [];

  try {
    await githubFetch({
      apiBaseUrl,
      token,
      method: 'DELETE',
      endpoint: `/repos/${parsed.owner}/${parsed.repo}/issues/${issueNumber}/assignees`,
      body: { assignees: [COPILOT_ASSIGNEE] },
      fetchImpl,
      signal,
    });
    actions.push(`unassigned ${COPILOT_ASSIGNEE} from issue #${issueNumber}`);

    const prNumber = extractPrNumberFromUrl(run.pr_url);
    if (prNumber) {
      await githubFetch({
        apiBaseUrl,
        token,
        method: 'PATCH',
        endpoint: `/repos/${parsed.owner}/${parsed.repo}/pulls/${prNumber}`,
        body: { state: 'closed' },
        fetchImpl,
        signal,
      });
      actions.push(`closed PR #${prNumber}`);
    }

    return {
      local_wait_stopped: true,
      remote_terminated: true,
      detail: `Copilot run stopped remotely (${actions.join('; ')}).`,
    };
  } catch (error) {
    return {
      local_wait_stopped: true,
      remote_terminated: false,
      detail: `Local tracking stopped, but remote Copilot stop failed: ${redactSecrets(error?.message ?? String(error), [token])}`,
    };
  }
}
