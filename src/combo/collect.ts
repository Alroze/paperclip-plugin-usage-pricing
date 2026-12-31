// Collector: every few minutes read OmniRoute's recent request log, price each finished request at what OmniRoute charges
// for the upstream model that served it, and add it to hourly totals per (key, combo). The log has no cost field and
// ignores offset/since filters, so each poll returns the newest ~200 rows and rows are de-duplicated by id.
import { PluginError, errorCode } from '../errors.ts';
import type { Host } from '../host.ts';
import { credentialProblem } from '../ledger/client.ts';
import { ORCA_COMBO_PREFIX } from '../orca/attribute.ts';
import { insertRequests } from '../orca/db.ts';
import { parseOrigin } from '../net/trusted-fetch.ts';
import { fetchAnalytics, fetchCallLogs, LOG_LIMIT, type Analytics, type CallRow } from '../sources/calllogs.ts';
import { getState, latestCatalog, setState } from '../store/db.ts';
import { addRow, catalogRate, effectiveRate, hourKey, HOUR_MS, rateFromAnalytics, rowNumerator, type AnalyticsRate, type Hours, type Rate } from './calc.ts';

export const STATE_KEY = 'combo:collector';
const RATES_KEY = 'combo:rates';
export const POLL_STALE_MS = 15 * 60_000;
const ID_KEEP_MS = 2 * HOUR_MS;
const HOURS_KEEP = 72;
const RATES_REFRESH_MS = HOUR_MS;

export interface CollectorState {
  v: 1;
  /** Hours earlier than this were not (fully) seen. */
  since: number;
  lastPoll: number | null; lastOk: number | null; newest: number;
  error: { code: string; at: number } | null;
  hours: Hours; ids: Record<string, number>;
  gaps: [number, number][];
  lastRows: number; lastNew: number;
}
export const freshState = (): CollectorState => ({ v: 1, since: 0, lastPoll: null, lastOk: null, newest: 0, error: null, hours: {}, ids: {}, gaps: [], lastRows: 0, lastNew: 0 });
export const loadCollector = async (host: Host, company: string): Promise<CollectorState> => ({ ...freshState(), ...(await getState<CollectorState>(host.db, company, STATE_KEY) ?? {}) });

export interface ManagementAuth { origin: string; key: string }
/** null when no management key is configured; throws a PluginError when it cannot be used. */
export async function managementAuth(host: Host, company: string): Promise<ManagementAuth | null> {
  const c = await host.config(company);
  if (!c.omnirouteManagementKey) return null;
  const problem = credentialProblem(c.omnirouteUrl, c.omnirouteManagementKey, c.omnirouteManagementKeyOrigin);
  if (problem === 'not_configured') return null;
  if (problem) throw new PluginError(problem, problem === 'address_changed' ? 'The OmniRoute address changed. Choose the management key again.' : 'The OmniRoute address is not valid.');
  let key: string;
  try { key = await host.resolveSecret(company, c.omnirouteManagementKey, 'omnirouteManagementKey'); } catch { throw new PluginError('secret_unavailable', 'The OmniRoute management key could not be read.'); }
  return { origin: parseOrigin(c.omnirouteUrl, { target: 'omniroute' }), key };
}

export interface Fetchers {
  logs: (auth: ManagementAuth) => Promise<CallRow[]>;
  analytics: (auth: ManagementAuth, fromMs: number, toMs: number) => Promise<Analytics>;
}
export const liveFetchers: Fetchers = {
  logs: (a) => fetchCallLogs(a.origin, a.key, LOG_LIMIT),
  analytics: (a, from, to) => fetchAnalytics(a.origin, a.key, from, to),
};

interface RatesState { at: number; models: Record<string, AnalyticsRate> }

/** Effective rates from OmniRoute's own analytics (last 24 h), for models the price list does not cover. */
async function analyticsRates(host: Host, company: string, auth: ManagementAuth, f: Fetchers, wanted: Set<string>): Promise<Map<string, Rate>> {
  const saved = await getState<RatesState>(host.db, company, RATES_KEY);
  let state = saved ?? { at: 0, models: {} };
  const missing = [...wanted].some((m) => !state.models[m]);
  if (missing && host.now() - state.at >= RATES_REFRESH_MS) {
    try {
      const a = await f.analytics(auth, host.now() - 24 * HOUR_MS, host.now());
      const models: Record<string, AnalyticsRate> = {};
      for (const m of a.models) {
        const r = effectiveRate(m);
        if (!r) continue;
        models[m.rawModel] = r; models[m.model] ??= r;
      }
      state = { at: host.now(), models: { ...state.models, ...models } };
      await setState(host.db, company, RATES_KEY, state, new Date(host.now()).toISOString());
    } catch (e) {
      host.log.warn('combo analytics rates failed', { code: errorCode(e) });
    }
  }
  return new Map(Object.entries(state.models).map(([k, v]) => [k, rateFromAnalytics(v)]));
}

export interface PollResult { ok: boolean; rows: number; added: number; error?: string }

/** Folds one response into the state. Pure apart from `rates`, so tests can drive it directly. */
export function absorb(s: CollectorState, rows: CallRow[], now: number, rateFor: (model: string) => Rate | null, limit = LOG_LIMIT): number {
  const oldest = rows.length ? Math.min(...rows.map((r) => r.at)) : null;
  const first = s.lastOk === null;
  if (first) s.since = oldest ?? now;
  // A full page whose oldest row is newer than the newest one seen before means rows in between were never returned.
  else if (oldest !== null && rows.length >= limit && oldest > s.newest) s.gaps.push([s.newest, oldest]);
  let added = 0;
  for (const r of rows) {
    // A request still running is a placeholder row; when it finishes OmniRoute shows a final row with its own id.
    if (r.active || r.status !== 200 || s.ids[r.id] !== undefined) continue;
    s.ids[r.id] = r.at;
    addRow(s.hours, r, rateFor(r.model));
    added++;
  }
  if (rows.length) s.newest = Math.max(s.newest, ...rows.map((r) => r.at));
  // prune
  for (const [id, at] of Object.entries(s.ids)) if (now - at > ID_KEEP_MS) delete s.ids[id];
  const keep = hourKey(now - HOURS_KEEP * HOUR_MS);
  for (const h of Object.keys(s.hours)) if (h < keep) delete s.hours[h];
  s.gaps = s.gaps.filter(([, b]) => b > now - HOURS_KEEP * HOUR_MS);
  return added;
}

/** The finished requests of orca-* combos in one log page, priced at what OmniRoute charges for the upstream model. */
export const orcaRequests = (rows: CallRow[], rateFor: (model: string) => Rate | null) => rows
  .filter((r) => !r.active && r.status === 200 && r.comboName?.startsWith(ORCA_COMBO_PREFIX))
  .map((r) => {
    const rate = rateFor(r.model);
    return { id: r.id, at: r.at, combo: r.comboName!, model: r.model, input: Math.max(0, r.tokens.in - r.tokens.cacheRead), cached: r.tokens.cacheRead, cacheWrite: r.tokens.cacheWrite, output: r.tokens.out, costNum: rate ? rowNumerator(r.tokens, rate).toString() : '0', unpriced: !rate };
  });

const running = new Map<string, Promise<PollResult>>();

export function pollCallLogs(host: Host, company: string, f: Fetchers = liveFetchers): Promise<PollResult> {
  const key = `${host.db.namespace}:${company}`;
  const going = running.get(key);
  if (going) return going;
  const p = poll(host, company, f).finally(() => running.delete(key));
  running.set(key, p);
  return p;
}

async function poll(host: Host, company: string, f: Fetchers): Promise<PollResult> {
  const now = host.now();
  const s = await loadCollector(host, company);
  let auth: ManagementAuth | null;
  try { auth = await managementAuth(host, company); } catch (e) { return fail(host, company, s, now, e); }
  if (!auth) return { ok: false, rows: 0, added: 0, error: 'not_configured' };
  let rows: CallRow[];
  try { rows = await f.logs(auth); } catch (e) { return fail(host, company, s, now, e); }
  const catalog = await latestCatalog(host.db, company, 'omniroute');
  const wanted = new Set(rows.filter((r) => r.status === 200 && !catalogRate(r.model, catalog)).map((r) => r.model));
  const fallback = wanted.size ? await analyticsRates(host, company, auth, f, wanted) : new Map<string, Rate>();
  const rateFor = (m: string) => catalogRate(m, catalog) ?? fallback.get(m) ?? null;
  const added = absorb(s, rows, now, rateFor);
  // Orca workers' requests are also kept one by one, to be attributed by time. Every row of the page is offered again
  // at each poll, so a failed write is retried and never counts twice. It does not hold up the combo totals.
  try {
    await insertRequests(host.db, company, orcaRequests(rows, rateFor));
  } catch (e) {
    host.log.warn('orca request log write failed', { code: errorCode(e) });
  }
  s.lastPoll = now; s.lastOk = now; s.error = null; s.lastRows = rows.length; s.lastNew = added;
  await setState(host.db, company, STATE_KEY, s, new Date(now).toISOString());
  return { ok: true, rows: rows.length, added };
}

async function fail(host: Host, company: string, s: CollectorState, now: number, e: unknown): Promise<PollResult> {
  const code = errorCode(e);
  host.log.warn('combo log poll failed', { code });
  s.lastPoll = now; s.error = { code, at: now };
  await setState(host.db, company, STATE_KEY, s, new Date(now).toISOString());
  return { ok: false, rows: 0, added: 0, error: code };
}

