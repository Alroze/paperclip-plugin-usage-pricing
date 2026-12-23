import { centsToUnits, unitsToCents } from './money.ts';
import type { Rates } from './types.ts';

export interface Tokens { input: number; cached: number; cacheWrite: number | null; output: number }
export type CacheWriteFamily = 'anthropic' | 'openai';
export type CalcResult =
  | { ok: true; amountCents: string; used: Rates; upper: boolean; notes: string[] }
  | { ok: false; reason: 'invalid_tokens' | 'no_price_in_catalog' };

const isCount = (n: number) => Number.isSafeInteger(n) && n >= 0;

/**
 * cost = plain*input + cached*cacheRead + cacheWrite*cacheWriteRate + output*outputRate, with rates per 1M tokens.
 * `input` includes cache writes and excludes cache reads. Rounded once, half up, to 7 decimal places of a cent.
 */
export function calculate(tokens: Tokens, rates: Rates, family: CacheWriteFamily): CalcResult {
  const { input, cached, cacheWrite, output } = tokens;
  if (![input, cached, output].every(isCount) || (cacheWrite !== null && (!isCount(cacheWrite) || cacheWrite > input))) return { ok: false, reason: 'invalid_tokens' };
  if (rates.input === null || rates.output === null) return { ok: false, reason: 'no_price_in_catalog' };
  if (cached > 0 && rates.cacheRead === null) return { ok: false, reason: 'no_price_in_catalog' };
  const notes: string[] = [];
  let upper = false;
  let plain = input, write = 0;
  let writeRate = rates.input;
  if (family === 'anthropic') {
    writeRate = rates.cacheWrite1h ?? rates.cacheWrite5m ?? rates.input;
    upper = true;
    if (cacheWrite === null) { plain = 0; write = input; notes.push('Cache writes not reported: all input priced at the 1-hour cache-write rate.'); }
    else { plain = input - cacheWrite; write = cacheWrite; if (write > 0) notes.push('Cache writes priced at the 1-hour rate; their duration is not recorded.'); else upper = false; }
  } else if (cacheWrite === null) {
    notes.push('Cache writes not reported.');
  } else {
    plain = input - cacheWrite; write = cacheWrite; writeRate = rates.cacheWrite5m ?? rates.input;
  }
  const units = BigInt(plain) * centsToUnits(rates.input)
    + BigInt(cached) * (cached > 0 ? centsToUnits(rates.cacheRead!) : 0n)
    + BigInt(write) * centsToUnits(writeRate)
    + BigInt(output) * centsToUnits(rates.output);
  return {
    ok: true,
    amountCents: unitsToCents((units + 500_000n) / 1_000_000n),
    used: { input: rates.input, cacheRead: rates.cacheRead, cacheWrite5m: write > 0 ? writeRate : null, cacheWrite1h: null, output: rates.output },
    upper,
    notes,
  };
}

/** Weighted average of target rates; weights are whole or fractional percentages adding to 100. */
export function blendRates(targets: { weight: number; input: string; cacheRead: string | null; cacheWrite: string | null; output: string }[]): Rates {
  if (!targets.length) throw new Error('blend needs at least one target');
  // weights in hundredths of a percent, so 33.33 is exact
  const weights = targets.map((t) => { const w = Math.round(t.weight * 100); if (!(t.weight > 0) || Math.abs(w - t.weight * 100) > 1e-6) throw new Error('weights must be positive with at most 2 decimals'); return BigInt(w); });
  if (weights.reduce((a, b) => a + b, 0n) !== 10_000n) throw new Error('weights must add to 100%');
  const mix = (pick: (t: (typeof targets)[number]) => string | null): string | null => {
    let total = 0n;
    for (const [i, t] of targets.entries()) { const v = pick(t); if (v === null || v === '') return null; total += centsToUnits(v) * weights[i]!; }
    return unitsToCents((total + 5_000n) / 10_000n);
  };
  return { input: mix((t) => t.input), cacheRead: mix((t) => t.cacheRead), cacheWrite5m: mix((t) => t.cacheWrite), cacheWrite1h: mix((t) => t.cacheWrite), output: mix((t) => t.output) };
}
