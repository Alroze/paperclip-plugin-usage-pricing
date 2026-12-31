// Orca worker usage: attribution of logged requests to workers, pricing, the report back to the Orca bridge and the
// cost events. All ids, models and prices are made up.
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createCostEventSchema } from '@paperclipai/shared';
import { collectCombosJob, priceUsageJob } from '../src/jobs.ts';
import { pollCallLogs } from '../src/combo/collect.ts';
import { attribute, UNATTRIBUTED, type OrcaWorker, type RequestGroup } from '../src/orca/attribute.ts';
import { priceTranscript } from '../src/orca/price.ts';
import { orcaSync, ORCA_API } from '../src/orca/sync.ts';
import { planReverse, planRecord } from '../src/ledger/recorder.ts';
import { evaluate } from '../src/evaluate.ts';
import { patchSettings } from '../src/settings.ts';
import { syncPrices } from '../src/sync.ts';
import { AGENT, COMPANY, LITELLM, NOW, TOKEN, fakeOmniRoute, fullConfig, reset, startDb, testHost, withManagementKey, type FakeOmni, type TestHost } from './fakes.ts';
import type { TestPg } from './pg-helper.ts';

const HOUR = 3_600_000;
const ISSUE = 'cccccccc-0000-4000-8000-000000000001';
const PROJECT = 'dddddddd-0000-4000-8000-000000000001';
const id = (n: number) => `eeeeeeee-0000-4000-8000-${String(n).padStart(12, '0')}`;
const worker = (n: number, over: Partial<OrcaWorker> = {}): OrcaWorker => ({ id: id(n), issueId: ISSUE, issueIdentifier: 'ALR-1', projectId: PROJECT, agentId: AGENT, agentKind: 'opencode', model: 'omniroute/orca-developer-secure', combo: 'orca-developer-secure', launchedAt: NOW, firedAt: null, closedAt: null, ...over });
const group = (min: number, over: Partial<RequestGroup> = {}): RequestGroup => ({ at: NOW + min * 60_000, combo: 'orca-developer-secure', input: 101, cached: 10, cacheWrite: 0, output: 7, costNum: '3000001', requests: 1, unpriced: 0, ...over });

describe('attribution', () => {
  test('one worker takes its requests; overlapping workers split them exactly and are marked estimated', () => {
    const shares = attribute([group(1), group(31)], [worker(1), worker(2, { launchedAt: NOW + 30 * 60_000 })], NOW + HOUR);
    const a = shares.find((s) => s.workerId === id(1))!, b = shares.find((s) => s.workerId === id(2))!;
    assert.deepEqual([a.input + b.input, a.output + b.output, a.requests + b.requests, a.costNum + b.costNum], [202, 14, 2, 6000002n]);
    assert.deepEqual([a.input, b.input, a.estimated, b.estimated], [152, 50, true, true]);
  });
  test('a finished worker waiting to be closed does not share a running one\'s requests', () => {
    const shares = attribute([group(20)], [worker(1, { firedAt: NOW + 10 * 60_000 }), worker(2)], NOW + HOUR);
    assert.deepEqual(shares.map((s) => [s.workerId, s.estimated]), [[id(2), false]]);
    const alone = attribute([group(20)], [worker(1, { firedAt: NOW + 10 * 60_000, closedAt: NOW + HOUR })], NOW + HOUR);
    assert.equal(alone[0]!.workerId, id(1));
  });
  test('another combo, or a time outside every worker, is nobody\'s', () => {
    const shares = attribute([group(-5), group(70), group(5, { combo: 'orca-review-secure' })], [worker(1, { closedAt: NOW + HOUR })], NOW + 2 * HOUR);
    assert.ok(shares.every((s) => s.workerId === UNATTRIBUTED));
  });
});

test('Claude usage is priced with both cache-write rates; an unknown model stays unpriced', () => {
  const entry = { modelKey: 'm', input: '300', cacheRead: '30', cacheWrite5m: '375', cacheWrite1h: '600', output: '1500', flags: {} };
  const snapshots = { omniroute: [], litellm: [{ id: 's', source: 'litellm' as const, effectiveFrom: '2026-01-01T00:00:00Z', fetchedAt: '2026-01-01T00:00:00Z', entries: new Map([['m', entry]]) }] };
  const usage = { workerId: id(1), hour: '2026-03-20T10', model: 'm', requests: 2, input: 1_000_000, cached: 1_000_000, cacheWrite5m: 1_000_000, cacheWrite1h: 1_000_000, output: 1_000_000 };
  const row = priceTranscript(usage, 'claude', 'notional', snapshots);
  assert.deepEqual([row.costCents, row.input, row.cacheWrite, row.unpriced], ['2805.0000000', 3_000_000, 2_000_000, 0]);
  assert.deepEqual([priceTranscript({ ...usage, model: 'x' }, 'claude', 'notional', snapshots).unpriced], [2]);
});

const pg = await startDb() as TestPg;
const skip = !pg;

describe('orca sync', { skip }, () => {
  let omni: FakeOmni, host: TestHost, origin = '', stop: () => void;
  let workers: OrcaWorker[] = [], usage: unknown[] = [], reports: { rows: any[]; replaceFrom?: string }[] = [], events = new Map<string, { body: string; id: string }>();
  let posted: any[] = [], eventStatus: number[] = [], orcaStatus = 200, partial = false;

  before(async () => {
    omni = await fakeOmniRoute();
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const text = Buffer.concat(chunks).toString('utf8');
      const send = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      if (req.url === '/api/health') return send(200, { status: 'ok', deploymentMode: 'local_trusted', bootId: 'b' });
      if (req.headers.authorization !== `Bearer ${TOKEN.paperclip}`) return send(401, {});
      if (req.url!.endsWith('/budgets/overview')) return send(200, { policies: [] });
      if (req.url!.startsWith(`${ORCA_API}/workers?`)) return send(orcaStatus, { workers, usage, partial });
      if (req.url === ORCA_API) { reports.push(JSON.parse(text)); return send(200, {}); }
      if (req.url === `/api/companies/${COMPANY}/cost-events` && req.method === 'POST') {
        const body = createCostEventSchema.parse(JSON.parse(text));
        const forced = eventStatus.shift();
        if (forced) return send(forced, {});
        const known = events.get(body.idempotencyKey!);
        if (known) return known.body === text ? send(201, { id: known.id }) : send(409, {});
        const eventId = randomUUID();
        events.set(body.idempotencyKey!, { body: text, id: eventId });
        posted.push(body);
        await pg.query(`insert into public.cost_events (id, company_id, agent_id, idempotency_key, pricing_provenance, provider, biller, billing_type, cost_status, model, input_tokens, cached_input_tokens, output_tokens, cost_cents, occurred_at)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`, [eventId, COMPANY, body.agentId, body.idempotencyKey, JSON.stringify(body.pricingProvenance), body.provider, body.biller, body.billingType, body.costStatus, body.model, body.inputTokens, body.cachedInputTokens, body.outputTokens, body.costCents, body.occurredAt]);
        return send(201, { id: eventId });
      }
      send(404, {});
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    stop = () => { server.closeAllConnections(); server.close(); };
  });
  after(async () => { stop(); await omni.stop(); await pg.stop(); });

  const T0 = NOW - 2 * HOUR;
  const log = (n: number, atMin: number, over: Record<string, unknown> = {}) => ({ id: `r${n}`, timestamp: new Date(T0 + atMin * 60_000).toISOString(), status: 200, active: false, model: 'test/priced', apiKeyName: 'paperclip-app', comboName: 'orca-developer-secure', tokens: { in: 1_000_000, out: 0, cacheRead: 0, cacheWrite: 0 }, ...over });

  beforeEach(async () => {
    await reset(pg);
    workers = [worker(1, { launchedAt: T0 }), worker(2, { launchedAt: T0 + 30 * 60_000 }), worker(3, { agentKind: 'claude', model: 'claude-test-1', combo: null, launchedAt: T0 })];
    usage = [{ workerId: id(3), hour: new Date(T0).toISOString().slice(0, 13), model: 'claude-test-1', requests: 4, input: 1_000_000, cached: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 }];
    reports = []; posted = []; events = new Map(); eventStatus = []; orcaStatus = 200; partial = false;
    host = testHost(pg, { ...withManagementKey(fullConfig(origin, omni.origin), omni.origin), omnirouteKey: { type: 'secret_ref', secretId: 'bbbbbbbb-0000-4000-8000-000000000002' }, settleMinutes: 10 }, LITELLM);
    await patchSettings(host, COMPANY, { litellmEnabled: true, autoRecord: true });
    await syncPrices(host, COMPANY);
    // recording starts with the first sync
    host.clock.t = T0;
    await orcaSync(host, COMPANY);
    host.clock.t = NOW;
    reports = [];
    omni.callLogs = [log(1, 10), log(2, 40), log(3, 45, { comboName: 'nvidia-free' }), log(4, 50, { status: 500 }), log(5, 55, { apiKeyName: 'other' })];
    await pollCallLogs(host, COMPANY);
    await pollCallLogs(host, COMPANY);
  });

  const stored = async () => (await pg.query<{ n: number }>('select count(*)::int as n from plugin_usage_pricing_ae562c4740.orca_requests'))[0]!.n;

  test('logged orca requests are kept once, however often the page is read', async () => {
    assert.equal(await stored(), 3);
    await collectCombosJob(host);
    assert.equal(await stored(), 3);
  });

  test('usage is reported to the Orca bridge and recorded once per worker, model and closed hour', async () => {
    const state = (await orcaSync(host, COMPANY))!;
    assert.equal(state.error, null);
    const rows = reports[0]!.rows;
    assert.ok(reports[0]!.replaceFrom);
    // 3 requests of $2 each: the first is worker 1's alone, the other two are split
    assert.deepEqual(rows.map((r) => [r.workerId, r.source, r.billing, r.input, r.costCents, r.estimated]).sort(), [
      [id(1), 'omniroute', 'billed', 2_000_000, '400.0000000', true], [id(2), 'omniroute', 'billed', 1_000_000, '200.0000000', true], [id(3), 'claude', 'notional', 1_000_000, '300.0000000', false],
    ]);
    assert.deepEqual(posted.map((p) => [p.agentId, p.issueId, p.projectId, p.billingType, p.provider, p.costCents]).sort(), [
      [AGENT, ISSUE, PROJECT, 'metered_api', 'omniroute', '200.0000000'], [AGENT, ISSUE, PROJECT, 'metered_api', 'omniroute', '400.0000000'], [AGENT, ISSUE, PROJECT, 'subscription_included', 'anthropic', '300.0000000'],
    ]);
    await priceUsageJob(host);
    await orcaSync(host, COMPANY);
    assert.equal(posted.length, 3, 'a repeat records nothing more');
    // they are the plugin's own records: not priced again, and reversible
    assert.deepEqual((await evaluate(host, COMPANY)).map((i) => i.status), ['recorded', 'recorded', 'recorded']);
    assert.equal((await planRecord(host, COMPANY, {})).count, 0);
    assert.equal((await planReverse(host, COMPANY, {})).count, 3);
  });

  test('a failed write is retried with the same body; an open hour waits', async () => {
    eventStatus = [500];
    await orcaSync(host, COMPANY);
    assert.equal(posted.length, 2);
    workers = workers.map((w) => ({ ...w, closedAt: NOW - HOUR, issueIdentifier: 'CHANGED' }));
    await orcaSync(host, COMPANY);
    assert.equal(posted.length, 3);
    assert.ok(posted.every((p) => p.pricingProvenance.evidence.includes('ALR-1')));
    omni.callLogs = [log(9, 118)];
    await pollCallLogs(host, COMPANY);
    workers = [worker(1, { launchedAt: T0 })];
    await orcaSync(host, COMPANY);
    assert.equal(posted.length, 3, 'the running hour is not recorded yet');
  });

  test('nothing is recorded with automatic recording off, but the usage is still shown', async () => {
    await patchSettings(host, COMPANY, { autoRecord: false });
    await orcaSync(host, COMPANY);
    assert.equal(posted.length, 0);
    assert.equal(reports[0]!.rows.length, 3);
  });

  test('a partial export adds to what the Orca bridge has instead of replacing it', async () => {
    partial = true;
    await orcaSync(host, COMPANY);
    assert.equal(reports[0]!.replaceFrom, undefined);
  });

  test('a missing Orca bridge is noted and changes nothing', async () => {
    orcaStatus = 404;
    const state = (await orcaSync(host, COMPANY))!;
    assert.equal(state.error!.code, 'orca_not_available');
    assert.equal(posted.length, 0);
  });
});
