// "Combo reconciliation": what OmniRoute charged per combo today next to what Paperclip recorded, and the state of the hours.
import { PluginError, errorCode } from '../errors.ts';
import type { Host } from '../host.ts';
import { parseOrigin } from '../net/trusted-fetch.ts';
import { centsToUnits, unitsToCents } from '../pricing/money.ts';
import { loadEvents } from '../store/db.ts';
import { bucketUnits, HOUR_MS, hourKey, numeratorToUnits } from './calc.ts';
import { loadCollector, managementAuth, POLL_STALE_MS } from './collect.ts';
import { loadRecon, type HourStatus } from './reconcile.ts';

export interface ComboLine {
  combo: string; reconciled: boolean; requests: number; actualCents: string;
  /** What Paperclip has recorded now for events of this model today (after any adjustment). */
  recordedCents: string | null;
  /** Net change this plugin made to today's closed hours. */
  adjustedCents: string | null;
  models: { model: string; requests: number; cents: string }[];
}
export interface HourLine { hour: string; combo: string; status: HourStatus; reason: string | null; actualCents: string; analyticsCents: string | null; adjusted: number }
export type ComboView =
  | { state: 'not_configured'; gatewayOrigin: string | null; keyId: null }
  | { state: 'ok' | 'stale' | 'error' | 'rejected' | 'waiting'; gatewayOrigin: string | null; keyId: string | null; lastPoll: number | null; lastOk: number | null; error: { code: string; message: string } | null; apiKey: string; combos: ComboLine[]; hours: HourLine[]; incomplete: number };

const MESSAGES: Record<string, string> = {
  management_key_rejected: 'OmniRoute did not accept the management key. Choose it again.',
  call_logs_unsupported: 'This OmniRoute does not offer the request log.',
  secret_unavailable: 'The plugin could not read the saved management key.',
  address_changed: 'The OmniRoute address changed. Choose the management key again.',
  bad_address: 'The OmniRoute address is not valid.',
};
const message = (code: string) => MESSAGES[code] ?? 'The request log could not be read.';

export async function comboView(host: Host, company: string): Promise<ComboView> {
  const c = await host.config(company);
  let gatewayOrigin: string | null = null;
  try { if (c.omnirouteUrl) gatewayOrigin = parseOrigin(c.omnirouteUrl, { target: 'omniroute' }); } catch { gatewayOrigin = null; }
  if (!c.omnirouteManagementKey) return { state: 'not_configured', gatewayOrigin, keyId: null };
  const s = await loadCollector(host, company);
  let error: { code: string; message: string } | null = s.error ? { code: s.error.code, message: message(s.error.code) } : null;
  if (!error) { try { await managementAuth(host, company); } catch (e) { error = { code: errorCode(e), message: e instanceof PluginError ? message(errorCode(e)) : 'The management key cannot be used.' }; } }
  const now = host.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const recon = await loadRecon(host, company);
  const combos = new Map<string, ComboLine>();
  const line = (combo: string, reconciled: boolean): ComboLine => {
    let l = combos.get(combo);
    if (!l) combos.set(combo, l = { combo, reconciled, requests: 0, actualCents: '0', recordedCents: null, adjustedCents: null, models: [] });
    return l;
  };
  for (const combo of c.reconcileCombos) line(combo, true);
  const actual = new Map<string, bigint>(), mix = new Map<string, Map<string, { requests: number; units: bigint }>>();
  for (const [hour, keys] of Object.entries(s.hours)) {
    if (!hour.startsWith(day)) continue;
    for (const [combo, b] of Object.entries(keys[c.reconcileApiKey] ?? {})) {
      if (!combo) continue;
      const l = line(combo, c.reconcileCombos.includes(combo));
      l.requests += b.requests;
      actual.set(combo, (actual.get(combo) ?? 0n) + bucketUnits(b));
      const m = mix.get(combo) ?? new Map();
      for (const [model, t] of Object.entries(b.models)) { const x = m.get(model) ?? { requests: 0, units: 0n }; x.requests += t.requests; x.units += numeratorToUnits(BigInt(t.costNum)); m.set(model, x); }
      mix.set(combo, m);
    }
  }
  const from = new Date(Date.parse(`${day}T00:00:00Z`)).toISOString(), to = new Date(Date.parse(`${day}T00:00:00Z`) + 24 * HOUR_MS).toISOString();
  const todays = c.reconcileCombos.length ? (await loadEvents(host.db, company, { from, to })).filter((e) => c.reconcileCombos.includes(e.model)) : [];
  for (const [combo, l] of combos) {
    l.actualCents = unitsToCents(actual.get(combo) ?? 0n);
    l.models = [...(mix.get(combo) ?? [])].map(([model, t]) => ({ model, requests: t.requests, cents: unitsToCents(t.units) })).sort((a, b) => b.requests - a.requests);
    if (!l.reconciled) continue;
    l.recordedCents = unitsToCents(todays.filter((e) => e.model === combo).reduce((a, e) => a + centsToUnits(e.costCents), 0n));
    const mine = Object.values(recon).filter((r) => r.combo === combo && r.hour.startsWith(day) && r.beforeUnits !== null && r.afterUnits !== null && (r.status === 'adjusted' || r.status === 'reconciled' || r.status === 'partial'));
    l.adjustedCents = mine.length ? signed(mine.reduce((a, r) => a + BigInt(r.afterUnits!) - BigInt(r.beforeUnits!), 0n)) : null;
  }
  const since = hourKey(now - 24 * HOUR_MS);
  const hours: HourLine[] = Object.values(recon).filter((r) => r.hour >= since).sort((a, b) => b.hour.localeCompare(a.hour) || a.combo.localeCompare(b.combo))
    .map((r) => ({ hour: r.hour, combo: r.combo, status: r.status, reason: r.reason ?? null, actualCents: unitsToCents(BigInt(r.actualUnits)), analyticsCents: r.cross ? unitsToCents(BigInt(r.cross.analyticsUnits)) : null, adjusted: r.adjusted }));
  const state = error ? (error.code === 'management_key_rejected' ? 'rejected' : 'error') : s.lastOk === null ? 'waiting' : now - s.lastOk > POLL_STALE_MS ? 'stale' : 'ok';
  return { state, gatewayOrigin, keyId: c.omnirouteManagementKey.secretId, lastPoll: s.lastPoll, lastOk: s.lastOk, error, apiKey: c.reconcileApiKey, combos: [...combos.values()], hours, incomplete: hours.filter((h) => h.status === 'incomplete').length };
}

/** A signed cents string: "-1.2345000" for a reduction. */
const signed = (units: bigint) => (units < 0n ? `-${unitsToCents(-units)}` : unitsToCents(units));
