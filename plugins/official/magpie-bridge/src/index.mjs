import { hash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { decodeLlmBinding, encodeLlmBinding, inspectLlmBinding } from '@kiki/plugin-sdk/llm-provider';
import { z } from 'zod';
import { correction, directory } from './catalog.mjs';
import { diagnostics, GatewayError, identity, permissions } from './http.mjs';
import { localGateway, serve, startGateway } from './local.mjs';
import { quotas } from './quotas.mjs';

const manifest = JSON.parse(readFileSync(new URL('../kimi.plugin.json', import.meta.url), 'utf8'))['x-kiki'];
const provider = manifest.llmProviders[0];
const local = localGateway();
const key = z.string().regex(/^[!-~]+$/);
const inputs = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('remote'), baseUrl: z.string().trim(), key }),
  z.object({ mode: z.literal('local'), auth: z.enum(['key', 'anonymous', 'attribution']).default('attribution'), key: key.optional() }),
]);
let handle;
let latest;
let candidate;
let handoff;
let generation = 0;
let mutation;

function messageOf(error) {
  if (error instanceof GatewayError) {
    if (error.status === 401) return '网关密钥无效或已撤销，请重新填写。';
    if (error.status === 403) return '当前密钥没有访问该接口的权限。';
    return error.message;
  }
  if (error instanceof z.ZodError) return '请检查地址、网关密钥或模型参数。';
  if (error.name === 'TimeoutError') return '等待 Magpie 超时，请检查网关状态。';
  return '操作未完成，请检查网关和 Kiki 服务状态。';
}

async function examine(binding, ctx, edit) {
  const { revision } = binding;
  const gateway = await identity(binding, ctx.signal);
  if (candidate?.revision === revision && candidate.pid && candidate.pid !== gateway.pid) {
    throw new GatewayError('网关实例已更换，请重新发现。');
  }
  const limit = await permissions(binding, ctx.signal);
  let catalog;
  let readOnly = false;
  try { catalog = await directory(provider.id, binding, gateway, local, ctx, edit); }
  catch (error) {
    if (edit || error.status !== 403 || error.code !== 'gateway_key_read_only') throw error;
    readOnly = true;
  }
  const quota = limit.quotas === false ? 'unsupported' : limit.heldTo?.length && !limit.quotas ? 'unknown' : 'available';
  const models = catalog?.models ?? [];
  const items = catalog?.items ?? [];
  const pending = items.length - models.length;
  const summary = readOnly ? '只读密钥仅可查看额度' : items.length ? `${models.length} 个模型就绪${pending ? `，${pending} 个待设置` : ''}` : '网关没有可见的对话模型';
  const statusText = [summary, quota === 'unsupported' && '网关未开放额度', quota === 'unknown' && '额度权限待确认'].filter(Boolean).join(' · ');
  const panel = {
    version: gateway.version, pid: gateway.pid, role: gateway.serves, statusText, limit, quota, readOnly,
    source: catalog?.source, protocols: catalog?.protocols, items, invalid: catalog?.invalid,
  };
  return { models, panel, editError: catalog?.editError };
}

async function report(binding, ctx, edit) {
  const { baseUrl, auth, revision } = binding;
  const target = { baseUrl, auth, revision, sessionHeader: 'X-Magpie-Session' };
  try {
    const { models, panel, editError } = await examine(binding, ctx, edit);
    ctx.signal.throwIfAborted();
    return { panel, message: editError, description: { readiness: 'ready', target, statusText: panel.statusText, models } };
  } catch (error) {
    ctx.signal.throwIfAborted();
    const statusText = messageOf(error);
    const readiness = error.status === 401 ? 'auth_required' : 'degraded';
    return { panel: { statusText, failed: true }, message: statusText, description: { readiness, target, statusText, models: [] } };
  }
}

async function describe(ctx) {
  const value = ctx.settings.connection;
  const binding = decodeLlmBinding(value);
  const { revision } = binding;
  const pending = candidate?.revision === revision ? candidate : undefined;
  const published = handoff;
  handoff = undefined;
  if (!pending && published && performance.now() < published.until && published.binding === hash('sha256', value)) {
    ctx.signal.throwIfAborted();
    return published.description;
  }
  const current = generation;
  const { panel, message, description } = await report(binding, ctx);
  if (pending) {
    pending.panel = panel;
    pending.failure = message;
  } else if (current === generation) latest = { revision, panel };
  return description;
}

export function register(api) {
  handle = api.registerLlmProvider(provider, { describe });
  api.registerProviderQuotaSource(manifest.providerQuotaSources[0], quotas);
}

async function state(value, ctx, panel) {
  const connection = inspectLlmBinding(value);
  if (!connection.configured) return { connection };
  const { revision } = decodeLlmBinding(value);
  const details = panel ?? (latest?.revision === revision ? latest.panel : undefined);
  const owned = connection.baseUrl.startsWith('http:') ? await serve(ctx, 'status') : undefined;
  return { connection, details, managed: Boolean(owned?.running && details?.pid === owned.pid) };
}

async function connect(action, args, ctx) {
  const options = inputs.parse(args);
  const remote = options.mode === 'remote';
  const auth = remote ? 'key' : options.auth;
  if (auth === 'key' && !options.key) throw new GatewayError('请填写网关密钥。');
  const revision = randomUUID();
  let found;
  let started = false;
  if (!remote) {
    found = await local.discover(ctx.signal);
    if (!found.running) {
      if (action !== 'start' || !found.installed) return { ok: false, canStart: found.installed,
        message: found.installed ? '本机已安装 Magpie，网关尚未启动。' : '未找到本机 Magpie，请先安装或连接远端网关。' };
      ({ found, started } = await startGateway(ctx, local.discover, found.baseUrl));
    }
  }
  let committed = false;
  try {
    const value = encodeLlmBinding({
      baseUrl: remote ? options.baseUrl : found.baseUrl, revision, auth,
      ...(auth === 'anonymous' ? {} : { key: auth === 'attribution' ? 'magpie-kiki' : options.key }),
    });
    const binding = decodeLlmBinding(value);
    if (remote && new URL(binding.baseUrl).protocol !== 'https:') throw new GatewayError('远端网关需要 HTTPS 地址。');
    if (action === 'test') {
      const { panel, models } = await examine(binding, ctx);
      const { version, statusText, quota, readOnly, limit } = panel;
      return { ok: true, test: {
        name: 'magpie', version: /^\d+\.\d+\.\d+$/.test(version) && !version.includes(binding.key) ? version : undefined,
        statusText, quota, readOnly, limited: limit.limited || Boolean(limit.heldTo?.length),
        readyModels: models.length, pendingModels: panel.items.length - models.length,
      } };
    }
    ctx.signal.throwIfAborted();
    // The host calls describe before persisting. Correlate its report instead of verifying the candidate twice.
    candidate = { revision, pid: found?.pid };
    try { await ctx.credentials.set(provider.bindingSetting, value); }
    catch (cause) { throw new GatewayError(candidate.failure ?? '连接未保存，请重新测试网关。', { cause }); }
    committed = true;
    latest = { revision, panel: candidate.panel };
    if (remote && inspectLlmBinding(ctx.settings.connection).baseUrl?.startsWith('http:')) await serve(ctx, 'stop');
    return { ok: true, ...await state(value, ctx) };
  } finally {
    if (candidate?.revision === revision) candidate = undefined;
    if (!committed && started) await serve(ctx, 'stop');
  }
}

async function invoke(action, args, ctx) {
  const value = ctx.settings.connection;
  switch (action) {
    case 'status': return { ok: true, ...await state(value, ctx) };
    case 'discover': return { ok: true, ...await local.discover(ctx.signal) };
    case 'test': case 'connect': case 'start': return connect(action, args, ctx);
    case 'disconnect':
      await ctx.credentials.set(provider.bindingSetting, null);
      latest = undefined;
      return { ok: true, connection: inspectLlmBinding(null) };
    case 'refresh': case 'override': {
      if (!value) throw new GatewayError('请先连接 Magpie。');
      const edit = action === 'override' ? correction.parse(args) : undefined;
      const current = generation;
      const binding = decodeLlmBinding(value);
      const { panel, message, description } = await report(binding, ctx, edit);
      if (current !== generation) return { ok: false, message: '连接或目录已更新。' };
      latest = { revision: binding.revision, panel };
      // Invalidation is one-way. Share this result only with the next describe in the host's 20 ms batch + IPC.
      handoff = { binding: hash('sha256', value), description, until: performance.now() + 500 };
      handle.invalidate();
      return { ok: !message, message, ...await state(value, ctx, panel) };
    }
    case 'usage': return { ok: true, usage: await diagnostics(decodeLlmBinding(value), ctx.signal) };
    case 'route': {
      const session = z.string().trim().min(1).parse(args.session);
      return { ok: true, route: await diagnostics(decodeLlmBinding(value), ctx.signal, session) };
    }
    default: throw new GatewayError('未知的 Magpie 操作。');
  }
}

export async function handlePanelRequest(action, args, ctx) {
  const write = ['connect', 'start', 'override', 'disconnect'].includes(action);
  if (write || action === 'refresh') {
    if (mutation) return { ok: false, message: '正在更新连接，请稍后重试。' };
    generation++;
    if (write) handoff = undefined;
  }
  try {
    const task = invoke(action, args, ctx);
    if (write) mutation = task;
    return await task;
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!(error instanceof GatewayError || error instanceof z.ZodError)) console.warn('Magpie operation failed:', error.name);
    return { ok: false, message: messageOf(error) };
  } finally { if (write) mutation = undefined; }
}
