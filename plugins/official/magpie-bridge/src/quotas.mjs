import { createHash } from 'node:crypto';
import { decodeLlmBinding } from '@kiki/plugin-sdk/llm-provider';
import { pluginProviderQuotaReadResultSchema } from '@kiki/plugin-sdk/provider-quota';
import { z } from 'zod';
import { GatewayError, get, identity, permissions } from './http.mjs';

const date = z.iso.datetime({ offset: true }).nullish();
const number = z.number().nullish();
const span = z.object({
  name: z.string(), pool: z.string().optional(), display: z.string().optional(), unit: z.string().optional(),
  unlimited: z.boolean().optional(), text: z.boolean().optional(), amount: number, limit: number,
  balance: number, used: number, remaining: number, resetsAt: date, resetAt: date,
  duration_seconds: z.number().positive().optional(), reset_timezone: z.string().optional(),
});
const card = z.object({
  provider: z.string(), name: z.string(), kind: z.string(), windows: z.array(span), balance: z.string().nullish(),
  user: z.string().optional(), alias: z.string().optional(), seat: z.string().optional(), from: z.string().optional(),
  readAt: date, asOf: date, lastServedAt: date, last: z.boolean().optional(), error: z.string().optional(),
  paused: z.boolean().optional(), on: z.boolean().optional(), lapsed: z.union([z.string(), z.boolean()]).optional(),
});
const report = z.object({ object: z.literal('list'), data: z.array(card) });
const empty = { used: null, limit: null, remaining: null };

function wallet(balance) {
  const match = /^(?:Funds\s+)?(?:\$|USD\s*)(-?\d+(?:,\d{3})*(?:\.\d+)?)$/i.exec(balance?.split('·')[0].trim() ?? '');
  return { ...empty, unit: 'usd', remaining: match ? Number(match[1].replaceAll(',', '')) : null };
}

// Magpie's QuotaSpan.used/remaining are percentages even when amount/limit are in credits.
function metrics(w) {
  const unit = w.unit?.toLowerCase();
  const counted = ['credits', 'tokens', 'count', 'usd'].includes(unit);
  if (w.unlimited || w.text) return { ...empty, unit: counted ? unit : 'percent' };
  if (w.balance != null) return { ...empty, unit: counted ? unit : 'count', remaining: counted ? w.balance : null };
  if (counted && w.limit != null && (w.amount != null || w.used === 0)) {
    const used = w.amount ?? 0;
    return { unit, used, limit: w.limit, remaining: Math.max(0, w.limit - used) };
  }
  if (w.used == null && w.remaining == null) return { ...empty, unit: 'percent' };
  return { unit: 'percent', used: w.used ?? 100 - w.remaining, limit: 100, remaining: w.remaining ?? Math.max(0, 100 - w.used) };
}

export function mapMeters(cards) {
  const meters = [];
  const ids = new Map();
  for (const c of cards) {
    const account = [c.from, c.provider, c.kind, c.name, c.user, c.alias, c.seat];
    const label = [...new Set([c.provider, c.name, c.alias || c.seat].filter(Boolean))].join(' · ') || 'Magpie';
    const add = (values, w) => {
      const ref = createHash('sha256').update(JSON.stringify([account, w?.pool, w?.name])).digest('hex').slice(0, 24);
      const rank = (ids.get(ref) ?? 0) + 1;
      ids.set(ref, rank);
      const status = c.paused || c.on === false ? 'unknown' : c.asOf || c.lapsed ? 'stale' : c.error ? 'error'
        : values.remaining == null ? 'unknown' : 'ready';
      const note = [w ? w.display : c.balance, w?.unlimited && '不限量', c.last && '最近使用', c.lastServedAt].filter(Boolean).join(' · ');
      meters.push({
        id: `${ref}-${rank}`, label: [label, w?.pool, w?.name].filter(Boolean).join(' · ').slice(0, 256),
        scope: w ? 'window' : 'account', unit: values.unit, status,
        ...(status === 'ready' ? values : empty), message: note.slice(0, 1024) || undefined,
        data_as_of: c.readAt ?? c.asOf ?? undefined,
        window: w ? { label: w.name.slice(0, 128), duration_seconds: w.duration_seconds,
          reset_at: w.resetsAt ?? w.resetAt ?? undefined, reset_timezone: w.reset_timezone?.slice(0, 128) } : undefined,
      });
    };
    if (c.kind === 'balance' || c.balance) add(wallet(c.balance));
    for (const w of c.windows) add(metrics(w), w);
    if (!c.windows.length && !c.balance && c.kind !== 'balance' && c.error) add({ ...empty, unit: 'count' });
  }
  return meters;
}

export const quotas = {
  async listTargets({ settings }) {
    if (!settings.connection) return [];
    const { revision } = decodeLlmBinding(settings.connection);
    return [{ id: 'gateway', label: 'Magpie', accountLabel: '网关账户', revision, active: true }];
  },
  async read(targetId, { settings, signal }) {
    if (targetId !== 'gateway' || !settings.connection) return { ok: false, reason: 'auth_required' };
    const binding = decodeLlmBinding(settings.connection);
    try {
      if (binding.baseUrl.startsWith('http:')) await identity(binding, signal);
      if (binding.auth === 'key') await permissions(binding, signal);
      const { data } = await get(binding, '/v1/magpie/quotas', report, signal);
      const result = pluginProviderQuotaReadResultSchema.safeParse({ ok: true, meters: mapMeters(data) });
      return result.success ? result.data : { ok: false, reason: 'request_failed', message: '额度条目超出宿主支持的格式或数量。' };
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof GatewayError)) throw error;
      const reason = { 401: 'auth_required', 403: 'unsupported', 404: 'unsupported', 429: 'rate_limited' }[error.status];
      return { ok: false, reason: reason ?? 'request_failed' };
    }
  },
};
