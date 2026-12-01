# Kiki Visual Brief Studio (`kiki-visual-brief`)

Deterministic BriefMark (MDX/Markdown) to 100% offline HTML visual brief compiler with 8 heterogeneous macro-topology structural shells, automatic content routing, OKLCH surface contrast solver, deterministic claim-verification gates (RSI-6/RSI-7), Playwright poster rendering gate, and a live sandboxed Studio workspace panel.

## Capabilities

- **8 Heterogeneous Structural Shells**: `swiss-ink-grid`, `broadsheet-gazette`, `folio-marginalia`, `tactile-synth-deck`, `zine-neobrutal`, `cyanotype-plate`, `atelier-monograph`, and `nocturnal-obsidian`, plus `auto` content classification and 15 backward-compatible legacy aliases.
- **Zero-Dependency Node ESM Compiler (`lib/brief_compiler/`)**: Compiles `.brief.mdx` / `.brief.md` or legacy v0.3 JSON into single-file offline HTML in milliseconds with full block-ownership verification and OKLCH contrast enforcement.
- **Deterministic Epistemic & Arithmetic Gates (`lib/brief_compiler/claims_gate.mjs`)**:
  - **RSI-7 Proportion Math Gate**: Checks paired ratio/percentage assertions (e.g. `16/30 (53.3%)`) with precision-aware ULP bounds and rejects zero denominators or arithmetic mismatches.
  - **RSI-6 Scarcity / Exclusivity Proof Gate**: Flags unverified exclusivity/completeness claims unless backed by substantive frontmatter `completeness_proof` (or rejects in `strict_epistemic: true` mode or when proof contradicts the claim).
- **Gated Poster Renderer (`lib/py/render_brief.py`)**: Captures `@3x` compact (`460px`) or `@2x` sheet (`740px`) `#poster-card` PNGs via headless Playwright while enforcing offline isolation, font floors, unclipped Range text bounds, and `--must-cover` visibility.
- **Live Sandboxed Studio Panel (`panel.html`, `/brief-studio`)**: Pure in-memory BriefMark editor, 8-shell wireframe strip, variant/OKLCH hue controls, scaled static sandbox preview, and one-click offline HTML export.

## Tools

| Tool | Purpose |
| --- | --- |
| `brief_catalog` | Inspect the 8 shells, auto-routing policy, legacy aliases, BriefMark component catalog, and starter presets. |
| `brief_compile` | Pure in-memory compilation of BriefMark or legacy JSON to self-contained offline HTML with diagnostics. |
| `brief_render` | Compile a workspace brief and render a gated poster PNG via bundled `lib/py/render_brief.py` (requires Python + Playwright). |

## Requirements

- `brief_catalog`, `brief_compile`, and `/brief-studio` work 100% offline with zero external dependencies (Node.js only).
- `brief_render` additionally requires Python 3 with `playwright` (Chromium) installed in your environment.
