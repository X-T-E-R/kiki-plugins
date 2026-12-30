import { coded } from './accounts.mjs';
import { normalizeId } from './identity.mjs';
import { ImapFlow } from './runtime.mjs';
import { connectionAccount } from './custom.mjs';

const FROM_SCAN_LIMIT = 500;
const FROM_SCAN_MS = 6_000;
const FROM_SCAN_CHUNK = 50;

export async function withImap(account, auth, options, fn) {
  account = connectionAccount(account);
  const client = (options.createClient ?? defaultClient)(account, auth);
  let lastError;
  const onError = (err) => {
    lastError ??= err;
  };
  client.on?.('error', onError);
  let settled = false;
  const fail = () => {
    if (!settled) {
      try { void client.close(); } catch {}
    }
  };
  options.signal?.addEventListener('abort', fail, { once: true });
  try {
    if (options.signal?.aborted) throw coded('cancelled', 'The mail connection was cancelled.');
    await client.connect();
    if (!account.allowInsecureAuth && client.secureConnection !== true) {
      throw coded('tls_required', 'The IMAP server did not negotiate TLS. The password was not left on a clear connection.');
    }
    const result = await fn(client);
    // A write callback reports the outcome of each command, including a dropped connection.
    if (lastError && !options.reportWriteOutcomes) throw lastError;
    return result;
  } catch (error) {
    const cause = error ?? lastError;
    if (options.signal?.aborted) throw coded('cancelled', 'The mail connection was cancelled.');
    if (cause?.code === 'tls_required' || cause?.code === 'cancelled') throw cause;
    if (cause?.tlsFailed) throw coded('tls_required', 'The IMAP server did not offer STARTTLS. Login was not attempted.');
    if (cause?.authenticationFailed) throw coded('auth_failed', 'IMAP authentication failed.');
    const closed = /closed|socket|ECONN|timeout|ETIMED?OUT|EPIPE|EHOSTUNREACH|ENETUNREACH|NoConnection/i.test(`${cause?.code ?? ''} ${cause?.message ?? ''}`);
    if (closed) throw coded('disconnected', 'The IMAP server closed the connection.');
    throw cause;
  } finally {
    settled = true;
    options.signal?.removeEventListener('abort', fail);
    await client.logout().catch(() => Promise.resolve().then(() => client.close()).catch(() => {}));
    (client.off ?? client.removeListener)?.call(client, 'error', onError);
  }
}

function defaultClient(account, auth) {
  return new ImapFlow({
    host: account.imapHost,
    port: account.imapPort,
    secure: account.imapSecure,
    doSTARTTLS: account.imapSecure || account.allowInsecureAuth ? false : true,
    auth: auth.accessToken ? { user: auth.user, accessToken: auth.accessToken } : { user: auth.user, pass: auth.pass },
    logger: false,
    emitLogs: false,
    disableAutoIdle: true,
    connectionTimeout: account.timeoutMs,
    greetingTimeout: account.timeoutMs,
    socketTimeout: Math.max(account.timeoutMs, 30_000),
    tls: account.imapSecure ? { servername: account.imapHost } : undefined,
    clientInfo: { name: 'kiki-mail', version: '0.2.0', vendor: 'Kiki', ...account.imapId },
  });
}

export function hasFlag(flags, flag) {
  return flags && [...flags].some((value) => value.toLowerCase() === flag.toLowerCase());
}

export async function listMailboxes(client) {
  const boxes = await client.list();
  return boxes
    .filter((box) => !hasFlag(box.flags, '\\Noselect'))
    .map((box) => ({
      path: box.path,
      name: box.name || box.path,
      delimiter: box.delimiter || '/',
      specialUse: box.specialUse || undefined,
    }));
}

export async function searchPage(client, mailbox, query, page) {
  const box = await client.mailboxOpen(mailbox, { readOnly: true });
  const uidValidity = normalizeId(box.uidValidity);
  const criteria = compileCriteria(query);
  const found = await client.search(criteria, { uid: true });
  if (!Array.isArray(found)) {
    if (client.usable === false) throw coded('disconnected', 'The IMAP connection closed before the search completed.');
    throw coded('imap_search_rejected', 'The IMAP server rejected the search. Try simpler terms or a character set it supports; this is not an empty result.');
  }
  const uids = found.map((uid) => normalizeId(uid));
  uids.sort((left, right) => compareUid(right, left));
  const cursor = page.cursor ? normalizeId(page.cursor) : '';
  const filtered = cursor ? uids.filter((uid) => compareUid(uid, cursor) < 0) : uids;
  const { limit } = page;
  if (!query.from) {
    const slice = filtered.slice(0, limit);
    const items = await fetchSummaries(client, slice);
    return {
      mailbox,
      uidValidity,
      messages: [...items.values()].map((item) => summarize(mailbox, uidValidity, item)),
      nextCursor: filtered.length > limit ? slice.at(-1) : null,
    };
  }

  const pageResult = await scanFrom(client, filtered, query.from.toLowerCase(), limit);
  return { ...pageResult, mailbox, uidValidity, messages: pageResult.messages.map((item) => summarize(mailbox, uidValidity, item)) };
}

async function scanFrom(client, candidates, sender, limit) {
  const exactAddress = /^[^\s<>@]+@[^\s<>@]+$/.test(sender);
  const messages = [];
  const scanLimit = Math.min(candidates.length, FROM_SCAN_LIMIT);
  const deadline = performance.now() + FROM_SCAN_MS;
  let scanned = 0;
  while (scanned < scanLimit) {
    const chunk = candidates.slice(scanned, Math.min(scanLimit, scanned + FROM_SCAN_CHUNK));
    const items = await fetchSummaries(client, chunk);
    scanned += chunk.length;
    for (const item of items.values()) {
      const matches = item.envelope?.from?.some(({ address, name }) => exactAddress
        ? address?.toLowerCase() === sender
        : address?.toLowerCase().includes(sender) || name?.toLowerCase().includes(sender));
      if (!matches) continue;
      if (messages.length === limit) return { messages, nextCursor: normalizeId(messages.at(-1).uid), scanIncomplete: false };
      messages.push(item);
    }
    // Stop between complete FETCH batches, never in the middle of one. An
    // incomplete page always advances past checked candidates, even if empty.
    if (performance.now() >= deadline) break;
  }
  if (scanned === candidates.length) return { messages, nextCursor: null, scanIncomplete: false };
  return { messages, nextCursor: candidates[scanned - 1], scanIncomplete: true };
}

export async function readSource(client, mailbox, identity) {
  const box = await client.mailboxOpen(mailbox);
  const uidValidity = normalizeId(box.uidValidity);
  if (identity.uidValidity !== uidValidity) {
    throw coded('uidvalidity_mismatch', 'This folder\'s UIDVALIDITY changed. The old message id no longer refers to the same message.');
  }
  const item = await client.fetchOne(identity.uid, { uid: true, source: true }, { uid: true });
  if (normalizeId(item?.uid) !== identity.uid || !item.source) throw coded('not_found', 'That message is not in this account and folder.');
  return { uidValidity, raw: Buffer.from(item.source) };
}

export function compileCriteria(query = {}) {
  const criteria = {};
  if (query.unseen === true) criteria.seen = false;
  if (query.from) criteria.from = query.from;
  if (query.since) criteria.since = query.since instanceof Date ? query.since : new Date(`${query.since}T00:00:00Z`);
  if (query.text) criteria.body = query.text;
  return criteria;
}

export async function fetchSummaries(client, uids) {
  const items = new Map();
  if (!uids.length) return items;
  const range = uids.slice().sort(compareUid).join(',');
  const requested = new Set(uids);
  for await (const item of client.fetch(range, { uid: true, flags: true, envelope: true, size: true, internalDate: true }, { uid: true })) {
    const uid = normalizeId(item.uid);
    // Like ImapFlow's fetchOne, merge fields from split responses, keeping the latest FLAGS.
    if (requested.has(uid)) items.set(uid, Object.assign(items.get(uid) ?? {}, item));
  }
  return new Map(uids.filter((uid) => items.has(uid)).map((uid) => [uid, items.get(uid)]));
}

export function summarize(mailbox, uidValidity, item) {
  const envelope = item.envelope ?? {};
  return {
    mailbox,
    uidValidity,
    uid: normalizeId(item.uid),
    subject: envelope.subject || '',
    from: joinAddresses(envelope.from),
    to: joinAddresses(envelope.to),
    date: envelope.date instanceof Date ? envelope.date.toJSON() : undefined,
    messageId: envelope.messageId || undefined,
    flags: item.flags ? [...item.flags] : undefined,
    size: item.size,
  };
}

function joinAddresses(value) {
  if (!Array.isArray(value)) return '';
  return value.map((item) => item.name ? `${item.name} <${item.address}>` : item.address).filter(Boolean).join(', ');
}

function compareUid(left, right) {
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}
