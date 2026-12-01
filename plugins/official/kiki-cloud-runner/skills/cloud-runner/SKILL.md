---
name: cloud-runner
description: Dispatch, track, and safely collect cloud and web coding agent runs (Devin API v3, GitHub Copilot Cloud, OpenAI Codex Cloud CLI, and web-only operator handoff) via kiki-cloud-runner. Use when offloading repository audits, parallel isolated-branch coding, or repo-free web prototypes to cloud agents; not for local coding subagents or background polling daemons.
---

# Cloud Runner

Use the 4 `kiki-cloud-runner` tools (`cloud_runners`, `cloud_dispatch`, `cloud_task`, `cloud_collect`) as a thin, idempotent control plane over cloud and web coding agents.

## 1. Three Task Modes

1. **Read-Only Repo Audit (`mode: "audit"`)** — e.g. `devin_web`, `devin_api`, `copilot_cloud`, `manus`:
   - Skips all git writes (no branch creation, no `git push`). Anchors the brief to `repo` + `base_ref`/commit.
   - Collect returns archived `summary` / `artifact_paths` plus secret-leak scan (never runs `git merge-tree`).
2. **Parallel Isolated-Branch Coding (`mode: "code"`)** — e.g. `copilot_cloud`, `codex_cloud` (`attempts: 1..4`), `devin_api`, `devin_web`, `codex_web`, `claude_web`:
   - Fails fast with `no_push_remote` if no writable git remote exists (never silently downgrades to `audit`).
   - Pushes `<base_sha>` directly to `kiki/cloud/<runner>/<slug>-<hash>` without touching local HEAD or working tree.
   - `cloud_collect` fetches non-invasively to `refs/kiki-cloud/<run_id>` (or saves `codex cloud diff` per attempt), checks two-tier protected paths, budget (`<=50 files / <=512 KiB`), and `git merge-tree --write-tree` conflicts.
   - Pass `allow_protected: true` only when the task legitimately modifies soft-protected files (workflows, lockfiles, `AGENTS.md`). Hard-blocked secret/key paths can never be bypassed.
3. **Repo-Free Web Prototype (`mode: "prototype"`)** — e.g. `v0`, `bolt`, `lovable`, `manus`, `trae_web`:
   - Omit `repo` (automatically infers `mode: "prototype"`). Skips all git operations.
   - Collect captures `summary`, `preview_url`, and exported `artifact_paths` with secret scanning.

## 2. Operator Handoff Discipline (Submit & Exit, Collect On Demand)

- First inspect `cloud_runners(view="runners")` to confirm configured runners, discovered Ego profiles, and cooldown holds.
- When `cloud_dispatch` returns `status: "needs_operator_handoff"` with `handoff.action === "submit"`, dispatch a short-lived `operator` using `handoff.ego_profile`, `handoff.url`, and `handoff.brief_file`.
- **Submit & exit immediately (`<= 30s`)**: once the browser redirects to the session URL (or shows a quota/login wall), the `operator` exits immediately — **never poll or wait inside the browser**.
- Report the outcome back with `cloud_task(action="attach", run_id, session_url, outcome)`:
  - `outcome: "submitted"` advances the run to `running`.
  - `outcome: "quota_exhausted"` automatically records the seat cooldown and returns a fresh `submit` handoff for the next un-cooled seat.
  - `outcome: "completed"` stores `summary`, `preview_url`, and `artifact_paths`.
- To check progress, call `cloud_runners(view="runs", run_ids=[...], refresh=true)`. For non-GitHub web-only runs still in flight, it idempotently returns an `action: "collect"` handoff for a second short `operator` pass.
- If a submission returns `outcome_unknown`, **never auto-retry with a new `work_key`** — reconcile first to avoid duplicate billing.

## 3. Non-Goals

- No background polling daemon, lease timer, or separate Kanban UI.
- No local `claude` / `codex` process orchestration (use Kiki native subagents).
- No arbitrary host command execution inside `cloud_collect` (run local verification separately after inspecting the static gate report).
- Do not dispatch sensitive private repositories to untrusted cloud runners.
