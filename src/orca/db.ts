// SQL for Orca worker usage: the logged requests of orca-* combos, and the cost events written for workers.
// Every query filters on company_id; one statement per call (host rule).
import type { Db } from '../host.ts';
import { iso } from '../store/db.ts';
import type { RequestGroup } from './attribute.ts';

export interface OrcaRequest { id: string; at: number; combo: string; model: string; input: number; cached: number; cacheWrite: number; output: number; costNum: string; unpriced: boolean }

/** Idempotent on the request id. A request logged without a price takes it when a later poll has one. */
export async function insertRequests(db: Db, company: string, rows: OrcaRequest[]): Promise<void> {
  if (!rows.length) return;
  const data = rows.map((r) => ({ request_id: r.id, at: new Date(r.at).toISOString(), combo: r.combo, model: r.model, input_tokens: r.input, cached_tokens: r.cached, cache_write_tokens: r.cacheWrite, output_tokens: r.output, cost_num: r.costNum, unpriced: r.unpriced }));
  await db.execute(`insert into ${db.namespace}.orca_requests as o (company_id, request_id, at, combo, model, input_tokens, cached_tokens, cache_write_tokens, output_tokens, cost_num, unpriced)
    select $1::uuid, x.request_id, x.at, x.combo, x.model, x.input_tokens, x.cached_tokens, x.cache_write_tokens, x.output_tokens, x.cost_num, x.unpriced
    from jsonb_to_recordset($2::jsonb) as x(request_id text, at timestamptz, combo text, model text, input_tokens bigint, cached_tokens bigint, cache_write_tokens bigint, output_tokens bigint, cost_num numeric, unpriced boolean)
    on conflict (company_id, request_id) do update set cost_num = excluded.cost_num, unpriced = excluded.unpriced where o.unpriced and not excluded.unpriced`, [company, JSON.stringify(data)]);
}

/** Requests summed per minute, combo and upstream model. */
export async function requestGroups(db: Db, company: string, from: string): Promise<RequestGroup[]> {
  const rows = await db.query<Record<string, any>>(`select min(r.at) as at, r.combo, sum(r.input_tokens)::text as input_tokens, sum(r.cached_tokens)::text as cached_tokens, sum(r.cache_write_tokens)::text as cache_write_tokens,
    sum(r.output_tokens)::text as output_tokens, trunc(sum(r.cost_num))::text as cost_num, count(*)::int as requests, count(*) filter (where r.unpriced)::int as unpriced
    from ${db.namespace}.orca_requests r where r.company_id = $1 and r.at >= $2::timestamptz group by date_trunc('minute', r.at), r.combo order by 1`, [company, from]);
  return rows.map((r) => ({ at: Date.parse(iso(r.at)), combo: r.combo, input: Number(r.input_tokens), cached: Number(r.cached_tokens), cacheWrite: Number(r.cache_write_tokens), output: Number(r.output_tokens), costNum: String(r.cost_num), requests: Number(r.requests), unpriced: Number(r.unpriced) }));
}
export async function pruneRequests(db: Db, company: string, before: string): Promise<void> {
  await db.execute(`delete from ${db.namespace}.orca_requests where company_id = $1 and at < $2::timestamptz`, [company, before]);
}

export interface NewCost { key: string; occurredAt: string; kind: 'billed' | 'notional'; amountCents: string; body: Record<string, unknown> }
export interface PendingCost { key: string; body: Record<string, unknown>; attempts: number }

/** Saves the exact request body before anything is sent. A key is taken once: the first body wins. */
export async function claimCosts(db: Db, company: string, costs: NewCost[], at: string): Promise<number> {
  let taken = 0;
  for (let i = 0; i < costs.length; i += 500) {
    const chunk = costs.slice(i, i + 500).map((c) => ({ key: c.key, occurred_at: c.occurredAt, kind: c.kind, amount_cents: c.amountCents, request_body: c.body }));
    const r = await db.execute(`insert into ${db.namespace}.orca_costs (company_id, key, occurred_at, kind, amount_cents, request_body, state, updated_at)
      select $1::uuid, x.key, x.occurred_at, x.kind, x.amount_cents, x.request_body, 'pending', $2::timestamptz
      from jsonb_to_recordset($3::jsonb) as x(key text, occurred_at timestamptz, kind text, amount_cents numeric, request_body jsonb)
      on conflict (company_id, key) do nothing`, [company, at, JSON.stringify(chunk)]);
    taken += r.rowCount;
  }
  return taken;
}
export async function pendingCosts(db: Db, company: string, limit: number): Promise<PendingCost[]> {
  const rows = await db.query<Record<string, any>>(`select key, request_body, attempts from ${db.namespace}.orca_costs where company_id = $1 and state = 'pending' order by occurred_at, key limit $2`, [company, limit]);
  return rows.map((r) => ({ key: r.key, body: r.request_body, attempts: Number(r.attempts) }));
}
export async function setCost(db: Db, company: string, key: string, state: 'pending' | 'recorded' | 'failed' | 'superseded', at: string, extra: { eventId?: string | null; error?: string | null } = {}): Promise<void> {
  await db.execute(`update ${db.namespace}.orca_costs set state = $3, cost_event_id = coalesce($4::uuid, cost_event_id), last_error = $5, attempts = attempts + 1, updated_at = $6 where company_id = $1 and key = $2`,
    [company, key, state, extra.eventId ?? null, extra.error ?? null, at]);
}
