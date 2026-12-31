import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeModelProtocolSchema } from '@kiki/plugin-sdk/llm-provider';
import { z } from 'zod';
import { GatewayError, get } from './http.mjs';

const text = z.string().min(1);
const tokens = z.int().positive();
const price = z.string().regex(/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i).optional();
const model = z.object({
  id: text, owned_by: z.string().optional(), display_name: z.string().optional(), magpie_label: z.string().optional(),
  kind: z.string().optional(), type: z.string().optional(), tool_call: z.boolean().optional(), reasoning: z.boolean().optional(),
  reasoning_levels: z.array(text).optional(), supported_reasoning_levels: z.array(z.object({ effort: text })).optional(),
  native_endpoints: z.array(text).optional(), context_length: tokens.optional(), context_window: tokens.optional(),
  max_input_tokens: tokens.optional(), max_output_tokens: tokens.optional(), modalities: z.object({ input: z.array(text) }).optional(),
  pricing: z.object({ prompt: price, completion: price, input_cache_read: price, input_cache_write: price }).optional(),
});
const catalog = z.object({ object: z.literal('list'), data: z.array(z.unknown()), has_more: z.boolean().optional() });
const choice = z.object({ id: text, protocol: nativeModelProtocolSchema.optional(), context: tokens.optional() });
export const correction = choice.extend({ source: text });
const routed = id => /^(?:group|auto)\//.test(id);
const paths = new Map([
  ['anthropic', '/v1/messages'], ['openai_responses', '/v1/responses'], ['openai', '/v1/chat/completions'],
  ['google-genai', '/v1beta/models/{model}:generateContent'],
]);
const cliProtocol = new Map([['chat', 'openai'], ['responses', 'openai_responses'], ['gemini', 'google-genai'], ['anthropic', 'anthropic']]);

export function sourceOf(baseUrl) {
  return createHash('sha256').update(baseUrl).digest('hex').slice(0, 24);
}
async function loadChoices(dataDir, source) {
  try {
    const rows = z.array(choice).parse(JSON.parse(await readFile(join(dataDir, `${source}.json`), 'utf8')));
    return new Map(rows.map(row => [row.id, row]));
  } catch (cause) {
    if (cause.code === 'ENOENT') return new Map();
    throw new GatewayError('无法读取已指定的模型接口。', { cause });
  }
}
async function saveChoices(dataDir, source, choices) {
  await mkdir(dataDir, { recursive: true });
  const file = join(dataDir, `${source}.json`);
  const temp = `${file}.${randomUUID()}`;
  await writeFile(temp, JSON.stringify([...choices.values()]), { flag: 'wx' });
  await rename(temp, file);
}

function features(row) {
  const inputs = row.modalities?.input ?? [];
  const capabilities = ['image', 'video', 'audio'].filter(kind => inputs.includes(kind)).map(kind => `${kind}_in`);
  if (row.tool_call) capabilities.push('tool_use');
  const levels = row.reasoning_levels?.length ? row.reasoning_levels : row.supported_reasoning_levels?.map(item => item.effort) ?? [];
  if (row.reasoning || (row.reasoning === undefined && levels.length)) capabilities.push('thinking');
  return {
    capabilities, efforts: capabilities.includes('thinking') ? levels.filter(level => level.length <= 64) : [],
    context: row.context_window ?? row.context_length ?? row.max_input_tokens,
    input: row.max_input_tokens, output: row.max_output_tokens,
  };
}

function common(members) {
  const intersection = key => members.length ? members[0][key].filter(item => members.every(m => m[key].includes(item))) : [];
  const min = key => members.length && members.every(m => m[key]) ? Math.min(...members.map(m => m[key])) : undefined;
  return {
    capabilities: intersection('capabilities'), efforts: intersection('efforts'),
    context: min('context'), input: min('input'), output: min('output'),
    protocol: members.every(m => m.protocol === members[0].protocol) ? members[0]?.protocol : undefined,
  };
}

export function resolveCatalog(provider, source, rows, protocols, choices, hints) {
  const resolved = new Map();
  const byId = new Map(rows.map(row => [row.id, row]));
  function resolve(row, visiting = new Set()) {
    if (resolved.has(row.id)) return resolved.get(row.id);
    const selected = choices.get(row.id);
    const known = protocols.find(protocol => row.native_endpoints?.includes(paths.get(protocol)));
    const group = routed(row.id);
    let data;
    if (group) {
      visiting.add(row.id);
      const ids = hints?.groups.get(row.id) ?? [];
      const complete = ids.every(id => byId.has(id) && !visiting.has(id));
      data = common(complete ? ids.map(id => resolve(byId.get(id), visiting)) : []);
      visiting.delete(row.id);
    } else {
      data = features(row);
    }
    const inferred = group ? data.protocol : known ?? cliProtocol.get(hints?.apis.get(row.id));
    const protocol = selected?.protocol ?? inferred;
    const context = data.context ?? selected?.context;
    const result = { ...data, context, protocol: protocols.includes(protocol) ? protocol : undefined };
    resolved.set(row.id, result);
    return result;
  }
  const models = [];
  const items = rows.map(row => {
    const { id } = row;
    const { protocol, context, input, output, capabilities, efforts } = resolve(row);
    const displayName = row.magpie_label || row.display_name || id;
    const reason = [!protocol && '需指定接口', !context && '需补全上下文'].filter(Boolean).join('、');
    if (!reason) models.push({
      id: `${provider}/${source}/${id}`, wireModel: id, protocol, displayName: displayName.slice(0, 256),
      maxContextSize: context, maxInputSize: input, maxOutputSize: output, capabilities,
      supportEfforts: efforts.length ? efforts : undefined,
    });
    return { id, displayName, protocol, context, routed: routed(id), reason, choice: choices.get(id), pricing: row.pricing };
  });
  return { models, items };
}

export async function directory(provider, binding, gateway, local, ctx, edit) {
  const { baseUrl } = binding;
  const source = sourceOf(baseUrl);
  const protocols = [...paths].filter(([, path]) => !gateway.apis || gateway.apis.includes(path)).map(([key]) => key);
  const raw = await get(binding, '/v1/models', catalog, ctx.signal);
  if (raw.has_more) throw new GatewayError('网关未返回完整模型目录。');
  const rows = [];
  const invalid = [];
  const seen = new Set();
  for (const item of raw.data) {
    const parsed = model.safeParse(item);
    if (!parsed.success) {
      invalid.push(z.object({ id: text }).safeParse(item).data?.id ?? `#${rows.length + invalid.length + 1}`);
      continue;
    }
    const row = parsed.data;
    if ((row.kind && row.kind !== 'chat') || (row.type && !['chat', 'model'].includes(row.type))) continue;
    if (seen.has(row.id)) throw new GatewayError('网关返回了重复的模型 ID。');
    seen.add(row.id);
    rows.push(row);
  }
  const hints = baseUrl.startsWith('http:') && rows.some(row => routed(row.id) || !row.native_endpoints?.length)
    ? await local.hints(baseUrl, gateway, ctx.signal) : undefined;
  const choices = await loadChoices(ctx.dataDir, source);
  let editError;
  if (edit) {
    if (source !== edit.source || !seen.has(edit.id)) editError = '当前网关或可见模型已更换，请刷新目录。';
    else if (edit.protocol && !protocols.includes(edit.protocol)) editError = '网关未声明该接口。';
    else {
      if (edit.protocol || edit.context) choices.set(edit.id, choice.parse(edit));
      else choices.delete(edit.id);
      ctx.signal.throwIfAborted();
      await saveChoices(ctx.dataDir, source, choices);
    }
  }
  return { ...resolveCatalog(provider, source, rows, protocols, choices, hints), source, protocols, invalid, editError };
}
