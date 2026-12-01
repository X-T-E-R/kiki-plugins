/**
 * Authoritative Kiki plugin tool definitions for `kiki-visual-brief`.
 * Must stay deeply equal (`assert.deepEqual`) to `kimi.plugin.json`'s `x-kiki.tools`.
 */

export const THEME_ENUM = [
  'auto',
  // 8 core macro-topology structural shells
  'swiss-ink-grid',
  'broadsheet-gazette',
  'folio-marginalia',
  'tactile-synth-deck',
  'zine-neobrutal',
  'cyanotype-plate',
  'atelier-monograph',
  'nocturnal-obsidian',
  // 15 backward-compatible legacy aliases
  'swiss-cold',
  'swiss',
  'slate',
  'stripe-editorial',
  'nyt-broadsheet',
  'ft-salmon',
  'economist',
  'tufte-academic',
  'sspai-brief',
  'blueprint',
  'atelier-magazine',
  'apple-keynote',
  'linear-dark',
  'darkroom',
  'bloomberg',
];

export const TOOL_DEFINITIONS = [
  {
    schemaVersion: 1,
    name: 'brief_catalog',
    description: 'Inspect the 8 heterogeneous structural shells, auto-routing policy, legacy alias map, BriefMark component catalog, and starter presets without reading disk.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        section: {
          type: 'string',
          enum: ['all', 'themes', 'components', 'presets'],
          default: 'all',
          description: 'Catalog section to return (default: all).',
        },
        query: {
          type: 'string',
          maxLength: 120,
          description: 'Optional case-insensitive keyword filter across shell IDs, variants, legacy aliases, components, and use cases.',
        },
      },
    },
    accesses: [],
    concurrencySafe: true,
    disclosure: 'deferred',
  },
  {
    schemaVersion: 1,
    name: 'brief_compile',
    description: 'Compile in-memory BriefMark (.brief.mdx / .brief.md) or legacy v0.3 JSON text into a 100% offline self-contained HTML brief using one of the 8 heterogeneous structural shells. Performs no filesystem I/O.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['source'],
      properties: {
        source: {
          type: 'string',
          minLength: 1,
          maxLength: 262144,
          description: 'BriefMark markdown/MDX source text (with YAML frontmatter and fenced/colon components) or legacy v0.3 JSON manifest string.',
        },
        theme: {
          type: 'string',
          enum: THEME_ENUM,
          description: 'Optional shell override (auto, one of the 8 core shells, or a legacy alias). Literal "auto" forces content classification even over frontmatter.',
        },
        variant: {
          type: 'string',
          minLength: 1,
          maxLength: 40,
          description: 'Optional paper/finish variant valid for the resolved shell (e.g. signal, salmon, song, alloy, two-ink, prussian, ivory, obsidian).',
        },
        accentHue: {
          type: 'number',
          minimum: 0,
          maximum: 360,
          description: 'Optional OKLCH accent hue override in degrees [0, 360] (360 normalizes to 0); contrast-verified automatically on every shell surface.',
        },
        layout: {
          type: 'string',
          enum: ['auto', 'compact', 'sheet'],
          description: 'Optional layout override (compact 460px or sheet 740px).',
        },
        return_html: {
          type: 'boolean',
          default: true,
          description: 'When true (default), includes compiled offline HTML in the output; set false for dry-run validation and routing diagnostics only.',
        },
      },
    },
    accesses: [],
    concurrencySafe: true,
    disclosure: 'inline',
  },
  {
    schemaVersion: 1,
    name: 'brief_render',
    description: 'Compile a workspace BriefMark (.brief.mdx / .brief.md / .md / .json) or HTML file to an offline HTML brief, render the gated poster PNG (compact 460px @3x or sheet 740px @2x) via bundled Playwright render_brief.py, and directly return both the rendered image and its image_path / poster_png file path.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['input_path', 'output_html', 'poster_out'],
      properties: {
        input_path: {
          type: 'string',
          minLength: 1,
          description: 'Workspace file path to the input .brief.mdx, .brief.md, .md, .json, or .html brief.',
        },
        output_html: {
          type: 'string',
          minLength: 1,
          description: 'Workspace destination path for the compiled 100% offline .html brief.',
        },
        poster_out: {
          type: 'string',
          minLength: 1,
          description: 'Workspace destination path for the rendered .poster.png image.',
        },
        theme: {
          type: 'string',
          enum: THEME_ENUM,
          description: 'Optional shell override (auto, 8 core shells, or 15 legacy aliases). Requires BriefMark or JSON source, not precompiled HTML.',
        },
        variant: {
          type: 'string',
          minLength: 1,
          maxLength: 40,
          description: 'Optional paper/finish variant valid for the resolved shell. Requires BriefMark or JSON source.',
        },
        accentHue: {
          type: 'number',
          minimum: 0,
          maximum: 360,
          description: 'Optional OKLCH accent hue override in degrees [0, 360]. Requires BriefMark or JSON source.',
        },
        layout: {
          type: 'string',
          enum: ['auto', 'compact', 'sheet'],
          default: 'auto',
          description: 'Poster layout contract (auto, compact, or sheet).',
        },
        must_cover: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          maxItems: 24,
          description: 'Required terms/entities that must appear visibly unclipped on #poster-card.',
        },
        poster_only: {
          type: 'boolean',
          default: true,
          description: 'Skip 390px/1280px HTML deep-read captures when delivering poster PNG only (default: true).',
        },
        require_screenshots: {
          type: 'boolean',
          default: false,
          description: 'Require at least one valid embedded screenshot image in the brief.',
        },
        return_image: {
          type: 'boolean',
          default: true,
          description: 'When true (default), directly attaches the rendered poster PNG image alongside its image_path and gate receipt in the tool result.',
        },
      },
    },
    accesses: [
      { kind: 'file', operation: 'read', path: '$.input_path' },
      { kind: 'file', operation: 'write', path: '$.output_html' },
      { kind: 'file', operation: 'write', path: '$.poster_out' },
    ],
    concurrencySafe: false,
    disclosure: 'inline',
  },
];
