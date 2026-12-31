// A throwaway Postgres with minimal copies of the core tables, a fake Paperclip accounting API and a fake OmniRoute.
// All ids, models, prices and keys here are made up.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { adjustCostSchema, centsToUnits } from '@paperclipai/shared';
import { startPg, type TestPg } from './pg-helper.ts';
import type { Host, Member } from '../src/host.ts';
import { parseConfig } from '../src/config.ts';

export const NS = 'plugin_usage_pricing_ae562c4740';
export const COMPANY = '11111111-1111-4111-8111-111111111111';
export const OTHER = '22222222-2222-4222-8222-222222222222';
export const AGENT = 'aaaaaaaa-0000-4000-8000-000000000001';
export const SECRET = { paperclip: 'bbbbbbbb-0000-4000-8000-000000000001', omniroute: 'bbbbbbbb-0000-4000-8000-000000000002', management: 'bbbbbbbb-0000-4000-8000-000000000003' };
export const TOKEN = { paperclip: 'fake-board-token-9f31', omniroute: 'fake-omni-token-5c02', management: 'fake-mgmt-token-77ab' };
export const NOW = Date.parse('2026-03-20T12:00:00Z');

// Every statement is also checked by the real host's SQL guard when a Paperclip install is present.
const HOST_DB = process.env.PC_HOST_PLUGIN_DB ?? `${homedir()}/.paperclip/cli/current/node_modules/@paperclipai/server/dist/services/plugin-database.js`;
const guard = await import(HOST_DB).catch(() => null) as null | {
  validatePluginRuntimeQuery(sql: string, ns: string, core: string[]): void;
  validatePluginRuntimeExecute(sql: string, ns: string): void;
  validatePluginMigrationStatement(sql: string, ns: string, core: string[]): void;
};
export const hostGuard = guard;
const CORE = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')).database.coreReadTables as string[];
export const migration = ['001_init.sql', '002_orca.sql'].map((f) => readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8')).join('\n');

const CORE_DDL = [
  'create table public.companies (id uuid primary key, budget_monthly_cents integer not null default 0)',
  "create table public.agents (id uuid primary key, company_id uuid not null, name text not null, status text not null default 'idle', budget_monthly_cents integer not null default 0, runtime_config jsonb not null default '{}')",
  "create table public.heartbeat_runs (id uuid primary key, company_id uuid not null, agent_id uuid not null, status text not null default 'succeeded', usage_json jsonb, cost_accounted_at timestamptz, cost_accounting_pending boolean not null default false, context_snapshot jsonb)",
  `create table public.cost_events (id uuid primary key, company_id uuid not null, agent_id uuid, heartbeat_run_id uuid, idempotency_key text, receipt_hash text, pricing_provenance jsonb, provider text not null, biller text not null, billing_type text not null, cost_status text not null, model text not null, input_tokens integer not null default 0, cached_input_tokens integer not null default 0, output_tokens integer not null default 0, cost_cents numeric(24,7) not null default 0, occurred_at timestamptz not null)`,
];

export async function startDb(): Promise<TestPg | null> {
  const pg = await startPg('America/Los_Angeles');
  if (!pg) return null;
  for (const ddl of CORE_DDL) await pg.query(ddl);
  await pg.query(`create schema ${NS}`);
  await pg.query(migration);
  return pg;
}
export async function reset(pg: TestPg): Promise<void> {
  await pg.query(`drop schema ${NS} cascade`);
  await pg.query(`create schema ${NS}`);
  await pg.query(migration);
  await pg.query('truncate public.companies, public.agents, public.heartbeat_runs, public.cost_events');
  for (const c of [COMPANY, OTHER]) await pg.query('insert into public.companies (id) values ($1)', [c]);
  await pg.query("insert into public.agents (id, company_id, name) values ($1, $2, 'Builder')", [AGENT, COMPANY]);
}

export interface Seed {
  company?: string; provider?: string; biller?: string; billingType?: string; costStatus?: string; model?: string;
  input?: number; cached?: number; output?: number; cost?: string; at?: string; usage?: Record<string, unknown>; key?: 'final' | number; accounted?: boolean; receipt?: boolean; runId?: string; connectionId?: string;
}
/** One run with one cost event. Defaults to a settled Claude subscription run. */
export async function seed(pg: TestPg, s: Seed = {}): Promise<{ eventId: string; runId: string }> {
  const company = s.company ?? COMPANY, runId = s.runId ?? randomUUID(), eventId = randomUUID(), at = s.at ?? '2026-03-19T10:00:00Z';
  if (!s.runId) await pg.query('insert into public.heartbeat_runs (id, company_id, agent_id, usage_json, cost_accounted_at, context_snapshot) values ($1, $2, $3, $4, $5, $6)',
    [runId, company, AGENT, JSON.stringify(s.usage ?? {}), s.accounted === false ? null : at, s.connectionId ? JSON.stringify({ aiConnection: { connectionId: s.connectionId } }) : null]);
  const key = typeof s.key === 'number' ? `heartbeat:${runId}:model:${s.key}` : `heartbeat:${runId}:final`;
  await pg.query(`insert into public.cost_events (id, company_id, agent_id, heartbeat_run_id, idempotency_key, receipt_hash, provider, biller, billing_type, cost_status, model, input_tokens, cached_input_tokens, output_tokens, cost_cents, occurred_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [eventId, company, AGENT, runId, key, s.receipt === false ? null : 'hash', s.provider ?? 'anthropic', s.biller ?? 'anthropic', s.billingType ?? 'subscription_included', s.costStatus ?? 'reported',
      s.model ?? 'claude-test-1', s.input ?? 1000, s.cached ?? 0, s.output ?? 100, s.cost ?? '0', at]);
  return { eventId, runId };
}
export const gateway = (pg: TestPg, s: Seed = {}) => seed(pg, { provider: 'openai', biller: 'unknown', billingType: 'metered_api', costStatus: 'unpriced', model: 'test-combo', ...s });

export const event = async (pg: TestPg, id: string) => (await pg.query<{ cost: string; status: string; version: string | null }>("select cost_cents::text as cost, cost_status as status, pricing_provenance ->> 'version' as version from public.cost_events where id = $1", [id]))[0]!;

async function body(req: IncomingMessage): Promise<string> { const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer); return Buffer.concat(chunks).toString('utf8'); }
const send = (res: ServerResponse, status: number, json: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(json)); };

export interface Fake {
  origin: string; stop(): Promise<void>;
  /** Queue one behaviour for the next adjustment calls. */
  script: ('ok' | '401' | '429' | '500' | 'timeout_after_commit' | 'foreign' | '400' | 'drop')[];
  adjustments: Map<string, { hash: string; id: string; eventId: string }>;
  requests: { method: string; url: string; auth: string | undefined; body: string }[];
  policies: unknown[]; budgetStatus: number; health: Record<string, unknown>;
}

export async function fakePaperclip(pg: TestPg): Promise<Fake> {
  const fake = { script: [] as Fake['script'], adjustments: new Map(), requests: [] as Fake['requests'], policies: [] as unknown[], budgetStatus: 200, health: { status: 'ok', deploymentMode: 'local_trusted', bootId: 'boot-test', commit: 'abc123' } } as unknown as Fake;
  const server = createServer(async (req, res) => {
    const text = await body(req);
    fake.requests.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body: text });
    if (req.url === '/api/health') return send(res, 200, fake.health);
    if (req.headers.authorization !== `Bearer ${TOKEN.paperclip}`) return send(res, 401, { error: 'unauthorized' });
    if (req.url!.endsWith('/budgets/overview')) return send(res, fake.budgetStatus, { policies: fake.policies });
    const m = /^\/api\/companies\/([^/]+)\/accounting\/events\/([^/]+)\/adjustments$/.exec(req.url!);
    if (!m || req.method !== 'POST') return send(res, 404, {});
    const [, company, eventId] = m;
    const step = fake.script.shift() ?? 'ok';
    if (step === '401') return send(res, 401, {});
    if (step === '429') return send(res, 429, {}, { 'retry-after': '2' });
    if (step === '500') return send(res, 500, {});
    if (step === '400') return send(res, 400, {});
    if (step === 'drop') return req.socket.destroy();
    if (step === 'foreign') await pg.query("update public.cost_events set cost_cents = 7, pricing_provenance = '{\"version\":\"someone-else\"}' where id = $1", [eventId]);
    const parsed = adjustCostSchema.parse(JSON.parse(text));
    const hash = JSON.stringify(parsed);
    const known = fake.adjustments.get(parsed.idempotencyKey);
    if (known) return known.hash === hash ? send(res, 201, { id: known.id }) : send(res, 409, { error: 'Correction key already has different contents' });
    const [ev] = await pg.query<{ cost: string }>('select cost_cents::text as cost from public.cost_events where id = $1 and company_id = $2', [eventId, company]);
    if (!ev) return send(res, 404, {});
    if (centsToUnits(ev.cost) !== centsToUnits(parsed.expectedCents)) return send(res, 409, { error: 'Charge changed since review' });
    const id = randomUUID();
    fake.adjustments.set(parsed.idempotencyKey, { hash, id, eventId: eventId! });
    await pg.query('update public.cost_events set cost_cents = $2, cost_status = $3, pricing_provenance = $4 where id = $1',
      [eventId, parsed.correctedCents, parsed.pricing.source === 'rate_card' ? 'estimated' : 'reported', JSON.stringify(parsed.pricing)]);
    if (step === 'timeout_after_commit') return req.socket.destroy();
    send(res, 201, { id });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  fake.stop = () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); });
  return fake;
}

export interface FakeOmni { origin: string; stop(): Promise<void>; mode: 'ok' | '401' | 'redirect' | 'huge' | 'slow'; models: unknown[]; hits: number; statusCode: number; statusDoc: unknown; callLogs: unknown; analytics: unknown; usageUrls: string[] }
export async function fakeOmniRoute(): Promise<FakeOmni> {
  const fake = {
    mode: 'ok', hits: 0, statusCode: 200, callLogs: [], analytics: {}, usageUrls: [],
    statusDoc: { generatedAt: '2026-03-20T11:59:00Z', usage: { daily: { costUsd: 1.5, tokens: { total: 1200 } }, cost: { usedUsd: 12.25, resetAt: '2026-04-01T00:00:00Z', usedPercent: 24.5 }, tokens: { totalTokens: 99000 } },
      accountQuotas: [{ provider: 'codex', plan: 'prolite', available: true, fetchedAt: '2026-03-20T11:58:00Z', quotas: { weekly: { usedPercentage: 41, resetAt: '2026-03-25T00:00:00Z' } } }] },
    models: [
      { id: 'test/priced', owned_by: 'test', pricing: { input: 2, output: 8, cached: 0.5 } },
      { id: 'test-combo', owned_by: 'combo', pricing: { input: 1, output: 4, cached: 0.1, cache_creation: 1.25 } },
      { id: 'auto/fast', owned_by: 'combo' },
      { id: 'test/unknown', owned_by: 'test' },
      { id: 'test/free', owned_by: 'test', pricing: { input: 0, output: 0, cached: 0 } },
    ],
  } as unknown as FakeOmni;
  const server = createServer((req, res) => {
    fake.hits++;
    if (req.url!.startsWith('/api/usage/')) {
      // management endpoints: only the management token, the client key is refused like the real gateway does
      if (req.headers.authorization !== `Bearer ${TOKEN.management}`) return send(res, 403, { error: 'forbidden' });
      fake.usageUrls.push(req.url!);
      return send(res, 200, req.url!.startsWith('/api/usage/call-logs') ? fake.callLogs : fake.analytics);
    }
    if (req.headers.authorization !== `Bearer ${TOKEN.omniroute}` || fake.mode === '401') return send(res, 401, {});
    if (fake.mode === 'redirect') { res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' }); return res.end(); }
    if (fake.mode === 'huge') return send(res, 200, { data: [], pad: 'x'.repeat(10_000) });
    if (fake.mode === 'slow') return;
    if (req.url === '/v1/me/status') return send(res, fake.statusCode, fake.statusDoc);
    send(res, 200, { object: 'list', data: fake.models });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  fake.stop = () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); });
  return fake;
}

export interface TestHost extends Host {
  raw: Record<string, unknown>; secrets: Record<string, string>; logs: string[]; activities: string[]; memberList: Member[]; clock: { t: number };
  settled(): Promise<void>; sleeps: number[];
  /** What the worker would read from the server's own sockets. */
  sockets: { origin: string; own: boolean }[];
}

export function testHost(pg: TestPg, raw: Record<string, unknown> = {}, litellm: unknown = null): TestHost {
  const logs: string[] = [], activities: string[] = [], background: Promise<void>[] = [], sleeps: number[] = [];
  const clock = { t: NOW };
  const check = (sql: string, params: unknown[] = []) => {
    const used = new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    if (used.size !== params.length || [...used].some((i) => i < 1 || i > params.length)) throw new Error(`parameter mismatch in: ${sql}`);
  };
  const h: TestHost = {
    raw, logs, activities, clock, sleeps, sockets: [],
    secrets: { [SECRET.paperclip]: TOKEN.paperclip, [SECRET.omniroute]: TOKEN.omniroute, [SECRET.management]: TOKEN.management },
    memberList: [
      { principalType: 'user', principalId: 'owner-user', status: 'active', membershipRole: 'owner' },
      { principalType: 'user', principalId: 'viewer-user', status: 'active', membershipRole: 'viewer' },
      { principalType: 'user', principalId: 'gone-admin', status: 'suspended', membershipRole: 'admin' },
    ],
    db: {
      namespace: NS,
      query: async (sql, params) => { guard?.validatePluginRuntimeQuery(sql, NS, CORE); check(sql, params); return JSON.parse(JSON.stringify(await pg.query(sql, params))); },
      execute: async (sql, params) => { guard?.validatePluginRuntimeExecute(sql, NS); check(sql, params); return pg.execute(sql, params); },
    },
    listeners: async () => h.sockets,
    now: () => clock.t,
    uuid: () => randomUUID(),
    sleep: async (ms) => { sleeps.push(ms); },
    log: { info: (m, x) => logs.push(`${m} ${JSON.stringify(x ?? {})}`), warn: (m, x) => logs.push(`${m} ${JSON.stringify(x ?? {})}`) },
    config: async (c) => parseConfig(c === COMPANY ? h.raw : {}),
    resolveSecret: async (_c, ref) => { const v = h.secrets[ref.secretId]; if (!v) throw new Error('no secret'); return v; },
    httpFetch: async () => (litellm === null ? new Response('no', { status: 503 }) : new Response(JSON.stringify(litellm), { status: 200 })),
    members: async (c) => (c === COMPANY ? h.memberList : []),
    activity: async (_c, message) => { activities.push(message); },
    background: (fn) => { background.push(fn()); },
    settled: async () => { await Promise.all(background.splice(0)); },
  };
  return h;
}

export const fullConfig = (paperclip: string, omni?: string) => ({
  paperclipUrl: paperclip, paperclipKeyOrigin: paperclip, paperclipKey: { type: 'secret_ref', secretId: SECRET.paperclip },
  ...(omni ? { omnirouteUrl: omni, omnirouteKeyOrigin: omni, omnirouteKey: { type: 'secret_ref', secretId: SECRET.omniroute } } : {}),
});

export const withManagementKey = (raw: Record<string, unknown>, omni: string) => ({ ...raw, omnirouteUrl: omni, omnirouteKeyOrigin: omni, omnirouteManagementKey: { type: 'secret_ref', secretId: SECRET.management }, omnirouteManagementKeyOrigin: omni });

export const LITELLM = {
  sample_spec: {},
  'claude-test-1': { litellm_provider: 'anthropic', input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, cache_read_input_token_cost: 3e-7, cache_creation_input_token_cost: 3.75e-6, cache_creation_input_token_cost_above_1hr: 6e-6 },
  'gpt-test-1': { litellm_provider: 'openai', input_cost_per_token: 1.25e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 1.25e-7, input_cost_per_token_above_200k_tokens: 2.5e-6 },
  'other-model': { litellm_provider: 'elsewhere', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
};
