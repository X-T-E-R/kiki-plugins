import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { encodeLlmBinding } from '@kiki/plugin-sdk/llm-provider';
import { defaultExecCommand, resolveMagpieExecutable } from '../../../../shared/magpie-cli.mjs';
import { GatewayError, identity } from './http.mjs';

const lease = z.object({
  addr: z.string(), pid: z.int().positive(), version: z.string().min(1),
  serves: z.string().optional(), started: z.string().optional(),
});
const status = z.discriminatedUnion('running', [
  lease.extend({ running: z.literal(true), role: z.string().optional(), url: z.string() }),
  z.object({ running: z.literal(false), addr: z.string(), url: z.string() }),
]);

function localUrl(addr) {
  const url = new URL(`http://${addr}`);
  if (url.pathname !== '/' || /[/?#@\\\s]/.test(addr)) throw new GatewayError('本机网关地址应为回环地址和端口。');
  encodeLlmBinding({ baseUrl: url.href, auth: 'anonymous', revision: 'discovery' });
  return url.origin;
}

export function localGateway({ env = process.env, exec = defaultExecCommand } = {}) {
  const command = async (args, signal) => (await exec(resolveMagpieExecutable(), args, { signal, env })).stdout;
  async function discover(signal) {
    const preferred = env.MAGPIE_ADDR ? localUrl(env.MAGPIE_ADDR) : undefined;
    let candidate;
    let installed = true;
    try {
      candidate = status.parse(JSON.parse(await command(['status', '--json'], signal)));
    } catch (error) {
      signal.throwIfAborted();
      if (error.code !== 'ENOENT') throw new GatewayError('无法确认本机 Magpie 状态。', { cause: error });
      installed = false;
      if (!preferred) {
        const file = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie', 'gateway.json');
        try { candidate = lease.parse(JSON.parse(await readFile(file, 'utf8'))); }
        catch (cause) {
          if (cause.code === 'ENOENT') return { installed, running: false };
          throw new GatewayError('无法读取 Magpie 的网关地址。', { cause });
        }
      }
    }
    const baseUrl = preferred ?? localUrl(candidate.addr);
    if (candidate && (baseUrl !== localUrl(candidate.addr) || (candidate.url && new URL(candidate.url).origin !== baseUrl))) {
      throw new GatewayError('Magpie 报告的地址与目标不符。');
    }
    if (candidate?.running === false) return { installed, running: false, baseUrl };
    let live;
    try {
      live = await identity({ baseUrl }, signal);
      if (installed) await command(['healthcheck', '--addr', new URL(baseUrl).host], signal);
    } catch (cause) {
      signal.throwIfAborted();
      if (!installed) return { installed, running: false, baseUrl };
      throw new GatewayError('本机地址未通过 Magpie 身份检查。', { cause });
    }
    const role = candidate?.role ?? candidate?.serves;
    if ((candidate && (candidate.pid !== live.pid || candidate.version !== live.version)) ||
        (role && live.serves && role !== live.serves) || (live.addr && localUrl(live.addr) !== baseUrl)) {
      throw new GatewayError('网关记录已过期或实例已更换，请重新发现。');
    }
    return { installed, running: true, baseUrl, pid: live.pid, version: live.version, role: live.serves };
  }

  async function hints(baseUrl, gateway, signal) {
    const result = { apis: new Map(), groups: new Map() };
    try {
      const current = status.parse(JSON.parse(await command(['status', '--json'], signal)));
      if (!current.running || current.pid !== gateway.pid || current.version !== gateway.version || localUrl(current.addr) !== baseUrl) return result;
      const [apis, groups] = await Promise.allSettled([command(['model', 'apis'], signal), command(['groups'], signal)]);
      signal.throwIfAborted();
      for (const line of apis.value?.split(/\r?\n/) ?? []) {
        const match = /^(\S+)\s+(chat|responses|anthropic|gemini)$/.exec(line.trim());
        if (match) result.apis.set(match[1], match[2]);
      }
      for (const line of groups.value?.split(/\r?\n/) ?? []) {
        const match = /\s+((?:group|auto)\/\S+)\s{2,}.+?\s{2,}(\S+(?:\s+→\s+\S+)*)$/.exec(line.trim());
        if (match) result.groups.set(match[1], match[2].split(/\s+→\s+/));
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error.code !== 'ENOENT') console.warn('Magpie CLI model hints unavailable');
    }
    return result;
  }
  return { discover, hints };
}

export const serve = (ctx, operation) => ctx.managedProcess({ id: 'serve', operation });

export async function startGateway(ctx, discover, expectedUrl) {
  const previous = await serve(ctx, 'status');
  const child = await serve(ctx, 'start');
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]);
  try {
    for (;;) {
      const found = await discover(signal);
      if (found.baseUrl !== expectedUrl) throw new GatewayError('启动时网关地址已更换，请重新发现。');
      if (found.running) {
        if (found.pid !== child.pid && !previous.running) await serve(ctx, 'stop');
        return { found, started: !previous.running && found.pid === child.pid };
      }
      if (!(await serve(ctx, 'status')).running) throw new GatewayError('Magpie 已退出，请检查端口占用。');
      await delay(120, undefined, { signal });
    }
  } catch (error) {
    if (!previous.running) await serve(ctx, 'stop');
    throw error;
  }
}
