// OmniRoute management endpoints (need the management token, not the client key):
//   GET /api/usage/call-logs?limit=N   the newest N requests across every key and combo, no cost field
//   GET /api/usage/analytics?startDate&endDate   OmniRoute's own cost per upstream model and per key for a window
import { PluginError } from '../errors.ts';
import { trustedFetch } from '../net/trusted-fetch.ts';
import { shiftToCents } from '../pricing/money.ts';

export const LOG_LIMIT = 200;

export interface CallRow {
  id: string; at: number; status: number; active: boolean;
  /** The upstream model that actually served the request. */
  model: string; apiKeyName: string | null; comboName: string | null;
  /** `in` includes the cached tokens (verified: promptTokens = knownFreshInputTokens + cachedInputTokens in analytics). */
  tokens: { in: number; out: number; cacheRead: number; cacheWrite: number };
}
const nat = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const text = (v: unknown, max = 200): string | null => (typeof v === 'string' && v ? v.slice(0, max) : null);

export function parseCallLogs(doc: unknown): CallRow[] {
  const list = Array.isArray(doc) ? doc : (doc as { logs?: unknown } | null)?.logs;
  if (!Array.isArray(list)) throw new PluginError('bad_response', 'OmniRoute did not return a request log.');
  const out: CallRow[] = [];
  for (const raw of list) {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const id = text(r.id, 120), at = Date.parse(String(r.timestamp));
    if (!id || !Number.isFinite(at)) continue;
    const t = (r.tokens && typeof r.tokens === 'object' ? r.tokens : {}) as Record<string, unknown>;
    out.push({
      id, at, status: typeof r.status === 'number' ? r.status : -1, active: r.active === true,
      model: text(r.model) ?? 'unknown', apiKeyName: text(r.apiKeyName), comboName: text(r.comboName),
      tokens: { in: nat(t.in), out: nat(t.out), cacheRead: nat(t.cacheRead), cacheWrite: nat(t.cacheWrite) },
    });
  }
  return out;
}

export interface AnalyticsModel { model: string; rawModel: string; requests: number; promptTokens: number; cachedTokens: number; completionTokens: number; costCents: string }
export interface Analytics { totalCostCents: string; models: AnalyticsModel[]; keys: { name: string; requests: number; costCents: string }[] }

export function parseAnalytics(doc: unknown): Analytics {
  const j = (doc && typeof doc === 'object' ? doc : null) as Record<string, any> | null;
  if (!j || !j.summary || !Array.isArray(j.byModel)) throw new PluginError('bad_response', 'OmniRoute did not return usage analytics.');
  const cents = (usd: unknown) => shiftToCents(typeof usd === 'number' ? Math.round(usd * 1e9) / 1e9 : usd, 2) ?? '0';
  return {
    totalCostCents: cents(j.summary.totalCost),
    models: j.byModel.filter((m: unknown) => !!m && typeof m === 'object').map((m: Record<string, any>) => ({
      model: text(m.model) ?? '?', rawModel: text(m.rawModel) ?? text(m.model) ?? '?', requests: nat(m.requests),
      promptTokens: nat(m.promptTokens), cachedTokens: nat(m.cachedInputTokens), completionTokens: nat(m.completionTokens), costCents: cents(m.cost),
    })),
    keys: (Array.isArray(j.byApiKey) ? j.byApiKey : []).filter((k: unknown) => !!k && typeof k === 'object').map((k: Record<string, any>) => ({ name: text(k.apiKeyName) ?? '?', requests: nat(k.requests), costCents: cents(k.cost) })),
  };
}

function check(status: number): void {
  if (status === 401 || status === 403) throw new PluginError('management_key_rejected', 'OmniRoute did not accept the management key.');
  if (status === 404) throw new PluginError('call_logs_unsupported', 'This OmniRoute does not offer the request log.');
  if (status !== 200) throw new PluginError(`http_${status}`, `OmniRoute answered with status ${status}.`);
}

export async function fetchCallLogs(origin: string, key: string, limit = LOG_LIMIT): Promise<CallRow[]> {
  const res = await trustedFetch('omniroute', origin, 'GET', `/api/usage/call-logs?limit=${limit}`, key, undefined, { timeoutMs: 20_000, maxBytes: 20 * 1024 * 1024 });
  check(res.status);
  return parseCallLogs(res.json);
}

const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
export async function fetchAnalytics(origin: string, key: string, fromMs: number, toMs: number): Promise<Analytics> {
  const res = await trustedFetch('omniroute', origin, 'GET', `/api/usage/analytics?startDate=${stamp(fromMs)}&endDate=${stamp(toMs)}`, key, undefined, { timeoutMs: 30_000, maxBytes: 20 * 1024 * 1024 });
  check(res.status);
  return parseAnalytics(res.json);
}
