# kiki-subtext

Subtext Decision Inbox plugin for Kiki. File human sign-off decisions from any Kiki thread into Subtext (`nb-hub`) and resolve pending plans, PR reviews, A/B picks, alerts, due items, and locally held Subtext branch gates inside Kiki's workspace panel.

## Tools

- `subtext_queue_decision` (inline): Creates an open item (or attaches to an existing `item_id`) and submits a versioned `awaiting_approval` plan with structured options and a recommendation so the decision lands directly in `GET /v1/decision-inbox`.
- `subtext_inbox` (inline): Reads `GET /v1/decision-inbox` and merges unclosed local Subtext branch gates from `state/branches.json`.
- `subtext_decide` (deferred): Executes plan approval/revision/rejection, PR head-SHA approval, A/B variant selection, PR merge, item note, item close, or alert handling, surfacing server authorization errors (such as `403 person_decides` or `409` conflicts) verbatim.
- `subtext_gate` (deferred): Inspects local Subtext branch gates from `branches.json` or approves a branch head SHA via `subtext approve`.

## Workspace Panel & Shortcuts

- Open via `/subtext`, the composer toolbar button (`Subtext` / `待拍板`), or the `Subtext` workspace panel tab.
- Filter by category (`All`, `Plans`, `PR / A-B`, `Alerts & Due`, `Local Gates`), switch profiles and scope (`mine` / `all`), file new decisions inline, and decide in one click.

## Credentials & Configuration

`kiki-subtext` reuses standard `nb-hub` credentials without storing or exposing raw API keys in tool output or panel payloads. Resolution order:

1. Explicit `profile` argument, plugin setting `defaultProfile`, or `NB_HUB_PROFILE`
2. Plugin setting `baseUrl` (paired with stored key for that server or `NB_HUB_KEY`)
3. `NB_HUB_URL` + `NB_HUB_KEY`
4. Longest matching directory prefix in `routes.paths` (`~/.config/nb-hub/credentials.json` or `NB_HUB_CONFIG`)
5. `default` profile in `credentials.json`

To configure credentials via `nb-hub`:

```bash
nb-hub auth login --profile default --url https://hub.example.com --key-stdin
```

**Human sign-off authority (`nb-hub` Invariant #10)**:
- Standard API keys in `~/.config/nb-hub/credentials.json` (`kind: 'agent'`) handle filing decisions, reading the Decision Inbox, item notes/closing, and local branch gates. Remote human-only gates (`plan_approve`, `plan_revise`, `plan_reject`, `pr_approve`, `pr_select_variant`, `alert_handle`) return `403 person_decides` under agent API keys, while `pr_merge` follows the server's merge-authority rules (`nb-hub/server/src/collab.ts`, e.g., human-owned keys or an already human-approved head SHA).
- Inside the **Workspace Panel**, all 7 human-only remote decisions (including `pr_merge`) fail closed (`401 sign_in_required`) until you authenticate via **Sign in to decide** (`登录拍板`, `POST /v1/session` with email + password + optional TOTP or one-time login link token), or click **Open in Console** (`在控制台打开`).
- Panel human sessions are stored strictly per server URL in `<KIKI_HOME>/plugin-data/kiki-subtext/panel-sessions.json` (mode `0600`, protected by the local OS user's filesystem permissions), never returned to `panel.html`, and **never** read or sent by AI agent tools (`subtext_queue_decision`, `subtext_inbox`, `subtext_decide`, `subtext_gate`).

Local Subtext branch gates are read from `$SUBTEXT_HOME/state/branches.json` (or `~/.agents/subtext/state/branches.json`, overrideable via the `subtextHome` plugin setting). Local `approve` invokes `$SUBTEXT_HOME/bin/subtext.mjs` directly (`shell: false`) across standalone Node, Electron (`ELECTRON_RUN_AS_NODE=1`), and packaged Kiki SEA hosts (`__plugin_run_node`), falling back to `node` or `subtext` on `PATH`.
