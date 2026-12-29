// Pure arithmetic for combo reconciliation: pricing one logged request, hourly buckets, coverage, and splitting a total.
// Money is BigInt "units" (10^7 per cent). Token x rate sums are kept unrounded ("numerators", units x tokens) and divided
// by 1,000,000 only when shown, so no per-request rounding adds up.
import type { CallRow } from '../sources/calllogs.ts';
import type { PriceEntry } from '../pricing/types.ts';
import { centsToUnits } from '../pricing/money.ts';

export const HOUR_MS = 3_600_000;
export const PER_MILLION = 1_000_000n;

/** Units per million tokens. */
export interface Rate { input: bigint; cacheRead: bigint; cacheWrite: bigint; output: bigint; source: 'catalog' | 'analytics' }
export interface AnalyticsRate { input: string; cacheRead: string; output: string }

export const hourKey = (ms: number) => new Date(ms).toISOString().slice(0, 13);
export const hourStart = (key: string) => Date.parse(`${key}:00:00Z`);

/**
 * Catalog price for an upstream model id. Exact id first; then entries with the same last path segment
 * (OmniRoute lists "codex/gpt-6.2-sol", the log says "gpt-6.2-sol"). Combos and unpriced entries are skipped, and
 * two candidates with different prices are ambiguous, so none is used.
 */
export function catalogRate(model: string, catalog: Map<string, PriceEntry>): Rate | null {
  const usable = (e: PriceEntry | undefined): e is PriceEntry => !!e && !e.flags.combo && e.input !== null && e.output !== null;
  const exact = catalog.get(model);
  let found: PriceEntry[] = usable(exact) ? [exact] : [];
  if (!found.length) {
    const tail = model.split('/').pop()!;
    found = [...catalog.values()].filter((e) => usable(e) && e.modelKey.split('/').pop() === tail);
  }
  if (!found.length) return null;
  const key = (e: PriceEntry) => `${centsToUnits(e.input!)}|${centsToUnits(e.output!)}|${e.cacheRead ? centsToUnits(e.cacheRead) : ''}`;
  if (new Set(found.map(key)).size > 1) return null;
  const e = found[0]!;
  const input = centsToUnits(e.input!);
  return { input, output: centsToUnits(e.output!), cacheRead: e.cacheRead !== null ? centsToUnits(e.cacheRead) : input, cacheWrite: e.cacheWrite5m !== null ? centsToUnits(e.cacheWrite5m) : input, source: 'catalog' };
}

/** Fallback shape for a model the catalog does not price: cached input 0.1x, output 5x the input price. */
export const FALLBACK_WEIGHTS = { cacheRead: 10n, output: 5n };

/** One effective rate from OmniRoute's own cost and tokens for a window: cost / (fresh + 0.1 cached + 5 output). */
export function effectiveRate(a: { promptTokens: number; cachedTokens: number; completionTokens: number; costCents: string }): AnalyticsRate | null {
  const fresh = Math.max(0, a.promptTokens - a.cachedTokens);
  // weighted tokens x10, so 0.1 stays an integer
  const w = BigInt(fresh) * 10n + BigInt(a.cachedTokens) * 1n + BigInt(a.completionTokens) * 50n;
  if (w <= 0n) return null;
  const cost = centsToUnits(a.costCents);
  // units per million fresh-input tokens = cost * 1e6 * 10 / w
  const input = (cost * PER_MILLION * 10n) / w;
  return { input: input.toString(), cacheRead: (input / 10n).toString(), output: (input * FALLBACK_WEIGHTS.output).toString() };
}
export const rateFromAnalytics = (r: AnalyticsRate): Rate => ({ input: BigInt(r.input), cacheRead: BigInt(r.cacheRead), cacheWrite: BigInt(r.input), output: BigInt(r.output), source: 'analytics' });

/** Fresh input = in - cacheRead - cacheWrite (`in` includes both). Returns the unrounded numerator. */
export function rowNumerator(t: CallRow['tokens'], r: Rate): bigint {
  const fresh = Math.max(0, t.in - t.cacheRead - t.cacheWrite);
  return BigInt(fresh) * r.input + BigInt(t.cacheRead) * r.cacheRead + BigInt(t.cacheWrite) * r.cacheWrite + BigInt(t.out) * r.output;
}
export const numeratorToUnits = (n: bigint): bigint => (n + PER_MILLION / 2n) / PER_MILLION;

export interface ModelTotals { requests: number; tokensIn: number; tokensOut: number; cacheRead: number; costNum: string; unpriced: number; source: string }
export interface Bucket { requests: number; tokensIn: number; tokensOut: number; cacheRead: number; costNum: string; unpriced: number; models: Record<string, ModelTotals> }
/** hour -> api key name -> combo name ('' for none) -> totals */
export type Hours = Record<string, Record<string, Record<string, Bucket>>>;

export const emptyBucket = (): Bucket => ({ requests: 0, tokensIn: 0, tokensOut: 0, cacheRead: 0, costNum: '0', unpriced: 0, models: {} });

/** Adds one finished request. A null rate means the model has no price: it is counted and flagged, never silently free. */
export function addRow(hours: Hours, row: CallRow, rate: Rate | null): void {
  const b = ((hours[hourKey(row.at)] ??= {})[row.apiKeyName ?? ''] ??= {})[row.comboName ?? ''] ??= emptyBucket();
  const m = b.models[row.model] ??= { requests: 0, tokensIn: 0, tokensOut: 0, cacheRead: 0, costNum: '0', unpriced: 0, source: rate?.source ?? 'none' };
  const num = rate ? rowNumerator(row.tokens, rate) : 0n;
  for (const x of [b, m]) {
    x.requests++; x.tokensIn += row.tokens.in; x.tokensOut += row.tokens.out; x.cacheRead += row.tokens.cacheRead;
    x.costNum = (BigInt(x.costNum) + num).toString();
    if (!rate) x.unpriced++;
  }
  if (rate && m.source !== rate.source) m.source = m.source === 'none' ? rate.source : 'mixed';
}
export const bucketUnits = (b: Bucket): bigint => numeratorToUnits(BigInt(b.costNum));

export function bucketOf(hours: Hours, hour: string, key: string, combo: string): Bucket | null {
  return hours[hour]?.[key]?.[combo] ?? null;
}

export interface Coverage { since: number; lastOk: number | null; gaps: [number, number][] }
/** Whether every request of the hour was seen. Returns the reason when not. */
export function hourCoverage(c: Coverage, hour: string): { complete: true } | { complete: false; reason: 'before_collecting' | 'gap' | 'not_polled_yet' } {
  const from = hourStart(hour), to = from + HOUR_MS;
  if (from < c.since) return { complete: false, reason: 'before_collecting' };
  if (c.gaps.some(([a, b]) => a < to && b > from)) return { complete: false, reason: 'gap' };
  if (c.lastOk === null || c.lastOk < to + 60_000) return { complete: false, reason: 'not_polled_yet' };
  return { complete: true };
}

/** Splits `total` over the weights so the parts add up exactly (largest remainder). Zero weights get zero. */
export function distribute(total: bigint, weights: bigint[]): bigint[] {
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (sum <= 0n) return weights.map(() => 0n);
  const parts = weights.map((w) => (total * w) / sum);
  let left = total - parts.reduce((a, b) => a + b, 0n);
  const order = weights.map((w, i) => ({ i, rem: (total * w) % sum })).filter((x) => weights[x.i]! > 0n).sort((a, b) => (a.rem === b.rem ? a.i - b.i : a.rem > b.rem ? -1 : 1));
  for (let k = 0; left > 0n && order.length; k = (k + 1) % order.length, left--) parts[order[k]!.i]! += 1n;
  return parts;
}

/** Weight of a Paperclip event when its hour's cost is spread: input + 0.1 x cached + 8 x output (x10, integers). */
export const eventWeight = (e: { input: number; cached: number; output: number }): bigint => BigInt(Math.max(0, e.input)) * 10n + BigInt(Math.max(0, e.cached)) + BigInt(Math.max(0, e.output)) * 80n;
