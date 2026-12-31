// Orca workers' usage: ask the Orca plugin which workers ran, price what they used, report it back for the Orca pages,
// and (only when automatic recording is on) add it to Paperclip as cost events, one per worker, model and closed hour.
import { PluginError, errorCode } from '../errors.ts';
import type { Host } from '../host.ts';
import { checkBudgets } from '../ledger/budget-check.ts';
import { paperclipAuth, paperclipRequest, type PaperclipAuth } from '../ledger/client.ts';
import { PACE_MS, TICK_DEADLINE_MS, TICK_MAX } from '../ledger/recorder.ts';
import { HOUR_MS, hourKey, hourStart } from '../combo/calc.ts';
import { loadSettings, patchSettings, type Settings } from '../settings.ts';
import { getState, loadSnapshots, releaseLease, setState, takeLease } from '../store/db.ts';
import { attribute, UNATTRIBUTED, type OrcaWorker } from './attribute.ts';
import { claimCosts, pendingCosts, pruneRequests, requestGroups, setCost, type NewCost } from './db.ts';
import { fromShare, priceTranscript, type TranscriptUsage, type UsageRow } from './price.ts';

export const ORCA_API = '/api/plugins/mzaferyahsi.orca/api/usage';
export const STATE_KEY = 'orca:sync';
const DAY = 24 * HOUR_MS;
const WINDOW_MS = 7 * DAY;
const KEEP_MS = 14 * DAY;
const CHUNK = 500;
const INT_MAX = 2_147_483_647;
const EXPORT_TIMEOUT_MS = 60_000;

export interface OrcaState {
  /** Hours before this one are shown but never recorded: no back-dating into budgets. */
  since: string;
  lastOk: number | null; error: { code: string; at: number } | null;
  workers: number; rows: number; unattributedRequests: number;
}

export interface OrcaExport { workers: OrcaWorker[]; usage: TranscriptUsage[]; partial: boolean }
const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

export function parseExport(doc: unknown): OrcaExport {
  const j = doc as { workers?: unknown; usage?: unknown; partial?: unknown } | null;
  if (!j || !Array.isArray(j.workers) || !Array.isArray(j.usage)) throw new PluginError('bad_response', 'The Orca bridge did not return its workers.');
  const workers = (j.workers as OrcaWorker[]).filter((w) => w && typeof w.id === 'string' && typeof w.agentId === 'string' && typeof w.issueId === 'string' && typeof w.launchedAt === 'number');
  const usage = (j.usage as TranscriptUsage[]).filter((u) => u && typeof u.workerId === 'string' && /^\d{4}-\d\d-\d\dT\d\d$/.test(u.hour) && typeof u.model === 'string' && u.model)
    .map((u) => ({ workerId: u.workerId, hour: u.hour, model: u.model.slice(0, 120), requests: count(u.requests), input: count(u.input), cached: count(u.cached), cacheWrite5m: count(u.cacheWrite5m), cacheWrite1h: count(u.cacheWrite1h), output: count(u.output) }));
  return { workers, usage, partial: j.partial === true };
}

/** null: the gateway's usage is set to be ignored, so it is shown as billed and not recorded. */
const gatewayKind = (s: Settings) => (s.gatewayBilling === 'ignore' ? null : s.gatewayBilling ?? 'billed');

export async function usageRows(host: Host, company: string, data: OrcaExport, from: string): Promise<UsageRow[]> {
  const settings = await loadSettings(host, company);
  const billing = gatewayKind(settings) ?? 'billed';
  const rows = attribute(await requestGroups(host.db, company, `${from}:00:00Z`), data.workers, host.now()).map((s) => fromShare(s, billing));
  const kinds = new Map(data.workers.map((w) => [w.id, w.agentKind]));
  const transcripts = data.usage.filter((u) => u.hour >= from && (kinds.get(u.workerId) === 'claude' || kinds.get(u.workerId) === 'codex'));
  if (transcripts.length) {
    const snapshots = await loadSnapshots(host.db, company, [...new Set(transcripts.map((u) => u.model))]);
    for (const u of transcripts) {
      const source = kinds.get(u.workerId) as 'claude' | 'codex';
      rows.push(priceTranscript(u, source, source === 'claude' ? 'notional' : billing, snapshots));
    }
  }
  return rows;
}

/** The cost events of closed, settled hours. A row without a worker, or before recording began, is left out. */
export function costsFor(rows: UsageRow[], workers: OrcaWorker[], o: { now: number; settleMinutes: number; since: string }): NewCost[] {
  const byId = new Map(workers.map((w) => [w.id, w]));
  const out: NewCost[] = [];
  for (const r of rows) {
    const w = byId.get(r.workerId);
    if (!w || r.hour < o.since || hourStart(r.hour) + HOUR_MS > o.now - o.settleMinutes * 60_000) continue;
    if (r.input + r.cached + r.output === 0) continue;
    const provider = r.source === 'claude' ? 'anthropic' : 'omniroute';
    const model = r.model.slice(0, 120);
    const key = `usage-pricing:orca:${r.workerId}:${r.hour}:${model}`.slice(0, 200);
    const occurredAt = `${r.hour}:59:59.000Z`;
    const how = r.source === 'omniroute' ? `OmniRoute request log, combo ${model}: ${r.requests} requests${r.estimated ? ', split evenly between workers running at the same time' : ''}`
      : `${r.source === 'claude' ? 'Claude Code transcript' : 'Codex session file'}: ${r.requests} model calls at list price`;
    out.push({
      key, occurredAt, kind: r.billing, amountCents: r.costCents,
      body: {
        idempotencyKey: key, agentId: w.agentId, issueId: w.issueId, projectId: w.projectId,
        provider, biller: provider, billingType: r.source === 'claude' ? 'subscription_included' : 'metered_api',
        costStatus: r.unpriced >= r.requests ? 'unpriced' : 'estimated', model,
        inputTokens: Math.min(r.input, INT_MAX), cachedInputTokens: Math.min(r.cached, INT_MAX), outputTokens: Math.min(r.output, INT_MAX),
        costCents: r.costCents, occurredAt,
        pricingProvenance: {
          source: 'rate_card', version: `usage-pricing/1:${r.billing}:orca:${r.source}`,
          evidence: `Orca worker on ${w.issueIdentifier}, hour ${r.hour}:00Z. ${how}.${r.unpriced ? ` ${r.unpriced} without a price, counted as 0.` : ''} Estimate, not an invoice.`.slice(0, 1000),
        },
      },
    });
  }
  return out;
}

async function send(host: Host, company: string, auth: PaperclipAuth): Promise<void> {
  const started = host.now();
  let errors = 0;
  for (const c of await pendingCosts(host.db, company, TICK_MAX)) {
    if (host.now() - started >= TICK_DEADLINE_MS || errors >= 5) return;
    const at = () => new Date(host.now()).toISOString();
    let res;
    try { res = await paperclipRequest(host, company, auth, 'POST', `/api/companies/${company}/cost-events`, JSON.stringify(c.body)); }
    catch (e) { errors++; await setCost(host.db, company, c.key, 'pending', at(), { error: errorCode(e) }); continue; }
    if (res.status === 200 || res.status === 201) {
      errors = 0;
      const id = (res.json as { id?: unknown } | null)?.id;
      await setCost(host.db, company, c.key, 'recorded', at(), { eventId: typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id : null });
    } else if (res.status === 401 || res.status === 403) {
      await setState(host.db, company, 'paperclipRejected', { secretId: auth.secretId, at: at() }, at());
      await patchSettings(host, company, { autoRecord: false });
      return;
    } else if (res.status === 429) return;
    else if (res.status >= 500) { errors++; await setCost(host.db, company, c.key, 'pending', at(), { error: `http_${res.status}` }); }
    // the key was already used for another receipt: the event exists, nothing is added twice
    else await setCost(host.db, company, c.key, res.status === 409 ? 'superseded' : 'failed', at(), { error: `http_${res.status}` });
    await host.sleep(PACE_MS);
  }
}

async function record(host: Host, company: string, auth: PaperclipAuth, rows: UsageRow[], workers: OrcaWorker[], since: string): Promise<void> {
  if (await getState(host.db, company, 'paperclipRejected')) return;
  const settings = await loadSettings(host, company);
  if (settings.autoRecord) {
    const budgets = await checkBudgets(host, company);
    if (budgets.ok) {
      const pauseNotional = settings.notionalPaused || (settings.pauseOnBudget && budgets.any);
      const wanted = rows.filter((r) => (r.billing === 'notional' ? !pauseNotional : true) && !(r.source !== 'claude' && gatewayKind(settings) === null));
      const costs = costsFor(wanted, workers, { now: host.now(), settleMinutes: (await host.config(company)).settleMinutes, since });
      await claimCosts(host.db, company, costs, new Date(host.now()).toISOString());
    }
  }
  // Saved bodies are sent even when recording was switched off meanwhile, like every other unfinished write.
  await send(host, company, auth);
}

/** Does nothing without the Paperclip key; reports only an error code when the Orca bridge is not there. */
export async function orcaSync(host: Host, company: string): Promise<OrcaState | null> {
  const auth = await paperclipAuth(host, company);
  if (!auth) return null;
  const now = host.now();
  const saved = await getState<OrcaState>(host.db, company, STATE_KEY);
  const state: OrcaState = saved ?? { since: hourKey(now), lastOk: null, error: null, workers: 0, rows: 0, unattributedRequests: 0 };
  const save = () => setState(host.db, company, STATE_KEY, state, new Date(host.now()).toISOString());
  const owner = host.uuid();
  if (!await takeLease(host.db, company, owner, now, TICK_DEADLINE_MS)) return state;
  try {
    const from = hourKey(now - WINDOW_MS);
    const res = await paperclipRequest(host, company, auth, 'GET', `${ORCA_API}/workers?companyId=${company}&since=${from}:00:00Z`, undefined, { timeoutMs: EXPORT_TIMEOUT_MS });
    if (res.status !== 200) throw new PluginError(res.status === 404 ? 'orca_not_available' : `http_${res.status}`, 'The Orca bridge did not answer.');
    const data = parseExport(res.json);
    const rows = await usageRows(host, company, data, from);
    for (let i = 0; i === 0 || i < rows.length; i += CHUNK) {
      const sent = await paperclipRequest(host, company, auth, 'POST', ORCA_API, JSON.stringify({ companyId: company, ...(i === 0 && !data.partial ? { replaceFrom: from } : {}), rows: rows.slice(i, i + CHUNK) }));
      if (sent.status !== 200) throw new PluginError(`http_${sent.status}`, 'The Orca bridge did not take the usage.');
    }
    await record(host, company, auth, rows, data.workers, state.since);
    await pruneRequests(host.db, company, new Date(now - KEEP_MS).toISOString());
    Object.assign(state, { lastOk: now, error: null, workers: data.workers.length, rows: rows.length, unattributedRequests: rows.filter((r) => r.workerId === UNATTRIBUTED).reduce((a, r) => a + r.requests, 0) });
  } catch (e) {
    state.error = { code: errorCode(e), at: now };
    host.log.warn('orca usage sync failed', { code: errorCode(e) });
  } finally {
    await releaseLease(host.db, company, owner);
  }
  await save();
  return state;
}
