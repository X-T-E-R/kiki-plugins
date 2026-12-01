#!/usr/bin/env node
import { runFailOpenHook } from './hook-io.mjs';
import { evaluateSubagentStart } from './review-harness.mjs';

runFailOpenHook(evaluateSubagentStart);
