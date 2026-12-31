// Adapted from magpie-harness-quota/lib/magpie.mjs. Short, read-only commands only.

import { execFile as nodeExecFile } from 'node:child_process';
import path from 'node:path';

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

export function resolveMagpieExecutable(settings) {
  const configured = settings?.magpiePath?.trim();
  if (!configured) return process.platform === 'win32' ? 'magpie.exe' : 'magpie';
  if (!path.isAbsolute(configured) || /[\0\r\n]/.test(configured)) {
    throw new Error('magpiePath must be an absolute path on the Kiki server, or omitted to use magpie on PATH.');
  }
  return configured;
}

export function defaultExecCommand(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    nodeExecFile(executable, args, {
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT_BYTES,
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: options.signal,
      env: options.env,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        const wrapped = new Error('Magpie CLI command failed', { cause: error });
        wrapped.code = error.code;
        reject(wrapped);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}
