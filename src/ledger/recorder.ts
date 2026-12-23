// Preview, record, reverse and the single writer that sends saved request bodies to Paperclip.
import { createHash } from 'node:crypto';
import type { Host } from '../host.ts';
import { PluginError, errorCode } from '../errors.ts';
import { evaluate, type Item } from '../evaluate.ts';
import { centsToUnits, sumCents, addCents } from '../pricing/money.ts';
import { isAssumed, type Calc, type Kind } from '../pricing/types.ts';
import { loadSettings, patchSettings } from '../settings.ts';
import {
  claimRows, clearState, getState, insertBatch, ledgerRows, listBatches, loadEvents, loadRecordedEvents, markAttempt, monthSpendCents, pendingRows,
  releaseLease, revertUnsent, setBatchStatus, setRowState, setState, takeLease, type Claim, type LedgerRow,
} from '../store/db.ts';
import { checkBudgets, type BudgetStatus } from './budget-check.ts';
import { paperclipAuth, paperclipRequest, type PaperclipAuth } from './client.ts';

export const PACE_MS = 250;
export const TICK_MAX = 200;
export const TICK_DEADLINE_MS = 4 * 60_000;
const LEASE_MS = 90_000;
const REVERSAL_VERSION = 'usage-pricing/1:reversal';

export interface Filters { from?: string; to?: string; kinds?: Kind[]; agentId?: string; batchId?: string }
export interface Preview {
  hash: string; count: number; notionalCents: string; billedCents: string;
  unpriced: number; settling: number; changed: number; paused: number; failed: number;
  monthBeforeCents: string; monthAfterCents: string; budgets: BudgetStatus;
  /** Gateway and other metered costs: how many models count as each, and whether any of that is only assumed. */
  billing: { billedModels: number; notionalModels: number; assumed: boolean; fromName: boolean } | null;
  /** Left out of automatic recording until someone has seen how they are counted. */
  held: number;
}
export interface Plan extends Preview { claims: Claim[] }

const nowIso = (host: Host) => new Date(host.now()).toISOString();
const monthRange = (now: number) => {
  const d = new Date(now);
  return { from: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString(), to: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString() };
};
const hashOf = (claims: Claim[]) => createHash('sha256').update(JSON.stringify(claims.map((c) => [c.eventId, c.amountCents, c.body]))).digest('hex');

function billingOf(claims: Claim[]): Preview['billing'] {
  const metered = claims.map((c) => ({ kind: c.kind, model: c.model, basis: (c.calc as Calc).basis })).filter((c) => c.basis && c.basis !== 'subscription');
  if (!metered.length) return null;
  const models = (kind: string) => new Set(metered.filter((c) => c.kind === kind).map((c) => c.model)).size;
  return { billedModels: models('billed'), notionalModels: models('notional'), assumed: metered.some((c) => isAssumed(c.basis)), fromName: metered.some((c) => c.basis === 'prefix') };
}

const SOURCE_LABEL = { 'claude-code': 'Cost reported by Claude Code', litellm: 'LiteLLM list price', omniroute: 'OmniRoute catalog price', manual: 'Manual rate' } as const;

export function recordBody(item: Item, revision: number): Record<string, unknown> {
  if (item.priced?.status !== 'priced') throw new Error('not priced');
  const c = item.priced.calc;
  const date = c.sourceDate?.replaceAll('-', '');
  const rates = c.rates ? Object.fromEntries(([['inputCentsPerMillion', c.rates.input], ['cachedInputCentsPerMillion', c.rates.cacheRead], ['cacheWriteCentsPerMillion', c.rates.cacheWrite5m], ['outputCentsPerMillion', c.rates.output]] as const).filter(([, v]) => v !== null)) : {};
  const reason = c.kind === 'billed' ? 'Usage Pricing: billed estimate of gateway usage from list prices. Not an invoice.'
    : item.event.billingType === 'subscription_included' ? 'Usage Pricing: API-equivalent cost of subscription usage. Not billed.'
    : 'Usage Pricing: API-equivalent cost of usage through a subscription gateway. Not billed.';
  return {
    idempotencyKey: `usage-pricing:record:${item.event.id}:${revision}`,
    expectedCents: '0', correctedCents: c.amountCents, reason,
    pricing: {
      source: 'rate_card',
      version: `usage-pricing/1:${c.kind}:${c.source}${date ? `:${date}` : ''}`,
      evidence: [`${SOURCE_LABEL[c.source]}${c.sourceDate ? ` of ${c.sourceDate}` : ''}; confidence ${c.confidence}.`, ...c.notes, 'Estimate, not an invoice.'].join(' ').slice(0, 1000),
      ...rates,
    },
  };
}

export async function planRecord(host: Host, company: string, filters: Filters, trigger: 'manual' | 'auto' = 'manual', limit = Infinity): Promise<Plan> {
  const settings = await loadSettings(host, company);
  const budgets = await checkBudgets(host, company);
  const pauseNotional = settings.notionalPaused || (settings.pauseOnBudget && budgets.any);
  const kinds = new Set<Kind>(filters.kinds ?? ['billed', 'notional']);
  const items = await evaluate(host, company, { from: filters.from, to: filters.to, agentId: filters.agentId });
  const claims: Claim[] = [];
  let unpriced = 0, settling = 0, changed = 0, paused = 0, failed = 0, held = 0;
  for (const item of items) {
    if (item.cls !== 'usage' || item.status === 'ignored') continue;
    if (item.status === 'unpriced') { unpriced++; continue; }
    if (item.status === 'superseded') { changed++; continue; }
    // Automatic recording never picks up reversed or refused events again.
    const open = item.status === 'not_recorded' || (trigger === 'manual' && (item.status === 'reversed' || item.status === 'failed'));
    if (!open || item.priced?.status !== 'priced' || !kinds.has(item.priced.calc.kind)) continue;
    if (centsToUnits(item.priced.calc.amountCents) === 0n) continue; // free models are shown, not written
    if (item.settling) { settling++; continue; }
    if (trigger === 'auto' && isAssumed(item.priced.calc.basis) && !settings.gatewayBillingConfirmed) { held++; continue; }
    if (item.priced.calc.kind === 'notional' && pauseNotional) { paused++; continue; }
    if (item.status === 'failed') failed++;
    if (claims.length >= limit) continue;
    const c = item.priced.calc;
    claims.push({ model: item.event.model, eventId: item.event.id, runId: item.event.runId, agentId: item.event.agentId, occurredAt: item.event.occurredAt, kind: c.kind, amountCents: c.amountCents, confidence: c.confidence, snapshotId: c.snapshotId, calc: c, body: recordBody(item, (item.ledger?.revision ?? 0) + 1) });
  }
  const month = monthRange(host.now());
  const before = await monthSpendCents(host.db, company, month.from, month.to);
  const total = (kind: Kind) => sumCents(claims.filter((c) => c.kind === kind).map((c) => c.amountCents));
  return {
    claims, hash: hashOf(claims), count: claims.length, notionalCents: total('notional'), billedCents: total('billed'),
    unpriced, settling, changed, paused, failed, held, billing: billingOf(claims),
    monthBeforeCents: before,
    monthAfterCents: addCents(before, ...claims.filter((c) => c.occurredAt >= month.from && c.occurredAt < month.to).map((c) => c.amountCents)),
    budgets,
  };
}

export async function planReverse(host: Host, company: string, filters: Filters): Promise<Plan> {
  const events = await loadRecordedEvents(host.db, company, { from: filters.from, to: filters.to });
  const rows = await ledgerRows(host.db, company);
  const kinds = new Set<Kind>(filters.kinds ?? ['billed', 'notional']);
  const claims: Claim[] = [];
  let changed = 0;
  for (const e of events) {
    const row = rows.get(e.id);
    const kind: Kind = e.provenanceVersion!.startsWith('usage-pricing/1:billed') ? 'billed' : 'notional';
    if (!kinds.has(kind) || (filters.agentId && e.agentId !== filters.agentId) || (filters.batchId && row?.batchId !== filters.batchId)) continue;
    if (row?.state === 'reversing') continue;
    if (row?.amountCents && row.state !== 'reversed' && centsToUnits(row.amountCents) !== centsToUnits(e.costCents)) { changed++; continue; }
    claims.push({
      model: e.model, eventId: e.id, runId: e.runId, agentId: e.agentId, occurredAt: e.occurredAt, kind, amountCents: e.costCents, confidence: null, snapshotId: null, calc: null,
      body: {
        idempotencyKey: `usage-pricing:reverse:${e.id}:${(row?.revision ?? 0) + 1}`,
        expectedCents: e.costCents, correctedCents: '0', reason: 'Usage Pricing: reversal of a recorded estimate.',
        pricing: { source: e.billingType === 'subscription_included' ? 'unknown' : 'rate_card', version: REVERSAL_VERSION, evidence: 'Reverses an estimate recorded by the Usage Pricing plugin.' },
      },
    });
  }
  const month = monthRange(host.now());
  const before = await monthSpendCents(host.db, company, month.from, month.to);
  const total = (kind: Kind) => sumCents(claims.filter((c) => c.kind === kind).map((c) => c.amountCents));
  const thisMonth = claims.filter((c) => c.occurredAt >= month.from && c.occurredAt < month.to).reduce((s, c) => s + centsToUnits(c.amountCents), 0n);
  return {
    claims, hash: hashOf(claims), count: claims.length, notionalCents: total('notional'), billedCents: total('billed'),
    unpriced: 0, settling: 0, changed, paused: 0, failed: 0, held: 0, billing: null, monthBeforeCents: before,
    monthAfterCents: addCents(before, ...(thisMonth ? [`-${sumCents(claims.filter((c) => c.occurredAt >= month.from && c.occurredAt < month.to).map((c) => c.amountCents))}`] : [])),
    budgets: { ok: true, errorCode: null, policiesChecked: false, budgets: [], caps: [], any: false, signature: '' },
  };
}

export async function requireIdle(host: Host, company: string): Promise<void> {
  if ((await listBatches(host.db, company)).some((b) => (b.status === 'running' || b.status === 'stopping') && b.pending > 0)) {
    throw new PluginError('batch_running', 'A batch is still running. Wait for it or stop it.');
  }
}

export async function startBatch(host: Host, company: string, kind: 'record' | 'reverse', filters: Filters, previewHash: string | null, user: string, trigger: 'manual' | 'auto' = 'manual', plan?: Plan): Promise<string> {
  const auth = await paperclipAuth(host, company);
  if (!auth) throw new PluginError('paperclip_not_configured', 'Set up the Paperclip key first.');
  await requireIdle(host, company);
  const p = plan ?? (kind === 'record' ? await planRecord(host, company, filters, trigger) : await planReverse(host, company, filters));
  if (previewHash !== null && p.hash !== previewHash) throw new PluginError('preview_changed', 'Usage changed since this preview. Review it again.');
  if (kind === 'record' && !p.budgets.ok) throw new PluginError('budget_check_failed', 'Could not check budgets. Recording is on hold.');
  if (!p.claims.length) throw new PluginError('nothing_to_do', 'There is nothing to write.');
  const id = host.uuid();
  await insertBatch(host.db, company, { id, kind, trigger, requestedBy: user, previewHash, filters, eventCount: p.count, notionalCents: p.notionalCents, billedCents: p.billedCents }, nowIso(host));
  await claimRows(host.db, company, kind === 'record' ? 'writing' : 'reversing', id, p.claims, nowIso(host));
  // The preview showed how metered usage is counted, so automatic recording may follow it from now on.
  if (kind === 'record' && trigger === 'manual' && p.billing?.assumed) await patchSettings(host, company, { gatewayBillingConfirmed: true });
  // A person who records or reverses again has seen the state, so an old rejection is retried.
  await clearState(host.db, company, 'paperclipRejected');
  await host.activity(company, `Usage Pricing started ${kind === 'record' ? 'recording' : 'reversing'} ${p.count} costs`, { batchId: id });
  return id;
}

export async function stopBatch(host: Host, company: string, batchId: string): Promise<void> {
  await setBatchStatus(host.db, company, batchId, 'stopping', nowIso(host));
  await revertUnsent(host.db, company, batchId, nowIso(host));
}

export type DrainEnd = 'idle' | 'busy' | 'limit' | 'rejected' | 'errors' | 'not_configured';

/** The single writer. Safe to call at any time: it takes a lease, resumes from the database and resends saved bodies. */
export async function drain(host: Host, company: string, limits: { max?: number; deadlineMs?: number } = {}): Promise<DrainEnd> {
  const owner = host.uuid();
  const started = host.now();
  if (!await takeLease(host.db, company, owner, started, LEASE_MS)) return 'busy';
  try {
    const auth = await paperclipAuth(host, company);
    if (!auth) return 'not_configured';
    const rejected = await getState<{ secretId: string }>(host.db, company, 'paperclipRejected');
    if (rejected?.secretId === auth.secretId) return 'rejected';
    const tried = new Set<string>();
    let sent = 0, errors = 0, throttled = 0;
    for (;;) {
      const rows = await pendingRows(host.db, company, 50, [...tried]);
      if (!rows.length) return 'idle';
      for (const listed of rows) {
        if (sent >= (limits.max ?? Infinity) || host.now() - started >= (limits.deadlineMs ?? Infinity)) return 'limit';
        if (!await takeLease(host.db, company, owner, host.now(), LEASE_MS)) return 'busy';
        tried.add(listed.eventId);
        const batch = (await listBatches(host.db, company)).find((b) => b.id === listed.batchId);
        if (batch?.status === 'stopping' && listed.attempts === 0) { await revertUnsent(host.db, company, batch.id, nowIso(host)); continue; }
        await markAttempt(host.db, company, listed.eventId, nowIso(host));
        const outcome = await send(host, company, auth, listed);
        sent++;
        if (outcome.type === 'rejected') {
          await setState(host.db, company, 'paperclipRejected', { secretId: auth.secretId, at: nowIso(host) }, nowIso(host));
          await patchSettings(host, company, { autoRecord: false });
          if (listed.batchId) await setBatchStatus(host.db, company, listed.batchId, 'blocked', nowIso(host), 'paperclip_key_rejected');
          return 'rejected';
        }
        if (outcome.type === 'throttled') {
          if (++throttled >= 3) return 'limit';
          tried.delete(listed.eventId);
          await host.sleep(outcome.waitMs);
          continue;
        }
        throttled = 0;
        errors = outcome.type === 'transport' ? errors + 1 : 0;
        if (errors >= 5) return 'errors';
        await host.sleep(PACE_MS);
      }
    }
  } finally {
    await finishBatches(host, company);
    await releaseLease(host.db, company, owner);
  }
}

type Outcome = { type: 'ok' | 'transport' | 'rejected' } | { type: 'throttled'; waitMs: number };

async function send(host: Host, company: string, auth: PaperclipAuth, row: LedgerRow): Promise<Outcome> {
  const reversing = row.state === 'reversing';
  const done = reversing ? 'reversed' : 'recorded';
  const body = row.requestBody!;
  const retryLater = async (code: string): Promise<Outcome> => {
    await setRowState(host.db, company, row.eventId, reversing ? 'reversing' : 'uncertain', nowIso(host), { error: code });
    return { type: 'transport' };
  };
  const set = async (state: 'recorded' | 'reversed' | 'superseded' | 'failed', extra: { error?: string; adjustmentId?: string } = {}): Promise<Outcome> => {
    await setRowState(host.db, company, row.eventId, state, nowIso(host), extra);
    return { type: 'ok' };
  };
  let res;
  try {
    res = await paperclipRequest(host, company, auth, 'POST', `/api/companies/${company}/accounting/events/${row.eventId}/adjustments`, JSON.stringify(body));
  } catch (e) {
    return retryLater(errorCode(e));
  }
  if (res.status === 201 || res.status === 200) {
    const id = (res.json as { id?: unknown } | null)?.id;
    return set(done, { adjustmentId: typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id : undefined });
  }
  if (res.status === 401 || res.status === 403) return { type: 'rejected' };
  if (res.status === 429) return { type: 'throttled', waitMs: Math.min(res.retryAfterSeconds ?? 5, 60) * 1000 };
  if (res.status === 409) {
    const [event] = await loadEvents(host.db, company, { ids: [row.eventId] });
    if (!event) return set('superseded', { error: 'event_not_found' });
    const cost = centsToUnits(event.costCents);
    if (event.provenanceVersion === (body.pricing as { version: string }).version && cost === centsToUnits(body.correctedCents)) return set(done);
    if (cost === centsToUnits(body.expectedCents)) return retryLater('conflict');
    return set('superseded', { error: 'changed_elsewhere' });
  }
  if (res.status === 404) return set('superseded', { error: 'event_not_found' });
  if (res.status >= 500) return retryLater(`http_${res.status}`);
  return set('failed', { error: `http_${res.status}` });
}

async function finishBatches(host: Host, company: string): Promise<void> {
  for (const b of await listBatches(host.db, company)) {
    if (b.pending > 0 || b.status === 'done' || b.status === 'stopped') continue;
    if (b.status === 'stopping') await setBatchStatus(host.db, company, b.id, 'stopped', nowIso(host), null, b.done);
    // A batch created a moment ago may not have claimed its rows yet.
    else if (b.done + b.attention > 0 || host.now() - Date.parse(b.createdAt) > 60_000) await setBatchStatus(host.db, company, b.id, 'done', nowIso(host), null, b.done);
  }
}

/** Automatic recording for one company, only when the switch is on and budgets could be checked. */
export async function autoRecord(host: Host, company: string): Promise<void> {
  if (!(await loadSettings(host, company)).autoRecord) return;
  if (await getState(host.db, company, 'paperclipRejected')) return;
  const plan = await planRecord(host, company, {}, 'auto', TICK_MAX);
  if (!plan.budgets.ok || !plan.claims.length) return;
  await startBatch(host, company, 'record', {}, null, 'automatic', 'auto', plan);
}
