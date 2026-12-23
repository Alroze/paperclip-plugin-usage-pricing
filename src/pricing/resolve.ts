// Turns one usage event into a price, in the order: manual override, Claude Code's own cost, the route's price source, else Unpriced.
import { calculate, type CacheWriteFamily, type Tokens } from './calculate.ts';
import { isGatewayRoute, routeKey, treatmentFor } from './classify.ts';
import { compareCents, usdToUnitsSafe } from './usd.ts';
import { unitsToCents } from './money.ts';
import type { Calc, Kind, Override, PriceEntry, Priced, Rates, RouteRule, Snapshot, SourceId, UsageEvent } from './types.ts';

export interface PricingContext {
  rules: Map<string, RouteRule>;
  overrides: Override[];
  /** Complete snapshots per source, oldest first. */
  snapshots: Record<SourceId, Snapshot[]>;
  /** The owner's answer for the whole gateway. */
  gatewayBilling?: Kind | 'ignore' | null;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The usageByModel part behind a `heartbeat:<run>:model:<i>` event, if its model matches. */
function modelPart(e: UsageEvent): Record<string, unknown> | null {
  const m = /:model:(\d+)$/.exec(e.idempotencyKey ?? '');
  if (!m) return null;
  const parts = e.usageJson?.usageByModel;
  const part = Array.isArray(parts) ? obj(parts[Number(m[1])]) : {};
  return part.model === e.model ? part : null;
}
const isFinal = (e: UsageEvent) => /:final$/.test(e.idempotencyKey ?? '');

export function tokensOf(e: UsageEvent): Tokens {
  let input = e.inputTokens;
  // Old OpenAI rows without a receipt include cache reads in input.
  if (!e.hasReceipt && e.provider === 'openai' && !e.model.startsWith('openai/')) input = Math.max(0, input - e.cachedInputTokens);
  const usage = isFinal(e) ? obj(e.usageJson) : obj(modelPart(e)?.usage);
  return { input, cached: e.cachedInputTokens, cacheWrite: count(usage.cacheWriteTokens), output: e.outputTokens };
}

/** Claude Code's own API-equivalent cost in cents, when it is usable for this event. */
export function reportedCents(e: UsageEvent): string | null {
  if (e.billingType !== 'subscription_included' || e.provider !== 'anthropic') return null;
  const u = obj(e.usageJson);
  if (u.accountingReceiptUnavailable === true || u.accountingCaptureFailed === true) return null;
  let usd: unknown = null;
  if (isFinal(e)) usd = u.cacheAdjustedCostUsd ?? u.costUsdExact ?? u.costUsd;
  else usd = modelPart(e)?.costUsd;
  const units = usdToUnitsSafe(usd);
  return units !== null && units > 0n ? unitsToCents(units) : null;
}

export function overrideFor(ctx: PricingContext, e: { provider: string; biller: string; model: string; occurredAt: string }): Override | null {
  const at = Date.parse(e.occurredAt);
  return ctx.overrides
    .filter((o) => o.provider === e.provider && o.biller === e.biller && o.model === e.model
      && (o.effectiveFrom === null || Date.parse(o.effectiveFrom) <= at) && (o.effectiveTo === null || at < Date.parse(o.effectiveTo)))
    // the newest edit wins
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
}

/** Snapshot in force at `at`; before the first snapshot the earliest one is used. */
export function snapshotAt(list: Snapshot[], at: string): { snapshot: Snapshot; early: boolean } | null {
  if (!list.length) return null;
  const t = Date.parse(at);
  let found: Snapshot | null = null;
  for (const s of list) if (Date.parse(s.effectiveFrom) <= t) found = s;
  return found ? { snapshot: found, early: false } : { snapshot: list[0]!, early: true };
}

/** Exact id, then the id without a trailing -YYYYMMDD. No fuzzy or family matching. */
export function lookupEntry(snapshot: Snapshot, key: string): PriceEntry | null {
  return snapshot.entries.get(key) ?? snapshot.entries.get(key.replace(/-\d{8}$/, '')) ?? null;
}

function family(e: UsageEvent, key: string): CacheWriteFamily {
  return e.provider === 'anthropic' || /(^|\/)claude-/.test(key) ? 'anthropic' : 'openai';
}

function mixedModels(e: UsageEvent): boolean {
  const parts = e.usageJson?.usageByModel;
  return isFinal(e) && Array.isArray(parts) && new Set(parts.map((p) => obj(p).model)).size > 1;
}
const cumulative = (e: UsageEvent) => { const u = obj(e.usageJson); return !u.usageSource && u.sessionReused === true && e.provider === 'openai'; };

export interface CatalogHit { source: SourceId; snapshot: Snapshot; early: boolean; entry: PriceEntry; key: string }
const complete = (entry: PriceEntry | null) => !!entry && entry.input !== null && entry.output !== null;

/**
 * The catalog entry for one event. A gateway model is read from OmniRoute when connected; without a price there, the
 * public list is tried by the exact model id.
 */
export function catalogFor(e: UsageEvent, ctx: PricingContext, rule: RouteRule | undefined): CatalogHit | null {
  const gateway = isGatewayRoute(e);
  const source: SourceId = rule?.priceSource ?? (gateway && ctx.snapshots.omniroute.length ? 'omniroute' : 'litellm');
  const key = rule?.priceKey || e.model;
  const at = (id: SourceId, find: (s: Snapshot) => PriceEntry | null): CatalogHit | null => {
    const found = snapshotAt(ctx.snapshots[id], e.occurredAt);
    const entry = found && find(found.snapshot);
    return found && entry ? { source: id, ...found, entry, key } : null;
  };
  // A gateway id is only matched exactly in the public list: another id there is another model.
  const exact = (s: Snapshot) => s.entries.get(key) ?? null;
  const first = at(source, gateway && source === 'litellm' ? exact : (s) => lookupEntry(s, key));
  if (!gateway || source === 'litellm' || (first && complete(first.entry))) return first;
  // The public list keeps only Claude and OpenAI plus models already in use, so a model seen for the first time is
  // in newer lists only. The oldest list that has it is then used.
  let fallback = at('litellm', exact);
  if (!fallback) {
    const later = ctx.snapshots.litellm.find((s) => exact(s));
    if (later) fallback = { source: 'litellm', snapshot: later, early: true, entry: exact(later)!, key };
  }
  return fallback && complete(fallback.entry) ? fallback : first;
}

export function price(e: UsageEvent, ctx: PricingContext): Priced {
  const rule = ctx.rules.get(routeKey(e));
  const { treatment, basis } = treatmentFor(e, rule, ctx.gatewayBilling ?? null);
  if (treatment === 'ignore') return { status: 'ignored' };
  const tokens = tokensOf(e);
  const kind = treatment === 'unpriced_by_choice' ? null : treatment;
  const unpriced = (reason: Extract<Priced, { status: 'unpriced' }>['reason']): Priced => ({ status: 'unpriced', kind, reason });
  if (treatment === 'unpriced_by_choice') return unpriced('not_priced_by_choice');
  if (kind === null) return unpriced('route_not_configured');
  if (tokens.cacheWrite !== null && tokens.cacheWrite > tokens.input) return unpriced('invalid_tokens');

  const done = (calc: Omit<Calc, 'kind' | 'tokens' | 'basis'>): Priced => ({ status: 'priced', calc: { ...calc, kind, tokens, basis } });
  const fromRates = (rates: Rates, fam: CacheWriteFamily, meta: Pick<Calc, 'source' | 'sourceDate' | 'snapshotId' | 'confidence'> & { notes: string[] }): Priced => {
    const r = calculate(tokens, rates, fam);
    if (!r.ok) return unpriced(r.reason);
    const confidence = meta.confidence === 'list' && r.upper ? 'upper' : meta.confidence;
    return done({ ...meta, confidence, amountCents: r.amountCents, rates: r.used, notes: [...meta.notes, ...r.notes] });
  };

  const override = overrideFor(ctx, e);
  if (override) {
    // A manual rate is taken as written: its cache-write rate applies to reported cache writes, else all input is at the input rate.
    return fromRates(override, 'openai', { source: 'manual', sourceDate: override.createdAt.slice(0, 10), snapshotId: null, confidence: 'manual', notes: override.blend ? ['Manual blend of several models.'] : [] });
  }

  const reported = reportedCents(e);
  if (reported) return done({ source: 'claude-code', sourceDate: null, snapshotId: null, confidence: 'reported', amountCents: reported, rates: null, notes: ['Cost reported by Claude Code for this run.'] });

  // A route the operator priced manually has no catalog fallback.
  if (rule?.priceMode === 'override') return unpriced('model_not_found');
  if (mixedModels(e)) return unpriced('mixed_models');
  if (cumulative(e)) return unpriced('cumulative_usage');
  const hit = catalogFor(e, ctx, rule);
  if (!hit) return unpriced('model_not_found');
  const { entry, key, source } = hit;
  const found = hit;
  if (entry.input === null || entry.output === null) return unpriced(entry.flags.auto ? 'combo_auto' : 'no_price_in_catalog');
  const free = compareCents(entry.input, '0') === 0 && compareCents(entry.output, '0') === 0;
  if (free && !rule?.confirmedFree) return unpriced('no_price_in_catalog');
  const notes: string[] = [];
  const date = found.snapshot.fetchedAt.slice(0, 10);
  if (found.early) notes.push(`Priced with rates from ${date}.`);
  if (entry.flags.tiers) notes.push('Could be higher for long requests.');
  if (entry.flags.combo) notes.push("OmniRoute gives only the price of the combo's first model. Fallbacks may cost more or less.");
  return fromRates(entry, family(e, key), { source, sourceDate: date, snapshotId: found.snapshot.id, confidence: entry.flags.combo ? 'combo' : 'list', notes });
}
