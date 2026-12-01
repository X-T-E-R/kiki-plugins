#!/usr/bin/env node
import { runFailOpenHook } from './hook-io.mjs';
import { evaluateSubagentStop } from './review-harness.mjs';

runFailOpenHook(evaluateSubagentStop);
