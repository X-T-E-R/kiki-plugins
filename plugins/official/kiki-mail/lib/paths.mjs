import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { mkdir, open, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { coded } from './accounts.mjs';

export function assertInside(root, target) {
  const base = path.resolve(root);
  const file = path.resolve(target);
  const relative = path.relative(base, file);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) throw coded('path_rejected', 'That path is outside the mail data directory.');
  return file;
}

export function safeSegment(value, fallback = 'item') {
  const cleaned = String(value ?? '').replace(/[^A-Za-z0-9._@-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  return cleaned || fallback;
}

export function storageKey(value, fallback = 'item') {
  const raw = String(value ?? '').normalize('NFC');
  const slug = raw.replace(/[^A-Za-z0-9._@-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 20);
  return `${slug || fallback}-${digest}`;
}

export async function writeInside(root, parts, bytes) {
  const directory = parts.slice(0, -1).reduce((current, part) => path.join(current, safeSegment(part)), path.resolve(root));
  const target = assertInside(root, path.join(directory, safeSegment(parts.at(-1), 'file')));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
  return target;
}

function isInsideRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function resolveAllowedRoots(context) {
  const rawRoots = [context?.workspaceRoot, context?.dataDir, ...(context?.approvedPaths ?? [])]
    .filter((item) => typeof item === 'string' && item);
  const resolved = [];
  for (const root of rawRoots) {
    try {
      resolved.push(await realpath(path.resolve(root)));
    } catch {
      // Skip roots that do not currently exist on disk.
    }
  }
  return resolved;
}

export async function allowedAttachment(file, context) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw coded('path_rejected', 'Attachment paths must be absolute.');
  let target;
  try {
    target = await realpath(path.resolve(file));
  } catch {
    throw coded('path_rejected', 'Attachment file does not exist or cannot be resolved.');
  }
  const roots = await resolveAllowedRoots(context);
  if (!roots.some((root) => isInsideRoot(root, target))) {
    throw coded('path_rejected', 'Attachments must stay inside the workspace, an approved path, or this plugin\'s data directory.');
  }
  let info;
  try {
    info = await stat(target);
  } catch {
    throw coded('path_rejected', 'Attachment file cannot be inspected.');
  }
  if (!info.isFile()) throw coded('path_rejected', 'Attachments must be regular files.');
  return target;
}

export async function readAllowedAttachment(file, context) {
  const target = await allowedAttachment(file, context);
  let expected;
  try {
    expected = await stat(target, { bigint: true });
  } catch {
    throw coded('path_rejected', 'Attachment file cannot be inspected.');
  }
  if (!expected.isFile()) throw coded('path_rejected', 'Attachments must be regular files.');
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(target, flags);
  } catch {
    throw coded('path_rejected', 'Attachment file cannot be opened safely.');
  }
  try {
    const actual = await handle.stat({ bigint: true });
    if (!actual.isFile()) throw coded('path_rejected', 'Attachments must be regular files.');
    if (expected.dev !== 0n && expected.ino !== 0n && (actual.dev !== expected.dev || actual.ino !== expected.ino)) {
      throw coded('path_rejected', 'Attachment target changed during read.');
    }
    const content = await handle.readFile();
    return { path: target, filename: path.basename(target), content };
  } finally {
    await handle.close();
  }
}
