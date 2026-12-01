#!/usr/bin/env node
import { runFailOpenHook } from './hook-io.mjs';
import { evaluateRootStop } from './review-harness.mjs';

runFailOpenHook(evaluateRootStop);
