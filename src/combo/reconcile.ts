// Reconciler: for each closed hour, replace the list-price cost of a combo model's events with what OmniRoute actually
// charged for that combo in that hour (the collector's totals), spread over the hour's events by token weight.
import { createHash } from 'node:crypto';
import { errorCode } from '../errors.ts';
import type { Host } from '../host.ts';
import { paperclipAuth, paperclipRequest, type PaperclipAuth } from '../ledger/client.ts';
import { PACE_MS } from '../ledger/recorder.ts';
import { centsToUnits, unitsToCents } from '../pricing/money.ts';
import { tokensOf } from '../pricing/resolve.ts';
import type { UsageEvent } from '../pricing/types.ts';
import { getState, loadEvents, setState } from '../store/db.ts';
import { bucketOf, bucketUnits, distribute, eventWeight, HOUR_MS, hourCoverage, hourKey, hourStart, numeratorToUnits, type Bucket } from './calc.ts';
import { liveFetchers, loadCollector, managementAuth, type CollectorState, type Fetchers, type ManagementAuth } from './collect.ts';

export const RECON_KEY = 'combo:recon';
export const SETTLE_MS = 5 * 60_000;
export const LOOKBACK_HOURS = 48;
const MAX_SENDS = 500;
const DEADLINE_MS = 4 * 60_000;
/** An hour whose key total differs from OmniRoute's analytics by more than this is not adjusted. */
export const CROSS_ABS_UNITS = 5n * 10_000_000n; // 5 cents
export const CROSS_PCT = 15n;
/** An hour with a short hole in the request log is still adjusted when the key total is this close to OmniRoute's analytics. */
export const GAP_CROSS_PCT = 5n;
export const GAP_MAX_MS = 5 * 60_000;

export type HourStatus = 'reconciled' | 'adjusted' | 'partial' | 'incomplete' | 'no_log' | 'no_events' | 'unpriced_model' | 'mismatch' | 'rejected';
export interface Cross { analyticsUnits: string; collectorUnits: string }
export interface HourRecord {
  hour: string; combo: string; status: HourStatus; at: number; reason?: string;
  requests: number; actualUnits: string;
  /** Paperclip's cost for the events before the first adjustment, and now. */
  beforeUnits: string | null; afterUnits: string | null; events: number; adjusted: number;
  models: Record<string, { requests: number; units: string }>;
  cross: Cross | null;
}
export type ReconState = Record<string, HourRecord>;
const slot = (hour: string, combo: string) => `${hour}|${combo}`;
export const loadRecon = async (host: Host, company: string): Promise<ReconState> => await getState<ReconState>(host.db, company, RECON_KEY) ?? {};

export const versionFor = (hour: string) => `usage-pricing/1:billed:omniroute_call_logs:${hour.replace(/[-T]/g, '')}`;

function mixText(b: Bucket): string {
  const total = Object.values(b.models).reduce((a, m) => a + BigInt(m.costNum), 0n);
  return Object.entries(b.models).sort((x, y) => (BigInt(y[1].costNum) > BigInt(x[1].costNum) ? 1 : -1))
    .map(([m, t]) => `${m} ${t.requests} req ${total > 0n ? Math.round(Number(BigInt(t.costNum) * 100n / total)) : 0}% of cost`).join('; ');
}
const usd = (units: bigint) => `$${(Number(units) / 1e9).toFixed(4)}`;

export interface AdjustmentPlan { eventId: string; expected: string; corrected: string; body: Record<string, unknown> }

/** Spreads `actual` over the events; returns only the events whose cost would change. */
export function planAdjustments(events: UsageEvent[], actual: bigint, hour: string, combo: string, b: Bucket, gapNote = ''): AdjustmentPlan[] {
  const weights = events.map((e) => { const t = tokensOf(e); return eventWeight({ input: t.input, cached: t.cached, output: t.output }); });
  const parts = distribute(actual, weights);
  const evidence = `OmniRoute request log, combo ${combo}, hour ${hour}:00Z: ${b.requests} requests, OmniRoute charged ${usd(actual)}, spread over ${events.length} events by tokens (input + 0.1 cached + 8 output). Upstream mix: ${mixText(b)}.${gapNote} Not an invoice.`.slice(0, 1000);
  const out: AdjustmentPlan[] = [];
  events.forEach((e, i) => {
    const corrected = unitsToCents(parts[i]!);
    if (centsToUnits(e.costCents) === parts[i]!) return; // already at its share
    const tag = createHash('sha256').update(`${e.costCents}|${corrected}`).digest('hex').slice(0, 10);
    out.push({
      eventId: e.id, expected: e.costCents, corrected,
      body: {
        // one key per event, hour and (before, after) pair: a retry sends the same body, a later change gets its own key
        idempotencyKey: `usage-pricing:omniroute-reconcile:${e.id}:${hour.replace(/[-T]/g, '')}:${tag}`,
        expectedCents: e.costCents, correctedCents: corrected,
        reason: 'Usage Pricing: cost reconciled with what OmniRoute charged for this combo in this hour, from its request log. Not an invoice.',
        pricing: { source: 'rate_card', version: versionFor(hour), evidence },
      },
    });
  });
  return out;
}

type Sent = 'ok' | 'skipped' | 'retry' | 'rejected' | { throttled: number };
async function send(host: Host, company: string, auth: PaperclipAuth, p: AdjustmentPlan): Promise<Sent> {
  let res;
  try { res = await paperclipRequest(host, company, auth, 'POST', `/api/companies/${company}/accounting/events/${p.eventId}/adjustments`, JSON.stringify(p.body)); } catch { return 'retry'; }
  if (res.status === 200 || res.status === 201) return 'ok';
  if (res.status === 401 || res.status === 403) return 'rejected';
  if (res.status === 429) return { throttled: Math.min(res.retryAfterSeconds ?? 5, 60) * 1000 };
  if (res.status === 409) {
    const [event] = await loadEvents(host.db, company, { ids: [p.eventId] });
    if (event && centsToUnits(event.costCents) === centsToUnits(p.corrected)) return 'ok';
    return 'skipped'; // changed elsewhere; the next run plans from the new cost
  }
  if (res.status >= 500) return 'retry';
  return 'skipped';
}

/** Milliseconds of the hour that fall inside a recorded hole of the request log. */
export function holeMs(gaps: [number, number][], hour: string): number {
  const from = hourStart(hour), to = from + HOUR_MS;
  return gaps.reduce((t, [a, b]) => t + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0);
}

export interface ReconcileResult { hours: number; adjusted: number; skipped: number; error?: string }

export async function reconcileCombos(host: Host, company: string, f: Fetchers = liveFetchers): Promise<ReconcileResult> {
  const started = host.now();
  const result: ReconcileResult = { hours: 0, adjusted: 0, skipped: 0 };
  const config = await host.config(company);
  if (!config.reconcileCombos.length) return result;
  let mgmt: ManagementAuth | null;
  try { mgmt = await managementAuth(host, company); } catch (e) { return { ...result, error: errorCode(e) }; }
  if (!mgmt) return { ...result, error: 'not_configured' };
  const s = await loadCollector(host, company);
  const recon = await loadRecon(host, company);
  let auth: PaperclipAuth | null = null;
  try { auth = await paperclipAuth(host, company); } catch (e) { result.error = errorCode(e); }
  const now = host.now();
  const hours = Object.keys(s.hours).filter((h) => hourStart(h) + HOUR_MS <= now - SETTLE_MS && hourStart(h) >= now - LOOKBACK_HOURS * HOUR_MS).sort();
  const analytics = new Map<string, Awaited<ReturnType<Fetchers['analytics']>> | null>();
  let sends = 0, stop = false;
  for (const hour of hours) {
    for (const combo of config.reconcileCombos) {
      if (stop) break;
      const prev = recon[slot(hour, combo)];
      const rec = await reconcileHour({ host, company, s, mgmt, auth, f, analytics, apiKey: config.reconcileApiKey, hour, combo, prev, budget: () => sends < MAX_SENDS && host.now() - started < DEADLINE_MS, count: () => { sends++; } });
      if (!rec) continue;
      recon[slot(hour, combo)] = rec;
      result.hours++; result.adjusted += rec.adjusted;
      if (rec.status === 'rejected') stop = true;
      if (rec.status === 'incomplete' || rec.status === 'mismatch' || rec.status === 'no_log') result.skipped++;
    }
  }
  const keep = hourKey(now - 72 * HOUR_MS);
  for (const k of Object.keys(recon)) if (k.split('|')[0]! < keep) delete recon[k];
  await setState(host.db, company, RECON_KEY, recon, new Date(host.now()).toISOString());
  return result;
}

interface HourCtx {
  host: Host; company: string; s: CollectorState; mgmt: ManagementAuth; auth: PaperclipAuth | null; f: Fetchers;
  analytics: Map<string, Awaited<ReturnType<Fetchers['analytics']>> | null>; apiKey: string; hour: string; combo: string; prev: HourRecord | undefined;
  budget: () => boolean; count: () => void;
}

/** null when there is nothing to say: no events and no logged requests for this combo in the hour. */
async function reconcileHour(x: HourCtx): Promise<HourRecord | null> {
  const { host, s, hour, combo } = x;
  const b = bucketOf(s.hours, hour, x.apiKey, combo);
  const base: HourRecord = {
    hour, combo, status: 'incomplete', at: host.now(), requests: b?.requests ?? 0, actualUnits: b ? bucketUnits(b).toString() : '0',
    beforeUnits: x.prev?.beforeUnits ?? null, afterUnits: x.prev?.afterUnits ?? null, events: x.prev?.events ?? 0, adjusted: 0,
    models: b ? Object.fromEntries(Object.entries(b.models).map(([m, t]) => [m, { requests: t.requests, units: numeratorToUnits(BigInt(t.costNum)).toString() }])) : {},
    cross: x.prev?.cross ?? null,
  };
  const events = (await loadEvents(host.db, x.company, { from: new Date(hourStart(hour)).toISOString(), to: new Date(hourStart(hour) + HOUR_MS).toISOString() })).filter((e) => e.model === combo);
  if (!events.length && !b) return null;
  const cov = hourCoverage(s, hour);
  const holes = cov.complete ? 0 : holeMs(s.gaps, hour);
  // A short hole (a burst filled the log page between two polls) is tolerated when OmniRoute's own analytics agree.
  const tolerated = !cov.complete && cov.reason === 'gap' && holes <= GAP_MAX_MS;
  if (!cov.complete && !tolerated) return { ...base, status: 'incomplete', reason: cov.reason };
  if (!b) return { ...base, status: 'no_log', reason: 'no_requests_for_combo' };
  if (b.unpriced > 0) return { ...base, status: 'unpriced_model', reason: `${b.unpriced}_requests_without_price` };
  const current = events.reduce((a, e) => a + centsToUnits(e.costCents), 0n);
  const before = x.prev?.beforeUnits ?? current.toString();
  if (!events.length) return { ...base, status: 'no_events', events: 0 };
  const actual = bucketUnits(b);
  let gapNote = '';
  if (tolerated) {
    const c = await crossCheck(x, hour);
    if (!c) return { ...base, status: 'incomplete', reason: 'gap' };
    const a = BigInt(c.analyticsUnits), m = BigInt(c.collectorUnits);
    const d = a > m ? a - m : m - a;
    if (d * 100n > a * GAP_CROSS_PCT) return { ...base, cross: c, status: 'incomplete', reason: 'gap' };
    gapNote = ` The log had a hole of ${Math.round(holes / 1000)} s this hour; the total is within ${GAP_CROSS_PCT}% of OmniRoute analytics.`;
  }
  const plan = planAdjustments(events, actual, hour, combo, b, gapNote);
  const done = { ...base, events: events.length, beforeUnits: before, afterUnits: current.toString() };
  if (!plan.length) return { ...done, status: 'reconciled', afterUnits: current.toString() };

  // Cross-check against OmniRoute's own analytics for the whole key in this hour before changing anything.
  const cross = await crossCheck(x, hour);
  if (cross) {
    const diff = BigInt(cross.analyticsUnits) > BigInt(cross.collectorUnits) ? BigInt(cross.analyticsUnits) - BigInt(cross.collectorUnits) : BigInt(cross.collectorUnits) - BigInt(cross.analyticsUnits);
    if (diff > CROSS_ABS_UNITS && diff * 100n > BigInt(cross.analyticsUnits) * CROSS_PCT) return { ...done, cross, status: 'mismatch', reason: 'differs_from_analytics' };
  }
  if (!x.auth) return { ...done, cross, status: 'incomplete', reason: 'paperclip_key_missing' };
  let adjusted = 0, status: HourStatus = 'adjusted', reason: string | undefined;
  for (const p of plan) {
    if (!x.budget()) { status = 'partial'; reason = 'run_limit'; break; }
    x.count();
    let r = await send(host, x.company, x.auth, p);
    if (typeof r === 'object') { await host.sleep(r.throttled); r = await send(host, x.company, x.auth, p); }
    if (r === 'ok') adjusted++;
    else if (r === 'rejected') { status = 'rejected'; reason = 'paperclip_key_rejected'; break; }
    else if (r === 'retry' || typeof r === 'object') { status = 'partial'; reason = 'will_retry'; break; }
    else if (r === 'skipped') { status = 'partial'; reason = 'changed_elsewhere'; }
    await host.sleep(PACE_MS);
  }
  const after = (await loadEvents(host.db, x.company, { ids: events.map((e) => e.id) })).reduce((a, e) => a + centsToUnits(e.costCents), 0n);
  return { ...done, cross, status, reason, adjusted, afterUnits: after.toString() };
}

async function crossCheck(x: HourCtx, hour: string): Promise<Cross | null> {
  if (!x.analytics.has(hour)) {
    try { x.analytics.set(hour, await x.f.analytics(x.mgmt, hourStart(hour), hourStart(hour) + HOUR_MS)); } catch (e) { x.host.log.warn('combo analytics cross-check failed', { code: errorCode(e) }); x.analytics.set(hour, null); }
  }
  const a = x.analytics.get(hour);
  const key = a?.keys.find((k) => k.name === x.apiKey);
  if (!a || !key) return null;
  const mine = Object.values(x.s.hours[hour]?.[x.apiKey] ?? {}).reduce((acc, b) => acc + bucketUnits(b), 0n);
  return { analyticsUnits: centsToUnits(key.costCents).toString(), collectorUnits: mine.toString() };
}

