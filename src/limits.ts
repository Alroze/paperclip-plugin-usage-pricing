// The "Gateway spend and quotas" read model. Exact numbers come from OmniRoute; the estimate is the plugin's own list-price sum.
import { PluginError, errorCode } from './errors.ts';
import { evaluate } from './evaluate.ts';
import type { Host } from './host.ts';
import { fetchGatewayStatus, type GatewayStatus } from './sources/status.ts';
import { getState, setState } from './store/db.ts';
import { omnirouteKey } from './sync.ts';
import { summarize } from './views.ts';

export const LIMITS_STALE_MS = 30 * 60_000;
export interface Estimate { todayCents: string; monthCents: string }
export type LimitsView =
  | { state: 'not_configured' }
  | { state: 'ok' | 'stale'; status: GatewayStatus; ageMs: number; estimate: Estimate; error: { code: string; message: string } | null }
  | { state: 'error'; error: { code: string; message: string } };

const MESSAGES: Record<string, string> = {
  status_not_allowed: 'OmniRoute does not let this key read its own usage and quota. Turn on "Own Cost and Token Usage" for the key.',
  status_unsupported: 'This OmniRoute does not offer a status endpoint.',
  omniroute_key_rejected: 'OmniRoute did not accept the key.',
};
const problem = (e: unknown) => {
  const code = errorCode(e);
  return { code, message: MESSAGES[code] ?? (e instanceof PluginError ? e.message.replace(/^\[[^\]]+\] /, '') : 'Could not read the gateway status.') };
};

async function estimate(host: Host, company: string): Promise<Estimate> {
  const d = new Date(host.now());
  const today = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
  const month = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  const sum = async (from: string) => summarize(await evaluate(host, company, { from })).totals.billedCents;
  return { todayCents: await sum(today), monthCents: await sum(month) };
}

export async function gatewayLimits(host: Host, company: string, fetchStatus: (origin: string, key: string) => Promise<GatewayStatus> = fetchGatewayStatus): Promise<LimitsView> {
  let auth: { origin: string; key: string } | null;
  try { auth = await omnirouteKey(host, company); } catch (e) { return { state: 'error', error: problem(e) }; }
  if (!auth) return { state: 'not_configured' };
  const at = host.now();
  let error: { code: string; message: string } | null = null;
  let status: GatewayStatus | null = null, fetched = at;
  try {
    status = await fetchStatus(auth.origin, auth.key);
    await setState(host.db, company, 'gatewayStatus', { at, status }, new Date(at).toISOString());
  } catch (e) {
    error = problem(e);
    host.log.warn('gateway status failed', { code: error.code });
    const last = await getState<{ at: number; status: GatewayStatus }>(host.db, company, 'gatewayStatus');
    if (last?.status) { status = last.status; fetched = last.at; }
  }
  if (!status) return { state: 'error', error: error! };
  const ageMs = Math.max(0, at - fetched);
  return { state: error || ageMs > LIMITS_STALE_MS ? 'stale' : 'ok', status, ageMs, estimate: await estimate(host, company), error };
}
