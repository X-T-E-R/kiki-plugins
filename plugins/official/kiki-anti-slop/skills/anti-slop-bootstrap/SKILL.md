---
name: anti-slop-bootstrap
description: Scaffold 0->1 strict anti-slop projects (ts-node, ts-react, python, rust) or add a zero-noise merge-base diff ratchet to an existing repository.
---

Use this skill when starting a new TypeScript, React, Python, or Rust project with strict anti-slop gates from day one, or when adding an incremental diff ratchet to an existing repository without triggering legacy lint noise.

## Commands

Run the zero-dependency Node 24 CLI bundled with this skill (`scripts/bootstrap.mjs`):

```bash
# List available stacks
node <skill_dir>/scripts/bootstrap.mjs list

# 0->1 strict project setup
node <skill_dir>/scripts/bootstrap.mjs init --stack ts-node --dir ./my-service --name my-service
node <skill_dir>/scripts/bootstrap.mjs init --stack ts-react --dir ./my-web --name my-web
node <skill_dir>/scripts/bootstrap.mjs init --stack python --dir ./my-py --name my-py
node <skill_dir>/scripts/bootstrap.mjs init --stack rust --dir ./my-crate --name my_crate

# Existing repository incremental diff ratchet (zero day-1 legacy explosion)
node <skill_dir>/scripts/bootstrap.mjs migrate --dir ./existing-repo --with-guardrails
```

Add `--force` only when intentionally overwriting existing files.

## What Each Stack Installs (Primary Upstream Donors)

| Stack | Mechanical Enforcement | Primary Upstream Donors |
| --- | --- | --- |
| `ts-node` | `oxlint --type-aware` (`@cloudflare/oxlint-config` + `@nkzw` 12 `quality/*` rules + `@interfere/landmines` 5 testing rules), strict `tsc --noEmit` (`noUncheckedIndexedAccess`, `verbatimModuleSyntax`), `knip --production` | `cloudflare/oxlint-config`, `@nkzw/oxlint-config`, `ultracite`, `@interfere/landmines`, `workers-tsconfig`, `create-t3-app`, `webpro-nl/knip` |
| `ts-react` | Everything in `ts-node` + `eslint-plugin-react-you-might-not-need-an-effect` (all 9 rules at `error`) + React `entry!` Knip production graph | Same + `nickjvandyke/eslint-plugin-react-you-might-not-need-an-effect` |
| `python` | `ruff check` (`BLE/TRY/B/UP/SIM/RUF/ASYNC/C4/PIE/PERF/T10`), `pyright` strict + `ty` ready, vendored MIT `tools/anti_slop` (15 AST rules + `--diff` + baseline) | `pydantic/pydantic`, `fastapi/fastapi`, `astral-sh/uv`, `TinyFrontier/anti-slop-py` (MIT) |
| `rust` | `[lints.rust]` + `[lints.clippy]` (`pedantic`, `allow_attributes = "deny"`, `dbg_macro`, `todo`, `unwrap_used`, `undocumented_unsafe_blocks`, low-noise allows) | `oxc-project/oxc`, `biomejs/biome` |
| `migrate` | `scripts/check-diff-slop.mjs` (`git merge-base` added-lines-only ratchet for double casts, unjustified suppressions, relative `vi.mock`/`mock.patch`, denylist object spreads, and >1k-line monolith growth) + optional `.kiki/guardrails.json` | git merge-base diff baseline pattern, declarative literal matcher |

## Windows Compatibility Note

`ts-node` and `ts-react` pin `oxlint@1.95.0` and `oxlint-tsgolint@7.0.2008` alongside `@cloudflare/oxlint-config@^0.2.0` so prebuilt `win32-x64` native binaries resolve cleanly on Windows without requiring the optional `tsrs` beta peer or hitting registry mirror sync lag on brand-new minor tags.
