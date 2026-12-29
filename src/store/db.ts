// All SQL. Every query filters on company_id; one statement per call (host rule).
import type { Calc } from '../pricing/types.ts';
import type { Db } from '../host.ts';
import type { Override, PriceEntry, RouteRule, Snapshot, SourceId, UsageEvent, BlendTarget } from '../pricing/types.ts';

export const iso = (v: unknown): string => new Date(v as string).toISOString();
const isoOrNull = (v: unknown) => (v === null || v === undefined ? null : iso(v));
type Row = Record<string, any>;

const EVENT_SELECT = `select e.id, e.heartbeat_run_id as run_id, e.agent_id, e.provider, e.biller, e.billing_type, e.cost_status, e.model,
  e.input_tokens, e.cached_input_tokens, e.output_tokens, e.cost_cents::text as cost_cents, e.occurred_at, e.idempotency_key,
  e.receipt_hash is not null as has_receipt, e.pricing_provenance ->> 'version' as provenance_version, r.usage_json,
  r.cost_accounted_at is not null as accounted, coalesce(r.cost_accounting_pending, false) as pending
  from public.cost_events e left join public.heartbeat_runs r on r.id = e.heartbeat_run_id and r.company_id = e.company_id`;

const toEvent = (r: Row): UsageEvent => ({
  id: r.id, runId: r.run_id, agentId: r.agent_id, provider: r.provider, biller: r.biller, billingType: r.billing_type,
  costStatus: r.cost_status, model: r.model, inputTokens: Number(r.input_tokens), cachedInputTokens: Number(r.cached_input_tokens),
  outputTokens: Number(r.output_tokens), costCents: String(r.cost_cents), occurredAt: iso(r.occurred_at), idempotencyKey: r.idempotency_key,
  hasReceipt: !!r.has_receipt, provenanceVersion: r.provenance_version ?? null, usageJson: r.usage_json ?? null,
  accounted: !!r.accounted, accountingPending: !!r.pending,
});

const PAGE = 2000;
export const MAX_EVENTS = 100_000;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

export type EventFilter = { from?: string; to?: string; runId?: string; agentId?: string; ids?: string[] };

export async function loadEvents(db: Db, company: string, f: EventFilter = {}): Promise<UsageEvent[]> {
  const out: UsageEvent[] = [];
  let after = ZERO_UUID;
  while (out.length < MAX_EVENTS) {
    const params: unknown[] = [company, after];
    let where = 'e.company_id = $1 and e.id > $2';
    const add = (clause: (p: string) => string, value: unknown) => { params.push(value); where += ` and ${clause(`$${params.length}`)}`; };
    if (f.from) add((p) => `e.occurred_at >= ${p}::timestamptz`, f.from);
    if (f.to) add((p) => `e.occurred_at < ${p}::timestamptz`, f.to);
    if (f.runId) add((p) => `e.heartbeat_run_id = ${p}::uuid`, f.runId);
    if (f.agentId) add((p) => `e.agent_id = ${p}::uuid`, f.agentId);
    if (f.ids) add((p) => `e.id in (select x::uuid from jsonb_array_elements_text(${p}::jsonb) as x)`, JSON.stringify(f.ids));
    const rows = await db.query<Row>(`${EVENT_SELECT} where ${where} order by e.id limit ${PAGE}`, params);
    out.push(...rows.map(toEvent));
    if (rows.length < PAGE) break;
    after = rows[rows.length - 1]!.id;
  }
  return out.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
}

/** Events that carry this plugin's mark and a cost, whatever the plugin's own tables say. */
export async function loadRecordedEvents(db: Db, company: string, f: EventFilter = {}): Promise<UsageEvent[]> {
  const rows = await db.query<Row>(`${EVENT_SELECT} where e.company_id = $1 and e.cost_cents > 0 and e.pricing_provenance ->> 'version' like 'usage-pricing/1:%'
    and e.occurred_at >= $2::timestamptz and e.occurred_at < $3::timestamptz order by e.occurred_at, e.id limit ${MAX_EVENTS}`,
    [company, f.from ?? '1970-01-01T00:00:00Z', f.to ?? '9999-01-01T00:00:00Z']);
  return rows.map(toEvent);
}

export async function monthSpendCents(db: Db, company: string, from: string, to: string): Promise<string> {
  const [r] = await db.query<Row>(`select coalesce(sum(e.cost_cents), 0)::numeric(24,7)::text as total from public.cost_events e
    where e.company_id = $1 and e.occurred_at >= $2::timestamptz and e.occurred_at < $3::timestamptz`, [company, from, to]);
  return r?.total ?? '0.0000000';
}

export interface AgentInfo { id: string; name: string; budgetCents: number; runtimeConfig: Record<string, any> | null }
export async function loadAgents(db: Db, company: string): Promise<AgentInfo[]> {
  const rows = await db.query<Row>('select a.id, a.name, a.budget_monthly_cents, a.runtime_config from public.agents a where a.company_id = $1 and a.status <> $2', [company, 'terminated']);
  return rows.map((r) => ({ id: r.id, name: r.name, budgetCents: Number(r.budget_monthly_cents ?? 0), runtimeConfig: r.runtime_config }));
}
export async function companyBudgetCents(db: Db, company: string): Promise<number> {
  const [r] = await db.query<Row>('select c.budget_monthly_cents from public.companies c where c.id = $1', [company]);
  return Number(r?.budget_monthly_cents ?? 0);
}

// ---- rules, overrides, fees ----

export async function loadRules(db: Db, company: string): Promise<RouteRule[]> {
  const rows = await db.query<Row>(`select provider, biller, model, treatment, price_source, price_mode, price_key, confirmed_free from ${db.namespace}.route_rules where company_id = $1`, [company]);
  return rows.map((r) => ({ provider: r.provider, biller: r.biller, model: r.model, treatment: r.treatment, priceSource: r.price_source, priceMode: r.price_mode, priceKey: r.price_key, confirmedFree: r.confirmed_free }));
}
export async function saveRule(db: Db, company: string, r: RouteRule, user: string, at: string): Promise<void> {
  await db.execute(`insert into ${db.namespace}.route_rules (company_id, provider, biller, model, treatment, price_source, price_mode, price_key, confirmed_free, updated_by, updated_at)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    on conflict (company_id, provider, biller, model) do update set treatment = excluded.treatment, price_source = excluded.price_source, price_mode = excluded.price_mode,
    price_key = excluded.price_key, confirmed_free = excluded.confirmed_free, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    [company, r.provider, r.biller, r.model, r.treatment, r.priceSource, r.priceMode, r.priceKey, r.confirmedFree, user, at]);
}
export async function deleteRule(db: Db, company: string, r: { provider: string; biller: string; model: string }): Promise<void> {
  await db.execute(`delete from ${db.namespace}.route_rules where company_id = $1 and provider = $2 and biller = $3 and model = $4`, [company, r.provider, r.biller, r.model]);
}

export async function loadOverrides(db: Db, company: string): Promise<Override[]> {
  const rows = await db.query<Row>(`select id, provider, biller, model, effective_from, effective_to, input::text as input, cache_read::text as cache_read, cache_write::text as cache_write,
    output::text as output, blend, note, created_by, created_at from ${db.namespace}.price_overrides where company_id = $1 order by created_at`, [company]);
  return rows.map((r) => ({
    id: r.id, provider: r.provider, biller: r.biller, model: r.model, effectiveFrom: isoOrNull(r.effective_from), effectiveTo: isoOrNull(r.effective_to),
    input: r.input, cacheRead: r.cache_read, cacheWrite5m: r.cache_write, cacheWrite1h: r.cache_write, output: r.output,
    blend: (r.blend as BlendTarget[] | null) ?? null, note: r.note, createdBy: r.created_by, createdAt: iso(r.created_at),
  }));
}
export async function insertOverride(db: Db, company: string, o: Override): Promise<void> {
  await db.execute(`insert into ${db.namespace}.price_overrides (id, company_id, provider, biller, model, effective_from, effective_to, input, cache_read, cache_write, output, blend, note, created_by, created_at)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15)`,
    [o.id, company, o.provider, o.biller, o.model, o.effectiveFrom, o.effectiveTo, o.input, o.cacheRead, o.cacheWrite5m, o.output, o.blend ? JSON.stringify(o.blend) : null, o.note, o.createdBy, o.createdAt]);
}
export async function deleteOverrides(db: Db, company: string, route: { provider: string; biller: string; model: string }): Promise<void> {
  await db.execute(`delete from ${db.namespace}.price_overrides where company_id = $1 and provider = $2 and biller = $3 and model = $4`, [company, route.provider, route.biller, route.model]);
}

export interface Fee { provider: string; monthlyCents: string; note: string | null }
export async function loadFees(db: Db, company: string): Promise<Fee[]> {
  const rows = await db.query<Row>(`select provider, monthly_cents::text as monthly_cents, note from ${db.namespace}.subscription_fees where company_id = $1 order by provider`, [company]);
  return rows.map((r) => ({ provider: r.provider, monthlyCents: r.monthly_cents, note: r.note }));
}
export async function saveFee(db: Db, company: string, provider: string, cents: string | null): Promise<void> {
  if (cents === null) await db.execute(`delete from ${db.namespace}.subscription_fees where company_id = $1 and provider = $2`, [company, provider]);
  else await db.execute(`insert into ${db.namespace}.subscription_fees (company_id, provider, monthly_cents) values ($1, $2, $3) on conflict (company_id, provider) do update set monthly_cents = excluded.monthly_cents`, [company, provider, cents]);
}

// ---- state and lease ----

export async function getState<T>(db: Db, company: string, key: string): Promise<T | null> {
  const [r] = await db.query<Row>(`select value from ${db.namespace}.sync_state where company_id = $1 and key = $2`, [company, key]);
  return (r?.value as T | undefined) ?? null;
}
export async function setState(db: Db, company: string, key: string, value: unknown, at: string): Promise<void> {
  await db.execute(`insert into ${db.namespace}.sync_state (company_id, key, value, updated_at) values ($1, $2, $3::jsonb, $4)
    on conflict (company_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`, [company, key, JSON.stringify(value), at]);
}
export async function clearState(db: Db, company: string, key: string): Promise<void> {
  await db.execute(`delete from ${db.namespace}.sync_state where company_id = $1 and key = $2`, [company, key]);
}
export async function knownCompanies(db: Db): Promise<string[]> {
  const rows = await db.query<Row>(`select distinct company_id from ${db.namespace}.sync_state`);
  return rows.map((r) => r.company_id);
}
/** One writer per company. Returns true when `owner` holds the lease until `until`. */
export async function takeLease(db: Db, company: string, owner: string, now: number, ttlMs: number): Promise<boolean> {
  const r = await db.execute(`insert into ${db.namespace}.sync_state as s (company_id, key, value, updated_at) values ($1, 'writer', $2::jsonb, $3)
    on conflict (company_id, key) do update set value = excluded.value, updated_at = excluded.updated_at
    where s.value ->> 'owner' = $4 or (s.value ->> 'until')::bigint < $5::bigint`,
    [company, JSON.stringify({ owner, until: now + ttlMs }), new Date(now).toISOString(), owner, now]);
  return r.rowCount === 1;
}
export async function releaseLease(db: Db, company: string, owner: string): Promise<void> {
  await db.execute(`delete from ${db.namespace}.sync_state where company_id = $1 and key = 'writer' and value ->> 'owner' = $2`, [company, owner]);
}

// ---- snapshots ----

export interface SnapshotHeader { id: string; source: SourceId; contentHash: string; fetchedAt: string; effectiveFrom: string; modelCount: number }
export async function snapshotHeaders(db: Db, company: string): Promise<SnapshotHeader[]> {
  const rows = await db.query<Row>(`select id, source, content_hash, fetched_at, effective_from, model_count from ${db.namespace}.price_snapshots where company_id = $1 and complete order by effective_from, id`, [company]);
  return rows.map((r) => ({ id: r.id, source: r.source, contentHash: r.content_hash, fetchedAt: iso(r.fetched_at), effectiveFrom: iso(r.effective_from), modelCount: Number(r.model_count) }));
}

export async function loadSnapshots(db: Db, company: string, keys: string[]): Promise<Record<SourceId, Snapshot[]>> {
  const out: Record<SourceId, Snapshot[]> = { omniroute: [], litellm: [] };
  const headers = await snapshotHeaders(db, company);
  const byId = new Map<string, Snapshot>();
  for (const h of headers) {
    const s: Snapshot = { id: h.id, source: h.source, fetchedAt: h.fetchedAt, effectiveFrom: h.effectiveFrom, entries: new Map() };
    byId.set(h.id, s);
    out[h.source]?.push(s);
  }
  const wanted = [...new Set(keys.flatMap((k) => [k, k.replace(/-\d{8}$/, '')]))];
  if (!headers.length || !wanted.length) return out;
  const rows = await db.query<Row>(`select snapshot_id, model_key, input::text as input, cache_read::text as cache_read, cache_write_5m::text as cache_write_5m, cache_write_1h::text as cache_write_1h,
    output::text as output, flags from ${db.namespace}.price_entries where company_id = $1 and model_key in (select jsonb_array_elements_text($2::jsonb))`, [company, JSON.stringify(wanted)]);
  for (const r of rows) byId.get(r.snapshot_id)?.entries.set(r.model_key, { modelKey: r.model_key, input: r.input, cacheRead: r.cache_read, cacheWrite5m: r.cache_write_5m, cacheWrite1h: r.cache_write_1h, output: r.output, flags: r.flags ?? {} });
  return out;
}

export async function insertSnapshot(db: Db, company: string, h: SnapshotHeader, entries: PriceEntry[]): Promise<void> {
  await db.execute(`insert into ${db.namespace}.price_snapshots (id, company_id, source, content_hash, fetched_at, effective_from, model_count) values ($1, $2, $3, $4, $5, $6, $7)`,
    [h.id, company, h.source, h.contentHash, h.fetchedAt, h.effectiveFrom, h.modelCount]);
  for (let i = 0; i < entries.length; i += 500) {
    const chunk = entries.slice(i, i + 500).map((e) => ({ model_key: e.modelKey, input: e.input, cache_read: e.cacheRead, cache_write_5m: e.cacheWrite5m, cache_write_1h: e.cacheWrite1h, output: e.output, flags: e.flags }));
    await db.execute(`insert into ${db.namespace}.price_entries (snapshot_id, company_id, model_key, input, cache_read, cache_write_5m, cache_write_1h, output, flags)
      select $1::uuid, $2::uuid, x.model_key, x.input, x.cache_read, x.cache_write_5m, x.cache_write_1h, x.output, x.flags
      from jsonb_to_recordset($3::jsonb) as x(model_key text, input numeric, cache_read numeric, cache_write_5m numeric, cache_write_1h numeric, output numeric, flags jsonb)
      on conflict (snapshot_id, model_key) do nothing`, [h.id, company, JSON.stringify(chunk)]);
  }
  await db.execute(`update ${db.namespace}.price_snapshots set complete = true where company_id = $1 and id = $2`, [company, h.id]);
}

// ---- priced events (the plugin's record of what it wrote) ----

export type State = 'calculated' | 'unpriced' | 'writing' | 'recorded' | 'uncertain' | 'superseded' | 'failed' | 'reversing' | 'reversed';
export interface LedgerRow {
  eventId: string; state: State; kind: string | null; amountCents: string | null; revision: number; attempts: number;
  batchId: string | null; requestBody: Record<string, any> | null; lastError: string | null; occurredAt: string;
  calc: Calc | null;
}
const LEDGER_SELECT = (ns: string) => `select cost_event_id, state, kind, amount_cents::text as amount_cents, revision, attempts, batch_id, request_body, last_error, occurred_at, calc from ${ns}.priced_events`;
const toLedger = (r: Row): LedgerRow => ({ eventId: r.cost_event_id, state: r.state, kind: r.kind, amountCents: r.amount_cents, revision: Number(r.revision), attempts: Number(r.attempts), batchId: r.batch_id, requestBody: r.request_body, lastError: r.last_error, occurredAt: iso(r.occurred_at), calc: r.calc ?? null });

export async function ledgerRows(db: Db, company: string): Promise<Map<string, LedgerRow>> {
  const rows = await db.query<Row>(`${LEDGER_SELECT(db.namespace)} where company_id = $1`, [company]);
  return new Map(rows.map((r) => [r.cost_event_id as string, toLedger(r)]));
}
export async function pendingRows(db: Db, company: string, limit: number, exclude: string[]): Promise<LedgerRow[]> {
  const rows = await db.query<Row>(`${LEDGER_SELECT(db.namespace)} where company_id = $1 and state in ('writing', 'uncertain', 'reversing')
    and cost_event_id not in (select x::uuid from jsonb_array_elements_text($2::jsonb) as x) order by occurred_at, cost_event_id limit $3`, [company, JSON.stringify(exclude), limit]);
  return rows.map(toLedger);
}

export interface Claim { model: string; eventId: string; runId: string | null; agentId: string | null; occurredAt: string; kind: string; amountCents: string; confidence: string | null; snapshotId: string | null; calc: unknown; body: unknown }

/**
 * Saves the exact request bodies before anything is sent. A row is taken only from a state that may be written, so a
 * concurrent or repeated call cannot overwrite an in-flight or recorded one. A new body always gets a new revision.
 */
export async function claimRows(db: Db, company: string, state: 'writing' | 'reversing', batchId: string, claims: Claim[], at: string): Promise<number> {
  // Reversing is only claimed for events that carry this plugin's cost, so an unresolved record row has committed and may be taken.
  const from = state === 'writing' ? "('calculated', 'failed', 'reversed')" : "('recorded', 'writing', 'uncertain', 'calculated', 'failed', 'reversed', 'superseded')";
  let taken = 0;
  for (let i = 0; i < claims.length; i += 500) {
    const chunk = claims.slice(i, i + 500).map((c) => ({ cost_event_id: c.eventId, run_id: c.runId, agent_id: c.agentId, occurred_at: c.occurredAt, kind: c.kind, amount_cents: c.amountCents, confidence: c.confidence, snapshot_id: c.snapshotId, calc: c.calc, request_body: c.body }));
    const r = await db.execute(`insert into ${db.namespace}.priced_events as p (company_id, cost_event_id, run_id, agent_id, occurred_at, kind, amount_cents, confidence, snapshot_id, calc, state, revision, attempts, batch_id, request_body, updated_at)
      select $1::uuid, x.cost_event_id, x.run_id, x.agent_id, x.occurred_at, x.kind, x.amount_cents, x.confidence, x.snapshot_id, x.calc, $2, 1, 0, $3::uuid, x.request_body, $4::timestamptz
      from jsonb_to_recordset($5::jsonb) as x(cost_event_id uuid, run_id uuid, agent_id uuid, occurred_at timestamptz, kind text, amount_cents numeric, confidence text, snapshot_id uuid, calc jsonb, request_body jsonb)
      on conflict (company_id, cost_event_id) do update set state = excluded.state, kind = excluded.kind, amount_cents = excluded.amount_cents, confidence = excluded.confidence,
      snapshot_id = excluded.snapshot_id, calc = excluded.calc, revision = p.revision + 1, attempts = 0, batch_id = excluded.batch_id, request_body = excluded.request_body, last_error = null, updated_at = excluded.updated_at
      where p.state in ${from}`, [company, state, batchId, at, JSON.stringify(chunk)]);
    taken += r.rowCount;
  }
  return taken;
}

export async function markAttempt(db: Db, company: string, eventId: string, at: string): Promise<void> {
  await db.execute(`update ${db.namespace}.priced_events set attempts = attempts + 1, updated_at = $3 where company_id = $1 and cost_event_id = $2`, [company, eventId, at]);
}
export async function setRowState(db: Db, company: string, eventId: string, state: State, at: string, extra: { error?: string | null; adjustmentId?: string | null } = {}): Promise<void> {
  await db.execute(`update ${db.namespace}.priced_events set state = $3, last_error = $4, adjustment_id = coalesce($5::uuid, adjustment_id), updated_at = $6 where company_id = $1 and cost_event_id = $2`,
    [company, eventId, state, extra.error ?? null, extra.adjustmentId ?? null, at]);
}
/** Stop: rows never sent go back to where they came from. Rows that may have been sent stay and are resolved. */
export async function revertUnsent(db: Db, company: string, batchId: string, at: string): Promise<void> {
  await db.execute(`update ${db.namespace}.priced_events set state = case when state = 'reversing' then 'recorded' else 'calculated' end, updated_at = $3
    where company_id = $1 and batch_id = $2 and attempts = 0 and state in ('writing', 'reversing')`, [company, batchId, at]);
}

// ---- batches ----

export interface Batch {
  id: string; kind: 'record' | 'reverse'; trigger: 'manual' | 'auto'; requestedBy: string; eventCount: number; notionalCents: string; billedCents: string;
  status: 'running' | 'stopping' | 'stopped' | 'done' | 'blocked'; errorCode: string | null; createdAt: string; done: number; live: number; pending: number; attention: number;
}
export async function insertBatch(db: Db, company: string, b: { id: string; kind: string; trigger: string; requestedBy: string; previewHash: string | null; filters: unknown; eventCount: number; notionalCents: string; billedCents: string }, at: string): Promise<void> {
  await db.execute(`insert into ${db.namespace}.batches (id, company_id, kind, trigger_type, requested_by, preview_hash, filters, event_count, notional_cents, billed_cents, status, created_at, updated_at)
    values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, 'running', $11, $11)`,
    [b.id, company, b.kind, b.trigger, b.requestedBy, b.previewHash, JSON.stringify(b.filters ?? {}), b.eventCount, b.notionalCents, b.billedCents, at]);
}
export async function setBatchStatus(db: Db, company: string, id: string, status: Batch['status'], at: string, errorCode: string | null = null, doneCount: number | null = null): Promise<void> {
  await db.execute(`update ${db.namespace}.batches set status = $3, error_code = $4, updated_at = $5, done_count = coalesce($6::integer, done_count) where company_id = $1 and id = $2`, [company, id, status, errorCode, at, doneCount]);
}
/** `done` = written; `pending` = still to send or resolve; `attention` = refused or changed by someone else. */
export async function listBatches(db: Db, company: string, limit = 50): Promise<Batch[]> {
  const rows = await db.query<Row>(`select b.id, b.kind, b.trigger_type, b.requested_by, b.event_count, b.notional_cents::text as notional_cents, b.billed_cents::text as billed_cents, b.status, b.error_code, b.created_at, b.done_count,
    count(p.cost_event_id) filter (where (b.kind = 'record' and p.state = 'recorded') or (b.kind = 'reverse' and p.state = 'reversed')) as done,
    count(p.cost_event_id) filter (where p.state in ('writing', 'uncertain', 'reversing')) as pending,
    count(p.cost_event_id) filter (where p.state in ('failed', 'superseded', 'uncertain')) as attention
    from ${db.namespace}.batches b left join ${db.namespace}.priced_events p on p.batch_id = b.id and p.company_id = b.company_id
    where b.company_id = $1 group by b.id order by b.created_at desc limit $2`, [company, limit]);
  return rows.map((r) => ({ id: r.id, kind: r.kind, trigger: r.trigger_type, requestedBy: r.requested_by, eventCount: Number(r.event_count), notionalCents: r.notional_cents, billedCents: r.billed_cents,
    status: r.status, errorCode: r.error_code, createdAt: iso(r.created_at), done: Math.max(Number(r.done), Number(r.done_count)), live: Number(r.done), pending: Number(r.pending), attention: Number(r.attention) }));
}

export async function usageModels(db: Db, company: string): Promise<string[]> {
  const rows = await db.query<Row>('select distinct e.model from public.cost_events e where e.company_id = $1', [company]);
  return rows.map((r) => r.model);
}
/** AI connections seen on gateway runs, the most recently used first. Only the connection id is read from the run. */
export async function gatewayConnectionIds(db: Db, company: string): Promise<string[]> {
  const rows = await db.query<Row>(`select r.context_snapshot -> 'aiConnection' ->> 'connectionId' as connection_id, max(e.occurred_at) as seen
    from public.cost_events e join public.heartbeat_runs r on r.id = e.heartbeat_run_id and r.company_id = e.company_id
    where e.company_id = $1 and e.billing_type = 'metered_api' and e.biller = 'unknown' group by 1 order by 2 desc limit 20`, [company]);
  return rows.map((r) => r.connection_id as string | null).filter((id): id is string => !!id);
}
export async function runStatus(db: Db, company: string, runId: string): Promise<string | null> {
  const [r] = await db.query<Row>('select r.status from public.heartbeat_runs r where r.company_id = $1 and r.id = $2', [company, runId]);
  return r?.status ?? null;
}

/** The newest complete price list of one source, whole (the combo reconciliation matches upstream ids itself). */
export async function latestCatalog(db: Db, company: string, source: SourceId): Promise<Map<string, PriceEntry>> {
  const rows = await db.query<Row>(`select e.model_key, e.input::text as input, e.cache_read::text as cache_read, e.cache_write_5m::text as cache_write_5m, e.cache_write_1h::text as cache_write_1h, e.output::text as output, e.flags
    from ${db.namespace}.price_entries e where e.company_id = $1 and e.snapshot_id = (select s.id from ${db.namespace}.price_snapshots s where s.company_id = $1 and s.source = $2 and s.complete order by s.effective_from desc, s.id desc limit 1)`, [company, source]);
  return new Map(rows.map((r) => [r.model_key, { modelKey: r.model_key, input: r.input, cacheRead: r.cache_read, cacheWrite5m: r.cache_write_5m, cacheWrite1h: r.cache_write_1h, output: r.output, flags: r.flags ?? {} }]));
}
