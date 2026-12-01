#!/usr/bin/env node
import { evaluatePreToolUse } from './guardrail-engine.mjs';
import { runFailOpenHook } from './hook-io.mjs';
import { evaluateAgentDispatchPreToolUse } from './review-harness.mjs';

runFailOpenHook((payload, env) => {
  const toolName = typeof payload?.tool_name === 'string' ? payload.tool_name : '';
  if (toolName === 'AgentRun' || toolName === 'AgentSend') {
    return evaluateAgentDispatchPreToolUse(payload, env);
  }
  return evaluatePreToolUse(payload, env);
});
