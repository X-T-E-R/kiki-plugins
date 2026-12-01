/**
 * Canonical tool definitions for `kiki-subtext`.
 * Synchronized into `kimi.plugin.json` by `scripts/sync-manifest.mjs`.
 */

export const TOOL_DEFINITIONS = [
  {
    schemaVersion: 1,
    name: 'subtext_queue_decision',
    description:
      'File a decision that requires human sign-off (architecture trade-off, release/promotion switch, irreversible or costly choice, A/B design pick, or deferred product call) into Subtext so it appears immediately in the Decision Inbox and never gets lost in chat history. Creates an open item (or attaches a new plan version to an existing item_id) and submits a versioned awaiting_approval plan.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'problem_summary'],
      properties: {
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          description: 'Concise decision title shown in the Subtext Decision Inbox.',
        },
        problem_summary: {
          type: 'string',
          minLength: 1,
          maxLength: 4000,
          description: 'Decision context, constraints, and what needs to be decided.',
        },
        options: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          description: 'Structured candidate options (2-5 recommended) with clear trade-offs.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['label', 'summary'],
            properties: {
              label: {
                type: 'string',
                minLength: 1,
                maxLength: 120,
                description: 'Short option label (e.g. Option A: SQLite WAL).',
              },
              summary: {
                type: 'string',
                minLength: 1,
                maxLength: 800,
                description: 'Key behavior, pros/cons, or cost of this option.',
              },
              recommended: {
                type: 'boolean',
                description: 'Mark true on the recommended default option.',
              },
            },
          },
        },
        recommendation: {
          type: 'string',
          maxLength: 2000,
          description: 'Recommended choice and concise rationale.',
        },
        kind: {
          type: 'string',
          enum: ['todo', 'follow', 'signal'],
          default: 'todo',
          description: 'Item kind when creating a new Subtext item (default: todo).',
        },
        priority: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          default: 2,
          description: 'Priority 1 (urgent) through 4 (low); default 2 (high/normal).',
        },
        item_id: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional existing Subtext item ID (e.g. T-42) to attach a new plan version instead of creating a new item.',
        },
        proposed_files: {
          type: 'array',
          maxItems: 200,
          items: {
            type: 'string',
            minLength: 1,
            maxLength: 500,
          },
          description: 'Optional list of files affected by this decision or plan.',
        },
        interaction_delta: {
          type: 'string',
          maxLength: 10000,
          description: 'Optional UX or behavioral delta introduced by the proposed plan.',
        },
        verification_plan: {
          type: 'string',
          maxLength: 10000,
          description: 'Optional verification steps once approved.',
        },
        target_repo: {
          type: 'string',
          maxLength: 200,
          description: 'Optional target repository slug (e.g. owner/repo).',
        },
        project: {
          type: 'string',
          maxLength: 120,
          description: 'Optional Subtext project key or ID.',
        },
        ab_compare: {
          type: 'boolean',
          default: false,
          description: 'Whether this plan requests an A/B visual comparison.',
        },
        notify_im: {
          type: 'boolean',
          default: false,
          description: 'Whether to also push an IM decision card immediately (default: false).',
        },
        next_check_hours: {
          type: 'number',
          minimum: 0.25,
          maximum: 8760,
          default: 24,
          description: 'Clock window in hours for the new open item (default: 24).',
        },
        profile: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Optional named Subtext/nb-hub credential profile override.',
        },
      },
    },
    accesses: [],
    concurrencySafe: false,
    disclosure: 'inline',
  },
  {
    schemaVersion: 1,
    name: 'subtext_inbox',
    description:
      'Fetch the Subtext Decision Inbox (pending plan approvals, PR reviews, A/B variant choices, alerts, and due items) merged with locally held Subtext branch gates.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: {
          type: 'string',
          enum: ['mine', 'all'],
          default: 'mine',
          description: 'Decision Inbox visibility scope (default: mine).',
        },
        type: {
          type: 'string',
          enum: ['all', 'plan_approval', 'pr_review', 'ab_choice', 'alert', 'item_due', 'local_gates'],
          default: 'all',
          description: 'Optional category filter (default: all).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 30,
          description: 'Maximum number of entries to return (1-100, default: 30).',
        },
        include_local_gates: {
          type: 'boolean',
          default: true,
          description: 'Include unclosed local Subtext branch gates from branches.json (default: true).',
        },
        profile: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Optional named Subtext/nb-hub credential profile override.',
        },
      },
    },
    accesses: [],
    concurrencySafe: true,
    disclosure: 'inline',
  },
  {
    schemaVersion: 1,
    name: 'subtext_decide',
    description:
      'Execute a decision action on a Subtext plan, pull request, item, or alert (approve/revise/reject plan, approve PR head SHA, pick A/B variant, merge PR, add item note, close item, or mark alert handled). Surfaces server authorization errors such as 403 person_decides or 409 conflicts verbatim.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'plan_approve',
            'plan_revise',
            'plan_reject',
            'pr_approve',
            'pr_select_variant',
            'pr_merge',
            'item_note',
            'item_close',
            'alert_handle',
          ],
          description: 'Decision action to perform.',
        },
        plan_id: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          description: 'Target plan_id for plan_approve / plan_revise / plan_reject.',
        },
        pr_id: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          description: 'Target pr_id for pr_approve / pr_select_variant / pr_merge.',
        },
        item_id: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Target item_id for item_note / item_close.',
        },
        alert_id: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          description: 'Target alert_id for alert_handle.',
        },
        note: {
          type: 'string',
          maxLength: 4000,
          description: 'Decision note, revision instructions, or internal comment body.',
        },
        variant: {
          type: 'string',
          enum: ['A', 'B'],
          description: 'Winning A/B variant for pr_select_variant.',
        },
        head_sha: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional head SHA guard for pr_approve (head_sha) or pr_merge (expected_head_sha).',
        },
        queue_run: {
          type: 'boolean',
          description: 'Optional override for auto-queuing an execution run on plan_approve.',
        },
        cancel_item: {
          type: 'boolean',
          description: 'When true on plan_reject, also cancels the parent item.',
        },
        state: {
          type: 'string',
          enum: ['done', 'dropped'],
          default: 'done',
          description: 'Target terminal state for item_close (default: done).',
        },
        resolution: {
          type: 'string',
          maxLength: 200,
          description: 'Resolution text or drop reason for item_close.',
        },
        merge_method: {
          type: 'string',
          enum: ['rebase', 'squash', 'merge'],
          description: 'Optional GitHub merge strategy for pr_merge.',
        },
        delete_branch: {
          type: 'boolean',
          description: 'Optional flag to delete the head branch on pr_merge.',
        },
        profile: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Optional named Subtext/nb-hub credential profile override.',
        },
      },
    },
    accesses: [],
    concurrencySafe: false,
    disclosure: 'deferred',
  },
  {
    schemaVersion: 1,
    name: 'subtext_gate',
    description:
      'Inspect locally tracked Subtext branch gate state from branches.json or explicitly approve a held branch head SHA via the local subtext CLI.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'approve'],
          default: 'status',
          description: 'Read local gate states (status) or approve a specific branch head SHA (approve).',
        },
        branch: {
          type: 'string',
          minLength: 1,
          maxLength: 250,
          description: 'Branch name filter (for status) or required target branch (for approve).',
        },
        repo: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          description: 'Repository path or name filter (for status) or --repo directory (for approve).',
        },
        head_sha: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional exact head SHA to bind with --sha on approve.',
        },
        reason: {
          type: 'string',
          maxLength: 500,
          description: 'Optional approval rationale passed to --reason on approve.',
        },
        land: {
          type: 'boolean',
          default: false,
          description: 'When true on approve, also passes --land to subtext approve.',
        },
        include_closed: {
          type: 'boolean',
          default: false,
          description: 'When true on status, includes closed/merged branch entries.',
        },
      },
    },
    accesses: [],
    concurrencySafe: true,
    disclosure: 'deferred',
  },
];
