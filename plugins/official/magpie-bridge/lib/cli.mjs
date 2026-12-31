import { parseArgs } from 'node:util';
import { json } from 'node:stream/consumers';

// Feed `kiki serve --query --json` by pipe; neither token belongs in argv.
async function run() {
  const text = { type: 'string' };
  const { positionals: [action], values } = parseArgs({ allowPositionals: true, options: {
    url: text, auth: text, 'key-env': text, session: text, source: text, model: text, protocol: text, context: text,
  } });
  if (!action || process.stdin.isTTY) throw new Error('Expected a panel action and a Kiki connection on stdin');
  const { running, url, token } = await json(process.stdin);
  const host = new URL(url);
  if (!running || !token || !['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname)) throw new Error('No local Kiki service');
  if (values['key-env'] && !process.env[values['key-env']]) throw new Error('Missing gateway key');
  const args = {
    mode: values.url !== undefined ? 'remote' : 'local', baseUrl: values.url, auth: values.auth ?? (values['key-env'] ? 'key' : undefined),
    key: values['key-env'] ? process.env[values['key-env']] : undefined,
    session: values.session, source: values.source, id: values.model, protocol: values.protocol,
    context: values.context === undefined ? undefined : Number(values.context),
  };
  const res = await fetch(new URL('/api/plugins/magpie-bridge/panels/connection/bridge', host), {
    method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'plugin.call', action, args }),
  });
  const envelope = await res.json();
  if (!res.ok || envelope.code !== 0) throw new Error('Kiki bridge failed');
  return envelope.data.result;
}

const result = await run().catch(() => ({ ok: false, message: 'Check the Kiki service, connection pipe and command arguments.' }));
console.log(JSON.stringify(result));
if (!result.ok) process.exitCode = 1;
