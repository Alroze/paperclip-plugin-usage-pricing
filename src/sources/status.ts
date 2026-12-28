// OmniRoute GET /v1/me/status: what the gateway itself reports for this key (own spend, tokens) and for shared upstream
// subscriptions (accountQuotas). Exact numbers from the gateway, kept apart from the plugin's own list-price estimate.
import { PluginError } from '../errors.ts';
import { trustedFetch } from '../net/trusted-fetch.ts';

export interface QuotaWindow { name: string; usedPercent: number | null; resetAt: string | null }
export interface AccountQuota { provider: string; plan: string | null; available: boolean; fetchedAt: string | null; windows: QuotaWindow[] }
export interface GatewayStatus {
  generatedAt: string | null;
  dailyUsd: number | null; monthlyUsd: number | null; monthlyResetAt: string | null; budgetPercent: number | null;
  dailyTokens: number | null; monthlyTokens: number | null;
  quotas: AccountQuota[];
}
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const iso = (v: unknown): string | null => { const t = typeof v === 'string' || typeof v === 'number' ? Date.parse(String(v)) : NaN; return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const label = (v: unknown, fallback: string) => (typeof v === 'string' && v ? v.slice(0, 60) : fallback);

export function parseStatus(doc: unknown): GatewayStatus {
  if (!doc || typeof doc !== 'object') throw new PluginError('bad_response', 'OmniRoute did not return a status.');
  const j = doc as Record<string, any>;
  const u = (j.usage && typeof j.usage === 'object' ? j.usage : {}) as Record<string, any>;
  const quotas = (Array.isArray(j.accountQuotas) ? j.accountQuotas : []).filter((a: unknown) => !!a && typeof a === 'object').map((a: Record<string, any>): AccountQuota => ({
    provider: label(a.provider, '?'), plan: typeof a.plan === 'string' && a.plan ? a.plan.slice(0, 60) : null, available: a.available !== false, fetchedAt: iso(a.fetchedAt),
    windows: Object.entries(a.quotas && typeof a.quotas === 'object' ? a.quotas : {}).map(([name, q]) => ({ name: label(name, '?'), usedPercent: num((q as any)?.usedPercentage), resetAt: iso((q as any)?.resetAt) })),
  }));
  const out: GatewayStatus = {
    generatedAt: iso(j.generatedAt),
    dailyUsd: num(u.daily?.costUsd), monthlyUsd: num(u.cost?.usedUsd), monthlyResetAt: iso(u.cost?.resetAt), budgetPercent: num(u.cost?.usedPercent),
    dailyTokens: num(u.daily?.tokens?.total), monthlyTokens: num(u.tokens?.totalTokens), quotas,
  };
  if (out.dailyUsd === null && out.monthlyUsd === null && quotas.length === 0) throw new PluginError('no_status', 'OmniRoute reported neither usage nor quota for this key.');
  return out;
}

export async function fetchGatewayStatus(origin: string, key: string): Promise<GatewayStatus> {
  const res = await trustedFetch('omniroute', origin, 'GET', '/v1/me/status', key, undefined, { timeoutMs: 8000, maxBytes: 1024 * 1024 });
  if (res.status === 401 || res.status === 403) throw new PluginError('status_not_allowed', 'OmniRoute does not let this key read its own usage and quota.');
  if (res.status === 404) throw new PluginError('status_unsupported', 'This OmniRoute does not offer a status endpoint.');
  if (res.status !== 200) throw new PluginError(`http_${res.status}`, `OmniRoute answered with status ${res.status}.`);
  return parseStatus(res.json);
}
