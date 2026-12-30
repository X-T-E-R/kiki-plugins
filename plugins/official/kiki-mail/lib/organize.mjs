import { coded } from './accounts.mjs';
import { normalizeId } from './identity.mjs';
import { fetchSummaries, hasFlag, summarize } from './imap.mjs';

const BATCH_LIMIT = 50;
const FLAG_ACTIONS = ['markRead', 'markUnread'];
const ACTIONS = [...FLAG_ACTIONS, 'move', 'archive', 'trash', 'createFolder'];
const UID_OPTIONS = { uid: true, silent: true };

export function organizeRequest(args) {
  const { action, dryRun } = args;
  if (!ACTIONS.includes(action)) throw coded('unknown_action', 'Unknown mail organization action.');
  if (typeof dryRun !== 'boolean') throw coded('input_invalid', 'Set dryRun to true to preview, or false to execute with a previewId.');
  if (action === 'createFolder') {
    if (args.uidValidity != null || args.uids != null || args.targetMailbox != null) {
      throw coded('input_invalid', 'Use only mailbox for the new folder path; no message or target fields.');
    }
    return { action, mailbox: mailboxPath(args.mailbox) };
  }
  const mailbox = mailboxPath(args.mailbox);
  const uidValidity = imapId(args.uidValidity, 'uidValidity');
  if (!Array.isArray(args.uids) || args.uids.length < 1 || args.uids.length > BATCH_LIMIT) {
    throw coded('input_invalid', `Supply 1–${BATCH_LIMIT} UIDs from the same folder and UIDVALIDITY.`);
  }
  const uids = args.uids.map((uid) => imapId(uid, 'uid'));
  if (new Set(uids).size !== uids.length) throw coded('input_invalid', 'Each UID must appear only once.');
  let targetMailbox;
  if (action === 'move' || (action === 'archive' && args.targetMailbox != null)) {
    targetMailbox = mailboxPath(args.targetMailbox);
  } else if (args.targetMailbox != null) {
    throw coded('input_invalid', 'targetMailbox applies only to move and archive.');
  }
  return { action, mailbox, uidValidity, uids, targetMailbox };
}

function mailboxPath(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500 || /[\x00-\x1f\x7f]/.test(value)) {
    throw coded('input_invalid', 'Supply an exact IMAP folder path of 1–500 characters.');
  }
  return value;
}

function imapId(value, field) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value) || Number(value) > 4294967295) {
    throw coded('identity_invalid', `${field} must be a decimal IMAP ID from Mailbox results, as a string.`);
  }
  return value;
}

function sameMailbox(left, right) {
  return left === right || (left.toUpperCase() === 'INBOX' && right.toUpperCase() === 'INBOX');
}

function resolveTarget(boxes, account, request, gmail) {
  const { action, mailbox, targetMailbox } = request;
  const role = action === 'trash' ? '\\Trash' : '\\Archive';
  const explicit = targetMailbox ?? account.folders?.[action];
  const selectable = boxes.filter((box) => !hasFlag(box.flags, '\\Noselect') && !hasFlag(box.flags, '\\NonExistent'));
  // ImapFlow also infers special use from folder names. Only explicit server flags count here.
  let candidates = explicit ? selectable.filter((box) => sameMailbox(box.path, explicit))
    : selectable.filter((box) => hasFlag(box.flags, role));
  if (!candidates.length && !explicit && action === 'archive' && gmail && sameMailbox(mailbox, 'INBOX')) {
    candidates = selectable.filter((box) => hasFlag(box.flags, '\\All') || hasFlag(box.flags, '\\AllMail'));
  }
  if (candidates.length !== 1) {
    if (action === 'move') throw coded('folder_not_found', 'The target is not a selectable IMAP folder. Use an exact path from Mailbox folders.');
    const choose = action === 'archive' ? 'Set the account archive mapping or specify targetMailbox.' : 'Set the account trash mapping or use move with an explicit targetMailbox.';
    throw coded(`${action}_folder_unresolved`, `No unique selectable ${action} folder. ${choose}`);
  }
  const [target] = candidates;
  if (action === 'archive') {
    if (['\\Trash', '\\Junk', '\\Spam'].some((flag) => hasFlag(target.flags, flag)) || sameMailbox(target.path, account.folders?.trash ?? '')) {
      throw coded('unsafe_archive_target', 'Archive cannot use a Trash or Junk folder. Choose a different archive destination.');
    }
    if (gmail && (hasFlag(target.flags, '\\All') || hasFlag(target.flags, '\\AllMail')) && !sameMailbox(mailbox, 'INBOX')) {
      throw coded('unsupported', 'Gmail All Mail archives from INBOX only. Re-search INBOX and use its message identities.');
    }
  }
  return target;
}

function supportsMove(client) {
  return client.capabilities.has('MOVE') || client.enabled?.has('IMAP4REV2')
    || (client.capabilities.has('IMAP4rev2') && !client.capabilities.has('IMAP4rev1'));
}

const RECONCILE = 'Check the message in its original folder and the previous destination using Mailbox. For a read/unread change, check its current flags. Do not retry an unknown write.';

export async function organizeImap(client, account, request, signal, preview, writes) {
  const { action, mailbox, uidValidity, uids } = request;
  const dryRun = !preview;
  if (action === 'createFolder') return createFolder(client, mailbox, signal, dryRun);

  const box = await client.mailboxOpen(mailbox, { readOnly: dryRun });
  if (normalizeId(box.uidValidity) !== uidValidity) {
    throw coded('uidvalidity_mismatch', 'This folder’s UIDVALIDITY changed. No messages were changed; search it again.');
  }
  if (!dryRun && box.readOnly) throw coded('mailbox_read_only', 'The server opened the source folder read-only.');
  const listed = await client.list();
  const source = listed.find(({ path }) => sameMailbox(path, box.path));
  if (!source) throw coded('source_folder_not_listed', 'Use the exact source folder path from Mailbox folders.');
  const sourceMailbox = source.path;
  const gmail = client.capabilities.has('X-GM-EXT-1') || account.preset === 'gmail' || account.imapHost === 'imap.gmail.com';
  const changeFlags = FLAG_ACTIONS.includes(action);
  const target = changeFlags ? undefined : resolveTarget(listed, account, request, gmail);
  const targetMailbox = target?.path ?? sourceMailbox;
  if (!changeFlags && sameMailbox(sourceMailbox, targetMailbox)) throw coded('same_mailbox', 'Source and target must be different folders.');
  if (preview && targetMailbox !== preview.targetMailbox) {
    throw coded('preview_changed', 'The destination changed since preview. Preview the batch again.');
  }
  if (target && !supportsMove(client)) throw coded('unsafe_move_unsupported', 'This server does not support native UID MOVE. No mail was changed.');
  const base = { action, dryRun, sourceMailbox, targetMailbox, uidValidity };
  if (dryRun) {
    const messages = await fetchSummaries(client, uids);
    const results = uids.map((uid) => {
      const message = messages.get(uid);
      const item = { sourceMailbox, targetMailbox, uidValidity, uid };
      if (!message) return { ...item, status: 'not_found' };
      const summary = summarize(sourceMailbox, uidValidity, message);
      if (!summary.from && !summary.subject) return { ...item, status: 'failed', code: 'summary_unavailable' };
      return { ...summary, ...item, status: 'ready' };
    });
    return { ok: results.every(({ status }) => status === 'ready'), ...base, results };
  }

  // Reserve all touched identities before the first write. Different preview
  // IDs and actions still share the same source identities.
  const keys = uids.map((uid) => JSON.stringify([account.id, sourceMailbox, uidValidity, uid]));
  for (const [index, key] of keys.entries()) {
    const prior = writes.get(key);
    if (prior?.status === 'in_progress') throw coded('organize_in_progress', `A write for UID ${uids[index]} is in progress. Wait for its result before changing that message.`);
    if (prior) throw coded('organize_outcome_unknown', `A previous ${prior.action} for UID ${uids[index]} has an unknown result (destination: ${prior.targetMailbox}). ${RECONCILE}`);
  }
  for (const key of keys) writes.set(key, { status: 'in_progress' });
  const results = [];
  let stop = false;
  try {
    for (const [index, uid] of uids.entries()) {
      const item = { sourceMailbox, targetMailbox, uidValidity, uid };
      const outcome = stop || signal?.aborted ? { status: 'not_attempted' }
        : await changeMessage(client, action, uid, uidValidity, target, signal);
      results.push({ ...item, ...outcome });
      if (outcome.status === 'unknown') {
        writes.set(keys[index], { status: 'unknown', action, targetMailbox });
        stop = true;
      }
    }
    return { ok: results.every(({ status }) => status === 'succeeded'), ...base, results, automaticRetry: false, ...(stop ? { note: RECONCILE } : {}) };
  } finally {
    for (const key of keys) {
      if (writes.get(key)?.status === 'in_progress') writes.delete(key);
    }
  }
}

async function createFolder(client, mailbox, signal, dryRun) {
  const base = { action: 'createFolder', dryRun, targetMailbox: mailbox };
  const existing = (await client.list()).some((box) => sameMailbox(box.path, mailbox) && !hasFlag(box.flags, '\\NonExistent'));
  if (existing) return { ok: false, ...base, status: 'already_exists' };
  if (dryRun) return { ok: true, ...base, status: 'ready' };
  if (signal?.aborted) throw coded('cancelled', 'The folder operation was cancelled before any changes.');
  try {
    const result = await client.mailboxCreate(mailbox);
    if (result?.created === true) return { ok: true, ...base, targetMailbox: result.path, status: 'succeeded', automaticRetry: false };
    if (result?.created === false) return { ok: false, ...base, status: 'already_exists', automaticRetry: false };
  } catch (error) {
    if (error.responseStatus === 'NO' || error.responseStatus === 'BAD') {
      return { ok: false, ...base, status: 'failed', code: 'create_rejected', automaticRetry: false };
    }
  }
  return { ok: false, ...base, status: 'unknown', code: 'create_unconfirmed', automaticRetry: false };
}

async function changeMessage(client, action, uid, uidValidity, target, signal) {
  const selected = () => normalizeId(client.mailbox?.uidValidity) === uidValidity;
  if (!selected()) return { status: 'not_attempted', code: 'source_changed' };
  // ImapFlow filters additions (not removals) against literal PERMANENTFLAGS
  // before STORE, and returns the same false for a later transport failure.
  const { permanentFlags } = client.mailbox;
  if (action === 'markRead' && permanentFlags && !permanentFlags.has('\\*')) {
    if (!hasFlag(permanentFlags, '\\Seen')) return { status: 'not_attempted', code: 'seen_not_permitted' };
    permanentFlags.add('\\Seen');
  }
  let before;
  try {
    before = await client.fetchOne(uid, { uid: true }, { uid: true });
  } catch {
    return { status: 'not_attempted', code: 'source_check_failed' };
  }
  if (signal?.aborted || !selected()) return { status: 'not_attempted', code: signal?.aborted ? 'cancelled' : 'source_changed' };
  if (normalizeId(before?.uid) !== uid) return { status: 'not_found' };
  if (target && !supportsMove(client)) return { status: 'failed', code: 'safe_move_capability_lost' };

  let destination;
  try {
    if (!target) {
      const seen = action === 'markRead';
      const changed = seen ? await client.messageFlagsAdd(uid, ['\\Seen'], UID_OPTIONS)
        : await client.messageFlagsRemove(uid, ['\\Seen'], UID_OPTIONS);
      if (changed) {
        const current = await client.fetchOne(uid, { uid: true, flags: true }, { uid: true });
        if (selected() && normalizeId(current?.uid) === uid && hasFlag(current.flags, '\\Seen') === seen) return { status: 'succeeded' };
      }
    } else {
      // Bypass ImapFlow's high-level fallback: only issue UID MOVE, using
      // the server's LIST/XLIST path encoded for this connection.
      const response = await client.exec('UID MOVE', [
        { type: 'SEQUENCE', value: uid },
        { type: 'ATOM', value: target.pathAsListed },
      ], { untagged: { OK: async (reply) => { destination = moveIdentity(reply, uid) ?? destination; } } });
      response.next();
      destination = moveIdentity(response.response, uid) ?? destination;
      if (destination) return { status: 'succeeded', ...destination };
      const current = await client.fetchOne(uid, { uid: true }, { uid: true });
      if (selected()) {
        // Absence alone cannot tell a completed move from a concurrent removal.
        return { status: 'unknown', code: current ? 'move_source_still_present' : 'move_source_absent_no_copyuid' };
      }
    }
  } catch {
    // The server may have acted before the connection or tagged response was lost.
  }
  return { status: 'unknown', code: 'operation_unconfirmed', ...destination };
}

function moveIdentity(reply, uid) {
  const [code, validity, source, target] = reply.attributes?.[0]?.section ?? [];
  if (code?.value?.toUpperCase() !== 'COPYUID') return undefined;
  // We move one UID per command, so only a singleton UID set is valid here.
  const singleton = (value) => /^([1-9]\d{0,9})(?::\1)?$/.exec(value)?.[1];
  const targetUid = singleton(target?.value);
  const targetUidValidity = singleton(validity?.value);
  if (singleton(source?.value) === uid && targetUid && targetUidValidity) return { targetUid, targetUidValidity };
}
