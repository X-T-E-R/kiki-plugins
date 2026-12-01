const SUBMIT_EXPECT_BY_MODE = Object.freeze({
  code: 'Open url in ego_profile, paste brief_file, submit, and report back the redirected session URL (or quota_exhausted / login_required) within max_wait_seconds without waiting for completion.',
  audit: 'Open url in ego_profile, paste brief_file for read-only audit, submit, and report back the redirected session URL (or quota_exhausted / login_required) immediately.',
  prototype: 'Open url in ego_profile, paste brief_file, submit, and report back the redirected session URL (or quota_exhausted / login_required) immediately.',
});

const COLLECT_EXPECT_BY_MODE = Object.freeze({
  code: 'Open session_url in ego_profile, verify final PR/branch or status, and report back outcome="completed" with summary (or failed/waiting).',
  audit: 'Open session_url in ego_profile, capture the completed audit report summary and any exported artifact_paths, then report back outcome="completed".',
  prototype: 'Open session_url in ego_profile, capture summary, preview_url, and any downloaded artifact_paths, then report back outcome="completed".',
});

// Strictly <= 8 fields: action, url, ego_profile, account_id, brief_file, session_url?, max_wait_seconds, expect
export function buildSubmitHandoff({ runnerSpec, seat, briefFile, mode, maxWaitSeconds = 30 }) {
  return {
    action: 'submit',
    url: runnerSpec.submit_url,
    ego_profile: seat?.ego_profile ?? null,
    account_id: seat?.account_id ?? null,
    brief_file: briefFile,
    max_wait_seconds: maxWaitSeconds,
    expect: SUBMIT_EXPECT_BY_MODE[mode] ?? SUBMIT_EXPECT_BY_MODE.prototype,
  };
}

export function buildCollectHandoff({ runnerSpec, run, maxWaitSeconds = 30 }) {
  const handoff = {
    action: 'collect',
    url: run.session_url || runnerSpec.submit_url,
    ego_profile: run.ego_profile ?? null,
    account_id: run.account_id ?? null,
    brief_file: run.brief_file ?? null,
    max_wait_seconds: maxWaitSeconds,
    expect: COLLECT_EXPECT_BY_MODE[run.mode] ?? COLLECT_EXPECT_BY_MODE.prototype,
  };
  if (run.session_url) {
    handoff.session_url = run.session_url;
  }
  return handoff;
}

export function buildFollowUpHandoff({ runnerSpec, run, briefFile, maxWaitSeconds = 30 }) {
  const handoff = {
    action: 'submit',
    url: run.session_url || runnerSpec.submit_url,
    ego_profile: run.ego_profile ?? null,
    account_id: run.account_id ?? null,
    brief_file: briefFile,
    max_wait_seconds: maxWaitSeconds,
    expect: 'Open session_url in ego_profile, send the follow-up message from brief_file, and exit immediately after confirming submission.',
  };
  if (run.session_url) {
    handoff.session_url = run.session_url;
  }
  return handoff;
}
