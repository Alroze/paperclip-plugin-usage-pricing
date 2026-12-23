// OmniRoute GET /v1/models. `pricing.{input,output,cached,cache_creation}` is USD per 1M tokens (times 10^2 for cents).
import { PluginError } from '../errors.ts';
import { trustedFetch } from '../net/trusted-fetch.ts';
import { shiftToCents } from '../pricing/money.ts';
import type { PriceEntry } from '../pricing/types.ts';

export function parseOmniRoute(doc: unknown): PriceEntry[] {
  const data = (doc as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new PluginError('bad_response', 'OmniRoute did not return a model list.');
  const out = new Map<string, PriceEntry>();
  for (const raw of data) {
    const m = (raw ?? {}) as Record<string, unknown>;
    if (typeof m.id !== 'string' || !m.id || m.id.length > 300) continue;
    const p = (m.pricing && typeof m.pricing === 'object' ? m.pricing : {}) as Record<string, unknown>;
    const c = (field: string) => shiftToCents(p[field], 2);
    const combo = m.owned_by === 'combo';
    out.set(m.id, {
      modelKey: m.id, input: c('input'), output: c('output'), cacheRead: c('cached'),
      cacheWrite5m: c('cache_creation'), cacheWrite1h: null,
      flags: {
        ...(combo ? { combo: true } : {}),
        ...(m.id.startsWith('auto/') ? { auto: true } : {}),
        ...(p.long_context !== undefined ? { tiers: true } : {}),
      },
    });
  }
  return [...out.values()];
}

export async function fetchOmniRoute(origin: string, key: string): Promise<PriceEntry[]> {
  const res = await trustedFetch('omniroute', origin, 'GET', '/v1/models', key);
  if (res.status === 401 || res.status === 403) throw new PluginError('omniroute_key_rejected', 'OmniRoute did not accept the key.');
  if (res.status !== 200) throw new PluginError(`http_${res.status}`, `OmniRoute answered with status ${res.status}.`);
  return parseOmniRoute(res.json);
}
