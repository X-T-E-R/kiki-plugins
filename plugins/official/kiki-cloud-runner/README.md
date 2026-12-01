# Kiki Cloud Runner

Dispatch, track, and safely collect cloud and web coding agent runs through four orthogonal Kiki tools with zero background daemon and zero third-party runtime dependencies.

## Tools

| Tool | Read/Write | Purpose |
| --- | --- | --- |
| `cloud_runners` | Read-only (`concurrencySafe: true`) | Inventory built-in runners, capabilities, discovered Ego web seats, active cooldowns, and tracked runs (with optional on-demand `refresh: true`). |
| `cloud_dispatch` | Write | Full-lifecycle `(runner, work_key)` idempotent dispatch across `code`, `audit`, and `prototype` modes; prepares isolated remote branches for `code` mode and emits lean `<= 8`-field operator handoffs for web-only runners. |
| `cloud_task` | Write | Single-run mutations: `attach` operator outcomes (auto-recording cooldown and rotating seats on `quota_exhausted`), `follow_up`, and truthful `stop` (`local_wait_stopped` vs `remote_terminated`). |
| `cloud_collect` | Read-only static gates (`concurrencySafe: true`) | Non-invasive `git fetch` to `refs/kiki-cloud/<run_id>` + `git merge-tree --write-tree` conflict detection, `codex cloud diff` patch archiving, two-tier protected paths gating, patch budget enforcement, and secret scanning for audit/prototype outputs. |

## Built-in Runners

- **API**: `devin_api` (Devin API v3 — requires `devinApiKey` + `devinOrgId`)
- **GitHub**: `copilot_cloud` (GitHub Copilot Cloud REST — uses `githubToken` or `gh auth token`)
- **CLI**: `codex_cloud` (OpenAI `codex cloud` CLI with multi-attempt `1..4` diff collection)
- **Web Operator Handoff**: `devin_web`, `codex_web`, `claude_web`, `v0`, `bolt`, `lovable`, `manus`, `trae_web` (zero-config read-only seat discovery from `$KIKI_HOME/ego-profiles/site-profiles.json` + `webSeatOverrides`)

## Storage & Security Boundaries

- State lives strictly under `$KIKI_HOME/plugin-data/kiki-cloud-runner/` (`ledger.sqlite` in WAL mode, `briefs/<run_id>.md`, `artifacts/<run_id>/`).
- `cloud_collect` never executes model-supplied host commands and never switches branches or modifies the active working tree.
- Hard-blocked secret paths (`.env*`, `*.pem`, `*.key`, `**/secrets/**`, `**/credentials*`, plus `protectedPathsExtra`) are never bypassable.

## Non-Goals

- No persistent background daemon, polling loop, or Kanban UI.
- No local coding CLI orchestration (`claude` / `codex` local processes belong to Kiki native subagents).
- No sanitized orphan repo mirroring for untrusted runners — keep sensitive repositories off untrusted cloud services.
