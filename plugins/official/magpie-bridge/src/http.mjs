import { z } from 'zod';

export class GatewayError extends Error {
  constructor(message, { status, code, cause } = {}) {
    super(message, { cause });
    this.status = status;
    this.code = code;
  }
}

const rejection = z.object({ error: z.object({ code: z.string() }) });
export async function get(binding, path, schema, signal) {
  const headers = { accept: 'application/json' };
  if (binding.key) headers.authorization = `Bearer ${binding.key}`;
  let response;
  try {
    response = await fetch(binding.baseUrl + path, { headers, redirect: 'error', signal });
    const body = await response.json();
    if (response.ok) return schema.parse(body);
    const code = rejection.safeParse(body).data?.error.code;
    throw new GatewayError(`Magpie 拒绝了请求（HTTP ${response.status}）。`, { status: response.status, code });
  } catch (cause) {
    signal.throwIfAborted();
    if (cause instanceof GatewayError) throw cause;
    throw new GatewayError(response ? 'Magpie 返回的数据格式不正确。' : '连接失败，请检查网关地址、运行状态和证书。', { status: response?.status, cause });
  }
}

const root = z.object({
  name: z.literal('magpie'), version: z.string().min(1), pid: z.int().positive(),
  serves: z.string().optional(), addr: z.string().optional(), apis: z.array(z.string()).optional(),
});
export function identity(binding, signal) {
  // Local credentials must never reach a stale lease's new listener.
  return get(binding.baseUrl.startsWith('http:') ? { baseUrl: binding.baseUrl } : binding, '/', root, signal);
}

const limit = z.object({
  key: z.string(), limited: z.boolean(), heldTo: z.array(z.string()).optional(),
  models: z.array(z.string()).optional(), quotas: z.boolean().optional(), expires: z.string().optional(),
});
export async function permissions(binding, signal) {
  const { key, limited, heldTo, models, quotas, expires } = await get(binding, '/v1/magpie/limit', limit, signal);
  if (binding.auth === 'key' && !key.trim()) throw new GatewayError('网关密钥无效或已撤销，请重新填写。', { status: 401 });
  return { limited, heldTo, models, quotas, expires };
}

const count = z.int().nonnegative();
const usage = z.object({
  period: z.string(), since: z.string(), bucket: z.string(), calls: count, errors: count,
  input: count, output: count, cache_read: count, cache_write: count, reasoning: count,
  cost: z.number(), unpriced: count, canceled: count.optional(),
});
const route = z.object({
  session: z.string(), seq: count, route: z.object({
    time: z.string(), asked: z.string(), model: z.string(), served: z.string().optional(),
    done: z.boolean(), status: count.optional(), ms: count.optional(), ttft_ms: count.optional(),
    effort: z.string().optional(), asked_effort: z.string().optional(),
    tries: z.array(z.object({ model: z.string(), status: count.optional(), ms: count.optional() })).optional(),
  }).nullable(),
});
export async function diagnostics(binding, signal, session) {
  await identity(binding, signal);
  await permissions(binding, signal);
  return session ? get(binding, `/v1/magpie/route?${new URLSearchParams({ session })}`, route, signal)
    : get(binding, '/v1/magpie/usage', usage, signal);
}
