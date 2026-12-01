/**
 * Kiki Native Plugin Entrypoint for `kiki-subtext`.
 * - Registers `subtext_queue_decision`, `subtext_inbox`, `subtext_decide`, and `subtext_gate`
 *   (strictly bound to API key credentials; never reads or sends panel human session cookies).
 * - Serves `kiki.panel.v1` workspace panel requests (`bootstrap`, `inbox`, `queue`, `decide`,
 *   `gate`, `sign_in`, `sign_out`).
 */

import { redactSecrets, scrubValue } from './lib/config.mjs';
import { TOOL_DEFINITIONS } from './lib/definitions.mjs';
import {
  executePanelDecision,
  getPublicPanelSession,
  panelSignIn,
  panelSignOut,
} from './lib/panel-session.mjs';
import {
  bootstrapPanel,
  executeDecision,
  fetchInbox,
  formatErrorResult,
  queueDecision,
  runGate,
} from './lib/tools.mjs';

const TOOL_HANDLERS = {
  subtext_queue_decision: queueDecision,
  subtext_inbox: fetchInbox,
  subtext_decide: executeDecision,
  subtext_gate: runGate,
};

function toToolResult(payload) {
  const safe = scrubValue(payload);
  return {
    ...(safe?.ok ? {} : { isError: true }),
    output: JSON.stringify(safe, null, 2),
  };
}

export function register(api) {
  for (const definition of TOOL_DEFINITIONS) {
    const handler = TOOL_HANDLERS[definition.name];
    api.registerTool(definition, async (args, context) => {
      try {
        const result = await handler(args ?? {}, context ?? {});
        return toToolResult(result);
      } catch (err) {
        return toToolResult(formatErrorResult(err));
      }
    });
  }
}

export async function handlePanelRequest(action, args, context, deps = {}) {
  const body = args !== null && typeof args === 'object' ? args : {};
  const ctx = context ?? {};
  try {
    if (action === 'bootstrap') {
      const res = await bootstrapPanel(body, ctx, deps);
      return scrubValue({ ...res, human_session: getPublicPanelSession(res.base_url, ctx, deps) });
    }
    if (action === 'inbox') {
      const res = await fetchInbox(body, ctx, deps);
      return scrubValue({ ...res, human_session: getPublicPanelSession(res.base_url, ctx, deps) });
    }
    if (action === 'queue') return scrubValue(await queueDecision(body, ctx, deps));
    if (action === 'decide') return scrubValue(await executePanelDecision(body, ctx, deps));
    if (action === 'gate') return scrubValue(await runGate(body, ctx, deps));
    if (action === 'sign_in') return scrubValue(await panelSignIn(body, ctx, deps));
    if (action === 'sign_out') return scrubValue(await panelSignOut(body, ctx, deps));
    return {
      ok: false,
      error: {
        status: 400,
        code: 'unknown_panel_action',
        message: redactSecrets(`Unknown panel action "${String(action)}".`),
      },
    };
  } catch (err) {
    return formatErrorResult(err);
  }
}
