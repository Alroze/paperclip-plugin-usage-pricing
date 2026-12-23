// LiteLLM's public price list (MIT). Values are USD per token; stored as cents per 1M tokens (times 10^8).
import { PluginError } from '../errors.ts';
import { shiftToCents } from '../pricing/money.ts';
import type { PriceEntry } from '../pricing/types.ts';

export const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const FAMILIES = new Set(['anthropic', 'openai']);

/** Keeps the Claude and OpenAI lists plus any model named in `wanted`. */
export function parseLiteLlm(doc: unknown, wanted: Set<string> = new Set()): PriceEntry[] {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new PluginError('bad_response', 'The price list was not in the expected format.');
  const out: PriceEntry[] = [];
  for (const [key, raw] of Object.entries(doc as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || key === 'sample_spec') continue;
    const m = raw as Record<string, unknown>;
    if (!FAMILIES.has(String(m.litellm_provider)) && !wanted.has(key)) continue;
    const c = (field: string) => shiftToCents(m[field], 8);
    const input = c('input_cost_per_token'), output = c('output_cost_per_token');
    if (input === null || output === null) continue;
    out.push({
      modelKey: key, input, output,
      cacheRead: c('cache_read_input_token_cost'),
      cacheWrite5m: c('cache_creation_input_token_cost'),
      cacheWrite1h: c('cache_creation_input_token_cost_above_1hr'),
      flags: Object.keys(m).some((k) => /^input_cost_per_token_above_\d+k_tokens$/.test(k)) ? { tiers: true } : {},
    });
  }
  if (!out.length) throw new PluginError('bad_response', 'The price list contained no models.');
  return out;
}

export async function fetchLiteLlm(httpFetch: (url: string, init?: RequestInit) => Promise<Response>, wanted: Set<string>): Promise<PriceEntry[]> {
  const get = () => httpFetch(LITELLM_URL, { method: 'GET' });
  let res: Response;
  // One retry: a single dropped connection should not leave prices a day old.
  try { res = await get().catch(async () => { await new Promise((done) => setTimeout(done, 1500)); return get(); }); } catch (cause) { throw Object.assign(new PluginError('unreachable', 'Could not download the price list.'), { cause }); }
  if (!res.ok) throw new PluginError(`http_${res.status}`, `The price list download failed with status ${res.status}.`);
  let doc: unknown;
  try { doc = await res.json(); } catch { throw new PluginError('bad_response', 'The price list was not JSON.'); }
  return parseLiteLlm(doc, wanted);
}
