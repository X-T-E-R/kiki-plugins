export const RUNNER_IDS = [
  'devin_api',
  'copilot_cloud',
  'codex_cloud',
  'devin_web',
  'codex_web',
  'claude_web',
  'v0',
  'bolt',
  'lovable',
  'manus',
  'trae_web',
];

export const toolDefinitions = [
  {
    schemaVersion: 1,
    name: 'cloud_runners',
    description: 'Read-only inventory of built-in cloud/web coding runners, declarative capabilities, discovered Ego browser seats, cooldown holds, and tracked runs. Pass view="runs" with refresh=true to reconcile active runs on demand.',
    parameters: {
      type: 'object',
      properties: {
        view: {
          type: 'string',
          enum: ['runners', 'runs'],
          default: 'runners',
          description: 'runners lists capabilities, seats and cooldowns; runs lists or reconciles tracked cloud runs.',
        },
        run_ids: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          maxItems: 50,
          description: 'Optional exact run_id list to inspect when view="runs".',
        },
        runner: {
          type: 'string',
          enum: RUNNER_IDS,
          description: 'Optional runner filter.',
        },
        status: {
          type: 'string',
          enum: ['pending_handoff', 'outcome_unknown', 'running', 'waiting_input', 'completed', 'failed', 'stopped'],
          description: 'Optional run status filter when view="runs".',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 20,
          description: 'Maximum runs to return when view="runs" (1..100).',
        },
        refresh: {
          type: 'boolean',
          default: false,
          description: 'When view="runs", reconcile in-flight runs against their remote API, CLI, or GitHub state before returning.',
        },
      },
      required: [],
      additionalProperties: false,
    },
    accesses: [{ kind: 'all' }],
    concurrencySafe: true,
    disclosure: 'deferred',
  },
  {
    schemaVersion: 1,
    name: 'cloud_dispatch',
    description: 'Idempotently dispatch a cloud or web coding task. Deduplicates across the full run lifecycle by (runner, work_key), prepares isolated branches for code mode, skips git writes for audit/prototype modes, and returns a lean operator handoff for web-only runners.',
    parameters: {
      type: 'object',
      properties: {
        runner: {
          type: 'string',
          enum: RUNNER_IDS,
          description: 'Target cloud or web runner identifier.',
        },
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'Task instruction compiled into a self-contained work-order brief.',
        },
        mode: {
          type: 'string',
          enum: ['code', 'audit', 'prototype'],
          description: 'Execution mode: code (isolated branch + push), audit (read-only repo analysis), or prototype (no repository required). Inferred from repo and runner capabilities when omitted.',
        },
        work_key: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Optional idempotency key unique per (runner, work_key) across all historical runs. Derived deterministically when omitted.',
        },
        repo: {
          type: 'string',
          minLength: 1,
          description: 'Target GitHub repository (owner/repo) or repository identifier. Optional for prototype mode.',
        },
        base_ref: {
          type: 'string',
          minLength: 1,
          description: 'Base git branch, tag, or commit SHA to anchor code or audit runs.',
        },
        attempts: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Parallel attempt count (1..4) for runners supporting multi-attempt generation such as codex_cloud.',
        },
        account_id: {
          type: 'string',
          minLength: 1,
          description: 'Optional explicit seat/account identifier; defaults to the first non-cooldown seat.',
        },
        max_acu_limit: {
          type: 'number',
          minimum: 0.1,
          maximum: 1000,
          description: 'Optional per-session ACU cap for runners that support budget caps (e.g. devin_api).',
        },
      },
      required: ['runner', 'prompt'],
      additionalProperties: false,
    },
    accesses: [{ kind: 'all' }],
    concurrencySafe: false,
    disclosure: 'deferred',
  },
  {
    schemaVersion: 1,
    name: 'cloud_task',
    description: 'Mutate a single tracked cloud run: attach operator handoff outcomes (with automatic quota_exhausted cooldown and next-seat rotation), send a follow_up message, or stop tracking/remote execution truthfully.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['attach', 'follow_up', 'stop'],
          description: 'Control action to perform on run_id.',
        },
        run_id: {
          type: 'string',
          minLength: 1,
          description: 'Tracked run identifier returned by cloud_dispatch.',
        },
        session_url: {
          type: 'string',
          minLength: 1,
          description: 'Captured remote session URL for attach (idempotent on identical URL; rejects silent overwrite with a different URL).',
        },
        outcome: {
          type: 'string',
          enum: ['submitted', 'completed', 'quota_exhausted', 'login_required', 'failed'],
          description: 'Observed operator outcome for action="attach".',
        },
        summary: {
          type: 'string',
          description: 'Optional concise result summary or failure note saved during attach.',
        },
        preview_url: {
          type: 'string',
          minLength: 1,
          description: 'Optional live preview URL captured during prototype/web completion.',
        },
        artifact_paths: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          maxItems: 50,
          description: 'Optional local file paths of exported artifacts captured during web collection.',
        },
        message: {
          type: 'string',
          minLength: 1,
          description: 'Follow-up instruction for action="follow_up".',
        },
        reset_at: {
          type: 'string',
          minLength: 1,
          description: 'Optional ISO-8601 timestamp when a rate-limited seat resets (used with outcome="quota_exhausted").',
        },
        account_id: {
          type: 'string',
          minLength: 1,
          description: 'Optional seat/account identifier associated with the attach outcome.',
        },
      },
      required: ['action', 'run_id'],
      additionalProperties: false,
    },
    accesses: [{ kind: 'all' }],
    concurrencySafe: false,
    disclosure: 'deferred',
  },
  {
    schemaVersion: 1,
    name: 'cloud_collect',
    description: 'Non-invasively collect and inspect cloud run outputs with static gates. Code mode fetches to refs/kiki-cloud/<run_id> or saves codex cloud diff patches, enforces two-tier protected paths and patch radius budgets, and checks conflicts via git merge-tree without touching the working tree. Audit and prototype modes return archived summaries/artifacts with secret-leak scanning.',
    parameters: {
      type: 'object',
      properties: {
        run_id: {
          type: 'string',
          minLength: 1,
          description: 'Tracked run identifier to collect.',
        },
        attempt: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Optional attempt index (1..4) for multi-attempt runners such as codex_cloud.',
        },
        allow_protected: {
          type: 'boolean',
          default: false,
          description: 'Explicitly allow soft-warning protected paths (workflows, lockfiles, AGENTS.md). Never bypasses hard-blocked secret/key paths.',
        },
      },
      required: ['run_id'],
      additionalProperties: false,
    },
    accesses: [{ kind: 'all' }],
    concurrencySafe: true,
    disclosure: 'deferred',
  },
];
