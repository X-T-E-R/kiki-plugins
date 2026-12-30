import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import iconv from 'iconv-lite';
import { mailServiceForTests } from '../entry.mjs';
import { startFixture } from './fixture.mjs';

const USER = 'reader@example.test';
const PASSWORD = 'fixture-password';

function message(uid, from = 'hr@example.test', flags = []) {
  const raw = Buffer.from(`From: ${from}\r\nTo: ${USER}\r\nSubject: Message ${uid}\r\nDate: Sun, 18 Oct 2026 00:00:00 +0000\r\n\r\nBody`);
  return { uid, flags, raw };
}

async function fixture(t, { boxes = {}, inbox = [message(1), message(2), message(3)], folders, sendOnly = false, ...spec } = {}) {
  const fx = await startFixture({ ...spec, users: [{ user: USER, password: PASSWORD, mailboxes: {
    INBOX: { uidValidity: 7, messages: inbox }, ...boxes,
  } }] });
  t.after(() => fx.close());
  const account = {
    id: 'reader', user: USER, from: USER, auth: 'password',
    imapHost: '127.0.0.1', imapPort: fx.imapPort, imapSecure: false,
    smtpHost: '127.0.0.1', smtpPort: fx.smtpPort, smtpSecure: false, allowInsecureAuth: true,
    ...(folders ? { folders } : {}), sendOnly,
  };
  const archive = { id: 'oa', preset: 'open-archiver', baseUrl: 'https://archive.example.test' };
  const settings = { accounts: JSON.stringify([account, archive]), credentials: JSON.stringify({ reader: { password: PASSWORD } }) };
  const service = mailServiceForTests({ archiveFetch() { assert.fail('no archive request allowed'); } });
  const call = async (name, args) => JSON.parse((await service.tool(name, { accountId: account.id, ...args }, { settings })).output);
  const organize = (args) => call('MailOrganize', args);
  const batch = { mailbox: 'INBOX', uidValidity: '7', uids: ['1', '2'] };
  const preview = (args) => organize({ ...batch, ...args, dryRun: true });
  const execute = (previewId, args) => organize({ ...batch, ...args, dryRun: false, previewId });
  return { fx, boxes: fx.state.users.get(USER).mailboxes, organize, preview, execute, call };
}

const target = (uidValidity, ...flags) => ({ uidValidity, flags, messages: [] });

function expectReady(preview, uids, destination) {
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.ok(preview.previewId);
  assert.deepEqual(preview.results.map(({ uid, status, targetMailbox }) => [uid, status, targetMailbox]), uids.map((uid) => [uid, 'ready', destination]));
}

test('direct IMAP preview gates flag changes, COPYUID moves, and folder creation', { timeout: 15000 }, async (t) => {
  const { fx, boxes, organize, preview, execute } = await fixture(t, { imapCapabilities: ['MOVE', 'UIDPLUS'], boxes: { Project: target(22) } });
  const read = { action: 'markRead' };
  assert.equal((await execute(undefined, read)).code, 'preview_required');
  const ready = await preview(read);
  expectReady(ready, ['1', '2'], 'INBOX');
  assert.equal(ready.results[0].subject, 'Message 1');
  assert.deepEqual(fx.state.imapWrites, []);
  assert.equal((await execute(ready.previewId, { ...read, uids: ['3'] })).code, 'preview_required');
  const writes = await Promise.all([execute(ready.previewId, read), execute(ready.previewId, read)]);
  assert.equal(writes.filter(({ ok }) => ok).length, 1);
  assert.equal(writes.find(({ ok }) => !ok).code, 'preview_required');
  assert.deepEqual(boxes.get('INBOX').messages.map(({ flags }) => flags.has('\\Seen')), [true, true, false]);
  const unread = { action: 'markUnread', uids: ['2'] };
  assert.equal((await execute((await preview(unread)).previewId, unread)).ok, true);
  assert.equal(boxes.get('INBOX').messages[1].flags.has('\\Seen'), false);

  const move = { action: 'move', targetMailbox: 'Project' };
  const beforeMove = await preview(move);
  expectReady(beforeMove, ['1', '2'], 'Project');
  const moved = await execute(beforeMove.previewId, move);
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.deepEqual(moved.results.map(({ sourceMailbox, targetMailbox, targetUidValidity, targetUid }) => [sourceMailbox, targetMailbox, targetUidValidity, targetUid]), [
    ['INBOX', 'Project', '22', '1'], ['INBOX', 'Project', '22', '2'],
  ]);
  const undo = { action: 'move', mailbox: 'Project', uidValidity: moved.results[0].targetUidValidity, uids: [moved.results[0].targetUid], targetMailbox: 'INBOX' };
  assert.equal((await execute((await preview(undo)).previewId, undo)).ok, true);
  assert.deepEqual(boxes.get('INBOX').messages.map(({ uid }) => uid), [3, 4]);

  const create = { action: 'createFolder', mailbox: 'Project/2026' };
  const newFolder = await organize({ ...create, dryRun: true });
  assert.equal(newFolder.status, 'ready');
  assert.equal(boxes.has(create.mailbox), false);
  const created = await organize({ ...create, dryRun: false, previewId: newFolder.previewId });
  assert.equal(created.status, 'succeeded');
  assert.equal(boxes.has(create.mailbox), true);
  assert.equal((await organize({ ...create, dryRun: true })).status, 'already_exists');
});

test('Seen verification ignores case in both directions and distinguishes missing from empty FLAGS', { timeout: 15000 }, async (t) => {
  const { fx, boxes, call, preview, execute } = await fixture(t, {
    uppercaseFlags: true, ignoreStoreUid: 2,
    inbox: [message(1), message(2, USER, ['\\Seen']), { ...message(3), omitFlags: true }],
  });
  const change = async (action, uid) => {
    const args = { action, uids: [uid] };
    return (await execute((await preview(args)).previewId, args)).results[0].status;
  };
  assert.equal(await change('markRead', '1'), 'succeeded');
  assert.equal(await change('markUnread', '1'), 'succeeded');
  assert.equal(await change('markUnread', '2'), 'unknown');
  assert.equal(await change('markUnread', '3'), 'unknown');
  assert.deepEqual(fx.state.imapWrites.map(([, uid]) => uid), ['1', '1', '2', '3']);
  assert.ok(boxes.get('INBOX').messages[1].flags.has('\\Seen'));
  const page = await call('Mailbox', { action: 'search' });
  assert.deepEqual(page.messages.map(({ flags }) => flags), [undefined, ['\\SEEN'], []]);
});

test('split FETCH rows retain envelope and flags in either order for sender searches and previews', { timeout: 15000 }, async (t) => {
  const inbox = Array.from({ length: 7 }, (_, i) => message(i + 1, 'HR <hr@example.test>', ['\\Seen']));
  inbox[2].splitFlags = 'before';
  inbox[3].splitFlags = 'after';
  const { call, preview, boxes } = await fixture(t, { inbox, ignoreFrom: true });
  const page = await call('Mailbox', { action: 'search', from: 'hr@example.test' });
  assert.deepEqual(page.messages.map(({ uid }) => uid), ['7', '6', '5', '4', '3', '2', '1']);
  assert.equal(page.nextCursor, null);
  assert.equal(page.scanIncomplete, false);
  const args = { action: 'markUnread', uids: ['4', '3'] };
  const ready = await preview(args);
  expectReady(ready, args.uids, 'INBOX');
  for (const item of [...page.messages, ...ready.results]) {
    assert.equal(item.from, 'HR <hr@example.test>');
    assert.equal(item.subject, `Message ${item.uid}`);
    assert.deepEqual(item.flags, ['\\Seen']);
  }
  const read = await call('Mailbox', { action: 'read', mailbox: 'INBOX', uidValidity: '7', uid: '4' });
  assert.equal(read.subject, 'Message 4');
  assert.equal(read.text, 'Body\n');
  boxes.get('INBOX').messages[3].omitEnvelope = true;
  const incomplete = await preview(args);
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.previewId, undefined);
  assert.equal(incomplete.results[0].code, 'summary_unavailable');
});

test('a local PERMANENTFLAGS refusal sends no STORE and leaves the same UID movable', { timeout: 15000 }, async (t) => {
  const { fx, boxes, preview, execute } = await fixture(t, {
    permanentFlags: ['\\Flagged'], imapCapabilities: ['MOVE', 'UIDPLUS'], boxes: { Project: target(22) },
  });
  const read = { action: 'markRead' };
  const refused = await execute((await preview(read)).previewId, read);
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.results.map(({ status }) => status), ['not_attempted', 'not_attempted']);
  assert.deepEqual(fx.state.imapWrites, []);
  const move = { action: 'move', uids: ['1'], targetMailbox: 'Project' };
  const moved = await execute((await preview(move)).previewId, move);
  assert.equal(moved.results[0].status, 'succeeded');
  assert.deepEqual(fx.state.imapWrites, [['UID MOVE', '1', 'Project']]);
  assert.equal(boxes.get('Project').messages.length, 1);
});

test('mixed-case PERMANENTFLAGS allows Seen; a disconnect after STORE still blocks retries', { timeout: 15000 }, async (t) => {
  const { fx, boxes, preview, execute } = await fixture(t, { permanentFlags: ['\\sEeN'], dropAfterStoreUid: 2 });
  const read = { action: 'markRead', uids: ['1', '2', '3'] };
  const result = await execute((await preview(read)).previewId, read);
  assert.deepEqual(result.results.map(({ status }) => status), ['succeeded', 'unknown', 'not_attempted']);
  assert.deepEqual(boxes.get('INBOX').messages.map(({ flags }) => flags.has('\\Seen')), [true, true, false]);
  const retry = { action: 'markUnread', uids: ['2'] };
  assert.equal((await execute((await preview(retry)).previewId, retry)).code, 'organize_outcome_unknown');
  assert.deepEqual(fx.state.imapWrites.map(([command, uid]) => [command, uid]), [['UID STORE', '1'], ['UID STORE', '2']]);
});

test('a malformed Date does not hide the message or abort a batch preview', { timeout: 15000 }, async (t) => {
  const bad = message(2);
  bad.raw = Buffer.from(bad.raw.toString().replace(/Date: .+/, 'Date: bogus'));
  const { call, preview } = await fixture(t, { inbox: [message(1), bad] });
  const page = await call('Mailbox', { action: 'search' });
  assert.equal(page.ok, true, JSON.stringify(page));
  const ready = await preview({ action: 'markRead' });
  expectReady(ready, ['1', '2'], 'INBOX');
  for (const items of [page.messages, ready.results]) {
    const item = items.find(({ uid }) => uid === '2');
    assert.equal(item.from, 'hr@example.test');
    assert.equal(item.subject, 'Message 2');
    assert.equal(item.date, undefined);
    assert.equal(items.find(({ uid }) => uid === '1').date, '2026-10-18T00:00:00.000Z');
  }
});

test('UIDVALIDITY changes reject the entire batch before a write; malformed and oversized batches are refused', { timeout: 15000 }, async (t) => {
  const { fx, boxes, preview, execute } = await fixture(t);
  const read = { action: 'markRead' };
  const ready = await preview(read);
  expectReady(ready, ['1', '2'], 'INBOX');
  boxes.get('INBOX').uidValidity = 8;
  assert.equal((await execute(ready.previewId, read)).code, 'uidvalidity_mismatch');
  assert.equal((await preview(read)).code, 'uidvalidity_mismatch');
  assert.equal((await preview({ ...read, uids: ['1:*'] })).code, 'identity_invalid');
  assert.equal((await preview({ ...read, uids: Array.from({ length: 51 }, (_, index) => String(index + 1)) })).code, 'input_invalid');
  assert.deepEqual(fx.state.imapWrites, []);
});

test('different preview IDs and actions cannot write an in-flight or unknown source UID', { timeout: 15000 }, async (t) => {
  const { fx, boxes, preview, execute } = await fixture(t, {
    imapCapabilities: ['MOVE'], boxes: { Project: target(22) }, holdMoveUid: 2, dropAfterMoveUid: 2,
  });
  const move = { action: 'move', targetMailbox: 'Project', uids: ['1', '2', '3'] };
  const ready = await preview(move);
  expectReady(ready, move.uids, 'Project');
  const other = { action: 'markRead', mailbox: 'inbox', uids: ['2'] };
  const whileBusy = await preview(other);
  const afterUnknown = await preview(other);
  const moving = execute(ready.previewId, move);
  for (let i = 0; i < 100 && !fx.state.held.length; i++) await delay(20);
  assert.equal(fx.state.held.length, 1);
  try {
    assert.equal((await execute(whileBusy.previewId, other)).code, 'organize_in_progress');
  } finally {
    fx.releaseHold();
  }
  const result = await moving;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.automaticRetry, false);
  assert.deepEqual(result.results.map(({ uid, status }) => [uid, status]), [['1', 'succeeded'], ['2', 'unknown'], ['3', 'not_attempted']]);
  assert.equal(result.results[0].targetUid, '1');
  assert.equal(result.results[1].targetUid, undefined);
  assert.deepEqual(boxes.get('INBOX').messages.map(({ uid }) => uid), [3]);
  assert.equal(boxes.get('Project').messages.length, 2);
  assert.equal((await execute(ready.previewId, move)).code, 'preview_required');
  const blocked = await execute(afterUnknown.previewId, other);
  assert.equal(blocked.code, 'organize_outcome_unknown');
  assert.match(blocked.message, /Project.*Mailbox/);
  assert.deepEqual(fx.state.imapWrites, [['UID MOVE', '1', 'Project'], ['UID MOVE', '2', 'Project']]);
  const untouched = { action: 'markRead', uids: ['3'] };
  assert.equal((await execute((await preview(untouched)).previewId, untouched)).ok, true);
});

test('archive/trash require configured or explicitly advertised folders; no MOVE means no writes', { timeout: 15000 }, async (t) => {
  const { fx, preview } = await fixture(t, { boxes: { Archive: target(12), Trash: target(13) } });
  assert.equal((await preview({ action: 'archive' })).code, 'archive_folder_unresolved');
  assert.equal((await preview({ action: 'trash' })).code, 'trash_folder_unresolved');
  assert.equal((await preview({ action: 'move', targetMailbox: 'Trash' })).code, 'unsafe_move_unsupported');
  assert.deepEqual(fx.state.imapWrites, []);
});

test('UIDPLUS alone does not permit move, archive or trash', { timeout: 15000 }, async (t) => {
  const { fx, boxes, preview } = await fixture(t, {
    imapCapabilities: ['UIDPLUS'], inbox: [message(1), message(2, 'hr@example.test', ['\\Deleted'])],
    boxes: { Archive: target(13, '\\Archive'), Waste: target(14, '\\Trash') },
  });
  for (const args of [{ action: 'move', targetMailbox: 'Archive' }, { action: 'archive' }, { action: 'trash' }]) {
    assert.equal((await preview(args)).code, 'unsafe_move_unsupported');
  }
  assert.deepEqual(fx.state.imapWrites, []);
  assert.deepEqual(boxes.get('INBOX').messages.map(({ uid }) => uid), [1, 2]);
  assert.equal(boxes.get('INBOX').messages[1].flags.has('\\Deleted'), true);
});

test('archive rejects Trash and Junk roles at preview and rechecks the same path at execution', { timeout: 15000 }, async (t) => {
  const { fx, boxes, preview, execute } = await fixture(t, {
    imapCapabilities: ['MOVE'], folders: { archive: 'Projects', trash: 'Bin' },
    boxes: { Projects: target(42), Archive: target(13, '\\Archive'), Waste: target(14, '\\Trash'), Bin: target(15), Junk: target(16, '\\Junk') },
  });
  const archive = { action: 'archive', uids: ['1'] };
  for (const targetMailbox of ['Waste', 'Junk', 'Bin']) {
    assert.equal((await preview({ ...archive, targetMailbox })).code, 'unsafe_archive_target');
  }
  const ready = await preview(archive);
  expectReady(ready, ['1'], 'Projects');
  boxes.get('Projects').flags.push('\\Trash');
  assert.equal((await execute(ready.previewId, archive)).code, 'unsafe_archive_target');
  assert.deepEqual(fx.state.imapWrites, []);
  const trash = { action: 'trash', uids: ['2'] };
  const beforeTrash = await preview(trash);
  expectReady(beforeTrash, ['2'], 'Bin');
  assert.equal((await execute(beforeTrash.previewId, trash)).ok, true);
  assert.deepEqual(fx.state.imapWrites, [['UID MOVE', '2', 'Bin']]);
});

test('a UID moved by another client after preview is not reported as a successful write', { timeout: 15000 }, async (t) => {
  const { fx, boxes, preview, execute } = await fixture(t, {
    imapCapabilities: ['MOVE'], boxes: { Project: target(22), Other: target(23) },
  });
  const move = { action: 'move', targetMailbox: 'Project' };
  const ready = await preview(move);
  const [removed] = boxes.get('INBOX').messages.splice(0, 1);
  boxes.get('Other').messages.push(removed);
  const result = await execute(ready.previewId, move);
  assert.deepEqual(result.results.map(({ status }) => status), ['not_found', 'succeeded']);
  assert.deepEqual(fx.state.imapWrites, [['UID MOVE', '2', 'Project']]);
});

test('an acknowledged MOVE or STORE without per-UID evidence is never called successful', { timeout: 15000 }, async (t) => {
  const { fx, boxes, preview, execute } = await fixture(t, {
    imapCapabilities: ['MOVE'], boxes: { Project: target(22) }, ignoreMoveUid: 1, omitCopyUid: true, ignoreStoreUid: 3,
  });
  const tryOne = async (args) => (await execute((await preview(args)).previewId, args)).results[0];
  const move = { action: 'move', targetMailbox: 'Project', uids: ['1'] };
  const stillPresent = await tryOne(move);
  assert.equal(stillPresent.status, 'unknown');
  assert.equal(stillPresent.code, 'move_source_still_present');
  assert.equal((await execute((await preview(move)).previewId, move)).code, 'organize_outcome_unknown');
  const absent = await tryOne({ ...move, uids: ['2'] });
  assert.equal(absent.status, 'unknown');
  assert.equal(absent.code, 'move_source_absent_no_copyuid');
  assert.equal(boxes.get('Project').messages.length, 1);
  const flags = await tryOne({ action: 'markRead', uids: ['3'] });
  assert.equal(flags.status, 'unknown');
  assert.equal(boxes.get('INBOX').messages.find(({ uid }) => uid === 3).flags.has('\\Seen'), false);
  assert.deepEqual(fx.state.imapWrites.map(([command, uid]) => [command, uid]), [['UID MOVE', '1'], ['UID MOVE', '2'], ['UID STORE', '3']]);
});

test('Gmail archive uses server-advertised All Mail only from INBOX, via native MOVE', { timeout: 15000 }, async (t) => {
  const { fx, preview, execute } = await fixture(t, {
    imapCapabilities: ['X-GM-EXT-1', 'MOVE'],
    boxes: { 'All messages': target(16, '\\All'), Other: { uidValidity: 50, messages: [message(2)] } },
  });
  const archive = { action: 'archive' };
  const ready = await preview(archive);
  expectReady(ready, ['1', '2'], 'All messages');
  assert.equal((await preview({ ...archive, mailbox: 'Other', uidValidity: '50', uids: ['2'], targetMailbox: 'All messages' })).code, 'unsupported');
  const moved = await execute(ready.previewId, archive);
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const restore = { action: 'move', mailbox: 'All messages', uidValidity: moved.results[0].targetUidValidity, uids: [moved.results[0].targetUid], targetMailbox: 'INBOX' };
  assert.equal((await execute((await preview(restore)).previewId, restore)).ok, true);
  assert.deepEqual(fx.state.imapWrites, [['UID MOVE', '1', 'All messages'], ['UID MOVE', '2', 'All messages'], ['UID MOVE', '1', 'INBOX']]);
});

test('Open Archiver and send-only accounts are rejected before opening an IMAP connection', async (t) => {
  const { fx, organize } = await fixture(t, { sendOnly: true });
  for (const accountId of ['reader', 'oa']) {
    for (const dryRun of [true, false]) {
      const result = await organize({ action: 'createFolder', accountId, mailbox: 'Projects', dryRun });
      assert.equal(result.code, 'unsupported');
    }
  }
  assert.equal(fx.state.imapAccepts, 0);
});

test('direct sender filter checks From before pagination when UID SEARCH FROM returns every candidate', { timeout: 15000 }, async (t) => {
  const inbox = Array.from({ length: 103 }, (_, index) => message(index + 1, 'other@example.test'));
  inbox[0] = message(1, 'hr@example.test');
  inbox[1] = message(2, 'HR <HR@example.test>');
  inbox[102] = message(103, 'Fake HR <not-hr@example.test>');
  const { call } = await fixture(t, { inbox, ignoreFrom: true });
  const search = { action: 'search', from: 'hr@example.test', limit: 1 };
  const first = await call('Mailbox', search);
  assert.deepEqual(first.messages.map(({ uid }) => uid), ['2']);
  assert.equal(first.nextCursor, '2');
  const next = await call('Mailbox', { ...search, cursor: first.nextCursor });
  assert.deepEqual(next.messages.map(({ uid }) => uid), ['1']);
  assert.equal(next.nextCursor, null);
});

test('XLIST and modified UTF-7 preserve exact Chinese and space-containing hierarchy paths', { timeout: 15000 }, async (t) => {
  const chinese = '01.通知/项目资料';
  const spaced = 'Team/Team - Notes';
  const { fx, call, preview, execute } = await fixture(t, {
    imapCapabilities: ['MOVE', 'XLIST'], boxes: { [chinese]: target(22, '\\Archive'), [spaced]: target(23) },
  });
  const folders = await call('Mailbox', { action: 'folders' });
  assert.deepEqual(folders.mailboxes.map(({ path }) => path).sort(), [chinese, 'INBOX', spaced]);
  const archive = { action: 'archive', uids: ['1'] };
  const first = await preview(archive);
  expectReady(first, ['1'], chinese);
  const result = await execute(first.previewId, archive);
  assert.equal(result.ok, true, JSON.stringify(result));
  const move = { action: 'move', mailbox: chinese, uidValidity: '22', uids: ['1'], targetMailbox: spaced };
  const second = await preview(move);
  expectReady(second, ['1'], spaced);
  assert.equal((await execute(second.previewId, move)).ok, true);
  assert.deepEqual(fx.state.imapWrites, [['UID MOVE', '1', iconv.encode(chinese, 'utf-7-imap').toString('ascii')], ['UID MOVE', '1', spaced]]);
});

test('From scan can return an empty incomplete page and resume without skipping matches', { timeout: 15000 }, async (t) => {
  const inbox = Array.from({ length: 503 }, (_, index) => message(index + 1, index === 2 ? 'hr@example.test' : 'other@example.test'));
  const { call } = await fixture(t, { inbox, ignoreFrom: true });
  const search = { action: 'search', from: 'hr@example.test' };
  const first = await call('Mailbox', search);
  assert.deepEqual(first.messages, []);
  assert.equal(first.nextCursor, '4');
  assert.equal(first.scanIncomplete, true);
  const next = await call('Mailbox', { ...search, cursor: first.nextCursor });
  assert.deepEqual(next.messages.map(({ uid }) => uid), ['3']);
  assert.equal(next.nextCursor, null);
  assert.equal(next.scanIncomplete, false);
});

test('slow From scan advances the cursor and retains matches on either side of the batch boundary', { timeout: 20000 }, async (t) => {
  const matching = [1730, 1729, 1727];
  const inbox = Array.from({ length: 153 }, (_, index) => {
    const uid = index + 1727;
    return message(uid, matching.includes(uid) ? 'notice@example.org' : 'other@example.test');
  });
  const { call } = await fixture(t, { inbox, ignoreFrom: true, fetchDelayMs: 2100 });
  const search = { action: 'search', from: 'example.org', limit: 50 };
  let cursor = '1880';
  const returned = [];
  for (let index = 0; cursor && index < 4; index++) {
    const page = await call('Mailbox', { ...search, cursor });
    assert.equal(page.ok, true, JSON.stringify(page));
    if (index === 0) assert.equal(page.scanIncomplete, true);
    if (page.nextCursor) assert.ok(Number(page.nextCursor) < Number(cursor), `cursor did not advance: ${cursor} -> ${page.nextCursor}`);
    returned.push(...page.messages.map(({ uid }) => Number(uid)));
    cursor = page.nextCursor;
  }
  assert.equal(cursor, null);
  assert.deepEqual(returned, matching);
});

test('BADCHARSET is an explicit IMAP search error, not an empty page', { timeout: 10000 }, async (t) => {
  const { call } = await fixture(t, { rejectSearch: true });
  const result = await call('Mailbox', { action: 'search', from: '招聘' });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'imap_search_rejected');
  assert.equal(result.messages, undefined);
});
