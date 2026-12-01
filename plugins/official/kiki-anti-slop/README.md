# Kiki Anti-Slop (`kiki-anti-slop`)

Zero-dependency Kiki plugin combining cautious fail-open code guardrails, multi-stack 0->1 strict project scaffolds, a merge-base legacy diff ratchet, the `/deslop` cleanup command, and an opt-in independent review harness.

## Decoupled Configuration Surface

General code anti-slop guardrails and the opinionated review/stop-claim harness are controlled by two independent settings under `[plugin_settings.kiki-anti-slop]` in Kiki's `config.toml`:

| Setting | Default | Values | Env Override | Scope |
| --- | --- | --- | --- | --- |
| `mode` | `"project_and_warn"` | `"project_and_warn"`, `"project_only"`, `"strict"`, `"off"` | `KIKI_ANTI_SLOP_MODE` | `PreToolUse` edit guardrails (`Edit\|Write\|MultiEdit`) |
| `reviewHarness` | `"off"` | `"off"`, `"warn"`, `"enforce"` | `KIKI_ANTI_SLOP_REVIEW_HARNESS` | Opt-in review & stop-claim harness (`AgentRun\|AgentSend`, `SubagentStart`, `SubagentStop`, `Stop`) |
| `maxWarningsPerSession` | `12` | `1..50` | `KIKI_ANTI_SLOP_MAX_WARNINGS` | Per-session non-blocking edit reminder cap |

### Review Harness Modes (`reviewHarness`)

- **`"off"` (public default)**: `AgentRun|AgentSend`, `SubagentStart`, `SubagentStop`, and `Stop` hooks fail open and exit silently (`exit 0`, zero I/O). Ordinary users get clean edit guardrails, templates, and `/deslop` with no opinionated review blocks.
- **`"warn"`**: Injects bounded `wire.jsonl` ground truth and R2 scope context on `SubagentStart`, and turns RSI-3/4/6/8 findings into non-blocking `{ message }` reminders without ever denying or blocking a tool call or stop event.
- **`"enforce"`**: Full team/high-discipline enforcement across RSI-3 (pre-review internal `vi.mock` diff gate), RSI-4 (2-strike circuit breaker, anti-shopping, concurrent admission lock), RSI-5 (R2 incremental recheck lock), RSI-6/8 (unverified scarcity and unobserved `exit 0` physical-outcome stop guards), and RSI-10 (provenance-bound `SubagentStart` ground-truth injection, excluding `blind-dogfooder` and Frame Audit).

## Components

1. **Fail-Open `PreToolUse` Edit Guardrails (`lib/guardrail-hook.mjs`)**
   - Pure Node.js 24 ESM with zero runtime npm dependencies.
   - Any malformed input, invalid regex, >2 MiB payload, remote SSH target, or I/O error fails open (`exit 0`).
   - Checks only newly added lines (trimmed multiset subtraction with literal/comment stripping) to avoid legacy false positives.

2. **Multi-Stack 0->1 Strict Scaffolds & Legacy Ratchet (`skills/anti-slop-bootstrap/`)**
   - `node skills/anti-slop-bootstrap/scripts/bootstrap.mjs init --stack <ts-node|ts-react|python|rust> --dir <target> [--name <pkg>]`
   - `node skills/anti-slop-bootstrap/scripts/bootstrap.mjs migrate --dir <target> [--with-guardrails]`

3. **Slash Command `/deslop`**
   - Diff-scoped branch cleanup pass targeting narrating comments, abnormal internal `try/catch`, type/lint escape hatches, cross-boundary denylist spreads, and unmounted dead features.

## Workspace `.kiki/guardrails.json` Schema

```json
{
  "version": 1,
  "rules": [
    {
      "id": "no-raw-sql-concat",
      "action": "block",
      "include": ["src/**/*.ts", "src/**/*.tsx"],
      "exclude": ["**/*.test.ts"],
      "scope": "added",
      "match": {
        "regex": "\\bquery\\s*\\(\\s*`[^`]*\\$\\{",
        "notContainsLiterals": ["SQL_SAFE"]
      },
      "message": "Do not interpolate variables into SQL template strings.",
      "fix": "Pass parameterized placeholders ($1, ?) instead."
    }
  ]
}
```
