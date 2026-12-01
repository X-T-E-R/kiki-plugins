import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const RUNNER_SPECS = Object.freeze({
  devin_api: Object.freeze({
    id: 'devin_api',
    label: 'Devin API v3',
    transport: 'api',
    modes: ['code', 'audit'],
    supports_attempts: false,
    supports_follow_up: true,
    supports_remote_stop: true,
    artifact_channel: 'github_pr',
    domain: 'api.devin.ai',
  }),
  copilot_cloud: Object.freeze({
    id: 'copilot_cloud',
    label: 'GitHub Copilot Cloud',
    transport: 'github',
    modes: ['code', 'audit'],
    supports_attempts: false,
    supports_follow_up: true,
    supports_remote_stop: true,
    artifact_channel: 'github_pr',
    domain: 'github.com',
  }),
  codex_cloud: Object.freeze({
    id: 'codex_cloud',
    label: 'OpenAI Codex Cloud CLI',
    transport: 'cli',
    modes: ['code', 'audit'],
    supports_attempts: true,
    supports_follow_up: false,
    supports_remote_stop: false,
    artifact_channel: 'unified_diff',
    domain: 'chatgpt.com',
  }),
  devin_web: Object.freeze({
    id: 'devin_web',
    label: 'Devin Web (Operator Handoff)',
    transport: 'web_handoff',
    modes: ['code', 'audit'],
    supports_attempts: false,
    supports_follow_up: false,
    supports_remote_stop: false,
    artifact_channel: 'github_pr',
    domain: 'app.devin.ai',
    match_domains: ['app.devin.ai', 'devin.ai'],
    submit_url: 'https://app.devin.ai/sessions/new',
  }),
  codex_web: Object.freeze({
    id: 'codex_web',
    label: 'Codex Web (Operator Handoff)',
    transport: 'web_handoff',
    modes: ['code', 'audit'],
    supports_attempts: false,
    supports_follow_up: false,
    supports_remote_stop: false,
    artifact_channel: 'github_pr',
    domain: 'chatgpt.com',
    match_domains: ['chatgpt.com', 'chat.openai.com'],
    submit_url: 'https://chatgpt.com/codex',
  }),
  claude_web: Object.freeze({
    id: 'claude_web',
    label: 'Claude Code Web (Operator Handoff)',
    transport: 'web_handoff',
    modes: ['code', 'audit'],
    supports_attempts: false,
    supports_follow_up: false,
    supports_remote_stop: false,
    artifact_channel: 'github_pr',
    domain: 'claude.ai',
    match_domains: ['claude.ai'],
    submit_url: 'https://claude.ai/code',
  }),
  v0: Object.freeze({
    id: 'v0',
    label: 'v0 (Operator Handoff)',
    transport: 'web_handoff',
    modes: ['prototype'],
    supports_attempts: false,
    supports_follow_up: false,
    supports_remote_stop: false,
    artifact_channel: 'web_export',
    domain: 'v0.dev',
    match_domains: ['v0.dev', 'v0.app'],
    submit_url: 'https://v0.dev',
  }),
  bolt: Object.freeze({
    id: 'bolt',
    label: 'Bolt.new (Operator Handoff)',
    transport: 'web_handoff',
    modes: ['prototype'],
    supports_attempts: false,
    supports_follow_up: false,
    supports_remote_stop: false,
    artifact_channel: 'web_export',
    domain: 'bolt.new',
    match_domains: ['bolt.new'],
    submit_url: 'https://bolt.new',
  }),
  lovable: Object.freeze({
    id: 'lovable',
    label: 'Lovable (Operator Handoff)',
    transport: 'web_handoff',
    modes: ['prototype'],
    supports_attempts: false,
    supports_follow_up: false,
    supports_remote_stop: false,
    artifact_channel: 'web_export',
    domain: 'lovable.dev',
    match_domains: ['lovable.dev'],
    submit_url: 'https://lovable.dev',
  }),
  manus: Object.freeze({
    id: 'manus',
    label: 'Manus (Operator Handoff)',
    transport: 'web_handoff',
    modes: ['audit', 'prototype'],
    supports_attempts: false,
    supports_follow_up: false,
    supports_remote_stop: false,
    artifact_channel: 'web_export',
    domain: 'manus.im',
    match_domains: ['manus.im'],
    submit_url: 'https://manus.im/app',
  }),
  trae_web: Object.freeze({
    id: 'trae_web',
    label: 'TRAE Web (Operator Handoff)',
    transport: 'web_handoff',
    modes: ['code', 'prototype'],
    supports_attempts: false,
    supports_follow_up: false,
    supports_remote_stop: false,
    artifact_channel: 'web_export',
    domain: 'trae.ai',
    match_domains: ['trae.ai', 'www.trae.ai'],
    submit_url: 'https://www.trae.ai',
  }),
});

export function getRunnerSpec(runnerId) {
  return RUNNER_SPECS[runnerId] ?? null;
}

export function listRunnerSpecs() {
  return Object.values(RUNNER_SPECS);
}

export function inferAndValidateMode(spec, { mode, repo }) {
  let resolved = mode;
  if (!resolved) {
    if (!repo) {
      resolved = 'prototype';
    } else if (spec.modes.includes('code')) {
      resolved = 'code';
    } else if (spec.modes.includes('audit')) {
      resolved = 'audit';
    } else {
      resolved = spec.modes[0];
    }
  }

  if (!spec.modes.includes(resolved)) {
    return {
      ok: false,
      code: 'unsupported_mode',
      message: `Runner "${spec.id}" does not support mode "${resolved}". Supported modes: ${spec.modes.join(', ')}.`,
    };
  }
  return { ok: true, mode: resolved };
}

function slugProfile(profileId) {
  return String(profileId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'default';
}

export function parseWebSeatOverrides(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const entries = [];
  for (const chunk of raw.split(',')) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const domain = trimmed.slice(0, eqIndex).trim().toLowerCase();
    const egoProfile = trimmed.slice(eqIndex + 1).trim();
    if (!domain || !egoProfile) continue;
    entries.push({ domain, ego_profile: egoProfile });
  }
  return entries;
}

export async function readSiteProfilesReadOnly(kikiHome) {
  const filePath = path.join(kikiHome, 'ego-profiles', 'site-profiles.json');
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { sites: {}, profiles: {} };
    return {
      sites: parsed.sites && typeof parsed.sites === 'object' ? parsed.sites : {},
      profiles: parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {},
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { sites: {}, profiles: {} };
    return { sites: {}, profiles: {}, warning: `site-profiles.json unreadable: ${error?.message ?? String(error)}` };
  }
}

function domainMatches(siteDomain, targetDomains) {
  const normalized = String(siteDomain).toLowerCase();
  return targetDomains.some((target) => {
    const lower = target.toLowerCase();
    return normalized === lower || normalized.endsWith(`.${lower}`);
  });
}

export async function discoverWebSeats({ kikiHome, webSeatOverrides = '', runnerSpec }) {
  if (!runnerSpec || runnerSpec.transport !== 'web_handoff') return [];
  const targetDomains = runnerSpec.match_domains ?? [runnerSpec.domain];
  const seats = [];
  const seenAccountIds = new Set();

  // Explicit overrides take precedence and support multi-seat lists per domain.
  for (const override of parseWebSeatOverrides(webSeatOverrides)) {
    if (!domainMatches(override.domain, targetDomains)) continue;
    const accountId = `web:${runnerSpec.domain}:${slugProfile(override.ego_profile)}`;
    if (seenAccountIds.has(accountId)) continue;
    seenAccountIds.add(accountId);
    seats.push({
      account_id: accountId,
      ego_profile: override.ego_profile,
      ai_autonomous: true,
      source: 'override',
    });
  }

  // Read-only discovery from $KIKI_HOME/ego-profiles/site-profiles.json (never written).
  const siteProfiles = await readSiteProfilesReadOnly(kikiHome);
  for (const [siteDomain, entry] of Object.entries(siteProfiles.sites)) {
    if (!entry || typeof entry !== 'object') continue;
    if (!domainMatches(siteDomain, targetDomains)) continue;
    const profileIds = Array.isArray(entry.profile_ids)
      ? entry.profile_ids
      : typeof entry.profile_id === 'string' && entry.profile_id.trim()
        ? [entry.profile_id.trim()]
        : [];
    for (const egoProfile of profileIds) {
      const accountId = `web:${runnerSpec.domain}:${slugProfile(egoProfile)}`;
      if (seenAccountIds.has(accountId)) continue;
      seenAccountIds.add(accountId);
      seats.push({
        account_id: accountId,
        ego_profile: egoProfile,
        ai_autonomous: Boolean(entry.ai_autonomous),
        source: 'site_profiles',
      });
    }
  }

  return seats;
}
