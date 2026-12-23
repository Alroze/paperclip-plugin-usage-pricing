import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { adjustCostSchema, pluginManifestV1Schema } from '@paperclipai/shared';
import { readFileSync } from 'node:fs';
import { actions, type Actor } from '../src/actions.ts';
import { priceUsageJob, syncPricesJob } from '../src/jobs.ts';
import { drain, planRecord, planReverse, startBatch, stopBatch, autoRecord } from '../src/ledger/recorder.ts';
import { checkBudgets, CAP_KEYS } from '../src/ledger/budget-check.ts';
import { evaluate } from '../src/evaluate.ts';
import { loadSettings, patchSettings } from '../src/settings.ts';
import { syncPrices } from '../src/sync.ts';
import { listBatches, ledgerRows, saveRule, takeLease, claimRows } from '../src/store/db.ts';
import { overview, runView, setupView } from '../src/views.ts';
import { AGENT, COMPANY, OTHER, LITELLM, TOKEN, SECRET, hostGuard, migration, NS, event, fakeOmniRoute, fakePaperclip, fullConfig, gateway, reset, seed, startDb, testHost, type Fake, type FakeOmni, type TestHost } from './fakes.ts';
import type { TestPg } from './pg-helper.ts';

const pg = await startDb() as TestPg;
const skip = !pg;
let paper: Fake, omni: FakeOmni, host: TestHost;
const owner: Actor = { type: 'user', userId: 'owner-user', companyId: COMPANY };

before(async () => { if (skip) return; paper = await fakePaperclip(pg); omni = await fakeOmniRoute(); });
after(async () => { if (skip) return; await paper.stop(); await omni.stop(); await pg.stop(); });
beforeEach(async () => {
  if (skip) return;
  await reset(pg);
  paper.script = []; paper.adjustments.clear(); paper.requests = []; paper.policies = []; paper.budgetStatus = 200; omni.mode = 'ok';
  host = testHost(pg, fullConfig(paper.origin, omni.origin), LITELLM);
  await patchSettings(host, COMPANY, { litellmEnabled: true });
  await syncPrices(host, COMPANY);
});

const record = async (h = host) => { const p = await planRecord(h, COMPANY, {}); const id = await startBatch(h, COMPANY, 'record', {}, p.hash, 'owner-user'); await drain(h, COMPANY); return { id, p }; };
const batch = async (id: string) => (await listBatches(host.db, COMPANY)).find((b) => b.id === id)!;
const states = async () => [...(await ledgerRows(host.db, COMPANY)).values()].map((r) => r.state).sort();
const claudeRun = () => seed(pg, { usage: { costUsd: 0.5 } });

describe('ledger', { skip }, () => {
  test('migration and manifest pass the real host rules', () => {
    pluginManifestV1Schema.parse(JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')));
    if (!hostGuard) return;
    const core = ['cost_events', 'heartbeat_runs', 'agents', 'companies'];
    for (const statement of migration.split(';').map((s) => s.trim()).filter(Boolean)) hostGuard.validatePluginMigrationStatement(statement, NS, core);
  });

  test('preview, record, compare totals, reverse: totals restored and one adjustment per event', async () => {
    const a = await claudeRun();
    const b = await seed(pg, { provider: 'openai', biller: 'openai', model: 'gpt-test-1', input: 1_000_000, output: 0 });
    const c = await gateway(pg, { input: 1_000_000, output: 0 });
    let plan = await planRecord(host, COMPANY, {});
    assert.equal(plan.count, 3, 'gateway usage is billed by default');
    const rule = (treatment: 'billed' | 'notional') => saveRule(host.db, COMPANY, { provider: 'openai', biller: 'unknown', model: 'test-combo', treatment, priceSource: 'omniroute', priceMode: 'catalog', priceKey: 'test-combo', confirmedFree: false }, 'u', new Date(host.now()).toISOString());
    await rule('notional');
    await assert.rejects(startBatch(host, COMPANY, 'record', {}, plan.hash, 'owner-user'), /preview_changed/);
    await rule('billed');
    plan = await planRecord(host, COMPANY, {});
    assert.deepEqual([plan.count, plan.notionalCents, plan.billedCents], [3, '175.0000000', '100.0000000']);
    assert.equal(plan.monthAfterCents, '275.0000000');
    for (const claim of plan.claims) adjustCostSchema.parse(claim.body);
    const { id } = await record();
    assert.deepEqual(await states(), ['recorded', 'recorded', 'recorded']);
    assert.equal((await batch(id)).status, 'done');
    assert.equal(paper.adjustments.size, 3);
    assert.deepEqual(await event(pg, a.eventId), { cost: '50.0000000', status: 'estimated', version: 'usage-pricing/1:notional:claude-code' });
    assert.match((await event(pg, c.eventId)).version!, /^usage-pricing\/1:billed:omniroute:\d{8}$/);
    const view = await overview(host, COMPANY, {});
    assert.deepEqual([view.totals.recordedNotionalCents, view.totals.recordedBilledCents, view.totals.unrecorded], ['175.0000000', '100.0000000', 0]);
    assert.equal((await planRecord(host, COMPANY, {})).count, 0, 'recording twice writes nothing');

    const back = await planReverse(host, COMPANY, {});
    assert.deepEqual([back.count, back.monthAfterCents], [3, '0.0000000']);
    await startBatch(host, COMPANY, 'reverse', {}, back.hash, 'owner-user');
    await drain(host, COMPANY);
    assert.deepEqual(await states(), ['reversed', 'reversed', 'reversed']);
    for (const e of [a, b, c]) assert.equal((await event(pg, e.eventId)).cost, '0.0000000');
    const after = await overview(host, COMPANY, {});
    assert.equal(after.totals.notionalCents, '175.0000000', 'the estimate is still shown');
    assert.equal(after.totals.recordedNotionalCents, '0.0000000');
    assert.deepEqual([after.totals.billedCents, after.totals.unrecorded, after.totals.notCovered], ['100.0000000', 3, 0], 'reversed gateway events stay covered');
    const recordBatch = (await listBatches(host.db, COMPANY)).find((b) => b.kind === 'record')!;
    assert.deepEqual([recordBatch.done, recordBatch.live], [3, 0], 'history keeps its count after the rows move on');
    assert.equal((await planRecord(host, COMPANY, {})).count, 3, 'and can be recorded again by hand');
  });

  test('reversed events are not recorded again automatically, but can be by hand', async () => {
    await claudeRun(); await record();
    await patchSettings(host, COMPANY, { autoRecord: true });
    const back = await planReverse(host, COMPANY, {});
    await startBatch(host, COMPANY, 'reverse', {}, back.hash, 'owner-user'); await drain(host, COMPANY);
    await autoRecord(host, COMPANY); await drain(host, COMPANY);
    assert.deepEqual(await states(), ['reversed']);
    const again = await planRecord(host, COMPANY, {});
    assert.equal(again.count, 1);
    assert.match((again.claims[0]!.body as { idempotencyKey: string }).idempotencyKey, /:2$|:3$/);
  });

  test('timeout after commit and 500 end with exactly one adjustment', async () => {
    const a = await claudeRun(); await claudeRun();
    paper.script = ['timeout_after_commit', '500'];
    await record();
    assert.ok((await states()).includes('uncertain'));
    await drain(host, COMPANY);
    assert.deepEqual(await states(), ['recorded', 'recorded']);
    assert.equal(paper.adjustments.size, 2);
    assert.equal((await event(pg, a.eventId)).cost, '50.0000000');
  });

  test('a crash after saving the request resumes with the saved body', async () => {
    await claudeRun();
    const plan = await planRecord(host, COMPANY, {});
    await claimRows(host.db, COMPANY, 'writing', host.uuid(), plan.claims, new Date(host.now()).toISOString());
    await priceUsageJob(host);
    assert.deepEqual(await states(), ['recorded']);
  });

  test('409 from someone else is superseded and left alone; 400 needs attention', async () => {
    const a = await claudeRun();
    paper.script = ['foreign'];
    const { id } = await record();
    assert.deepEqual(await states(), ['superseded']);
    assert.equal((await event(pg, a.eventId)).cost, '7.0000000');
    assert.equal((await batch(id)).attention, 1);
    await claudeRun();
    paper.script = ['400'];
    await record();
    assert.deepEqual(await states(), ['failed', 'superseded']);
  });

  test('401 stops the batch, turns automatic recording off and waits for a new key', async () => {
    await claudeRun(); await claudeRun();
    await patchSettings(host, COMPANY, { autoRecord: true });
    paper.script = ['401'];
    const { id } = await record();
    assert.equal((await loadSettings(host, COMPANY)).autoRecord, false);
    assert.equal((await batch(id)).status, 'blocked');
    assert.equal((await overview(host, COMPANY, {})).status.paperclip.rejected, true);
    const before = paper.requests.length;
    assert.equal(await drain(host, COMPANY), 'rejected');
    assert.equal(paper.requests.length, before);
  });

  test('429 waits for Retry-After', async () => {
    await claudeRun();
    paper.script = ['429'];
    await record();
    assert.ok(host.sleeps.includes(2000));
    assert.deepEqual(await states(), ['recorded']);
  });

  test('stop keeps what is done and returns unsent rows', async () => {
    await claudeRun(); await claudeRun();
    const p = await planRecord(host, COMPANY, {});
    const id = await startBatch(host, COMPANY, 'record', {}, p.hash, 'owner-user');
    await assert.rejects(startBatch(host, COMPANY, 'record', {}, null, 'owner-user'), /batch_running/);
    await stopBatch(host, COMPANY, id);
    await drain(host, COMPANY);
    assert.equal(paper.adjustments.size, 0);
    assert.equal((await batch(id)).status, 'stopped');
    assert.equal((await planRecord(host, COMPANY, {})).count, 2);
  });

  test('one writer per company; the lease expires', async () => {
    assert.equal(await takeLease(host.db, COMPANY, 'a', 1000, 500), true);
    assert.equal(await takeLease(host.db, COMPANY, 'b', 1200, 500), false);
    assert.equal(await takeLease(host.db, COMPANY, 'a', 1300, 500), true);
    assert.equal(await takeLease(host.db, OTHER, 'b', 1300, 500), true);
    assert.equal(await takeLease(host.db, COMPANY, 'b', 5000, 500), true);
  });

  test('settling runs and other companies are left out', async () => {
    await seed(pg, { usage: { costUsd: 1 }, at: new Date(host.now() - 60_000).toISOString() });
    await seed(pg, { usage: { costUsd: 1 }, accounted: false });
    await seed(pg, { company: OTHER, usage: { costUsd: 1 } });
    const p = await planRecord(host, COMPANY, {});
    assert.deepEqual([p.count, p.settling], [0, 2]);
  });

  test('automatic recording only after a manual success, and only when budgets can be checked', async () => {
    await assert.rejects(actions(host)['settings.update']!({ autoRecord: true }, owner), /record_first/);
    await claudeRun(); await record();
    await actions(host)['settings.update']!({ autoRecord: true }, owner);
    await claudeRun();
    paper.budgetStatus = 500;
    await priceUsageJob(host);
    assert.equal(paper.adjustments.size, 1);
    paper.budgetStatus = 200;
    await priceUsageJob(host);
    assert.equal(paper.adjustments.size, 2);
    assert.equal((await listBatches(host.db, COMPANY)).filter((b) => b.trigger === 'auto').length, 1);
  });

  test('budgets: policy, monthly budgets, every cap name, check failure, pause', async () => {
    assert.equal((await checkBudgets(host, COMPANY)).any, false);
    paper.policies = [{ isActive: true, amount: 100, scopeType: 'company', scopeName: 'Test' }, { isActive: false, amount: 5 }];
    assert.equal((await checkBudgets(host, COMPANY)).budgets.length, 1);
    paper.policies = [];
    await pg.query('update public.companies set budget_monthly_cents = 5 where id = $1', [COMPANY]);
    await pg.query('update public.agents set budget_monthly_cents = 5');
    assert.equal((await checkBudgets(host, COMPANY)).budgets.length, 2);
    await pg.query('update public.companies set budget_monthly_cents = 0'); await pg.query('update public.agents set budget_monthly_cents = 0');
    for (const name of CAP_KEYS) {
      await pg.query('update public.agents set runtime_config = $1', [JSON.stringify({ heartbeat: { [name]: 100 } })]);
      assert.equal((await checkBudgets(host, COMPANY)).caps[0]?.cents, 100, name);
    }
    await claudeRun(); await seed(pg, { provider: 'openai', biller: 'unknown', billingType: 'metered_api', costStatus: 'unpriced', model: 'x' });
    await patchSettings(host, COMPANY, { pauseOnBudget: true });
    assert.deepEqual([(await planRecord(host, COMPANY, {})).count, (await planRecord(host, COMPANY, {})).paused], [0, 1]);
    paper.budgetStatus = 500;
    const status = await checkBudgets(host, COMPANY);
    assert.deepEqual([status.ok, status.errorCode], [false, 'http_500']);
    await patchSettings(host, COMPANY, { pauseOnBudget: false });
    const p = await planRecord(host, COMPANY, {});
    await assert.rejects(startBatch(host, COMPANY, 'record', {}, p.hash, 'owner-user'), /budget_check_failed/);
  });

  test('a failed price fetch keeps the last good snapshot and says why', async () => {
    omni.mode = '401';
    host.httpFetch = async () => new Response('', { status: 500 });
    await actions(host)['settings.update']!({}, owner);
    await syncPricesJob(host);
    const view = await overview(host, COMPANY, {});
    assert.equal(view.status.sources.omniroute?.errorCode, 'omniroute_key_rejected');
    assert.equal(view.status.sources.litellm?.errorCode, 'http_500');
    assert.equal(view.status.sources.litellm?.stale, true);
    assert.equal(view.status.hasPrices, true);
    await claudeRun();
    assert.equal((await planRecord(host, COMPANY, {})).count, 1);
  });

  test('a viewer, a suspended admin, an agent and another company are refused', async () => {
    await claudeRun();
    const a = actions(host);
    const callers: Actor[] = [
      { type: 'user', userId: 'viewer-user', companyId: COMPANY }, { type: 'user', userId: 'gone-admin', companyId: COMPANY },
      { type: 'agent', userId: null, companyId: COMPANY }, { type: 'user', userId: 'owner-user', companyId: OTHER }, { type: 'user', userId: 'owner-user', companyId: null },
    ];
    for (const [name, handler] of Object.entries(a)) {
      for (const caller of callers) {
        if (name === 'whoami') assert.deepEqual(await handler({}, caller), { canManage: false });
        else await assert.rejects(handler({ companyId: COMPANY }, caller), /forbidden/, `${name}`);
      }
    }
    assert.equal(paper.adjustments.size, 0);
    host.members = async () => { throw new Error('down'); };
    await assert.rejects(a['record.preview']!({}, owner), /forbidden/);
  });

  test('actions: record in the background, price override, fee, bad input', async () => {
    await gateway(pg, { input: 1_000_000, output: 0 });
    const a = actions(host);
    await a['rule.save']!({ provider: 'openai', biller: 'unknown', model: 'test-combo', treatment: 'notional', priceSource: 'omniroute', priceMode: 'override' }, owner);
    await assert.rejects(a['price.save']!({ provider: 'openai', biller: 'unknown', model: 'test-combo', input: '0', output: '0' }, owner), /free/);
    await assert.rejects(a['price.save']!({ provider: 'openai', biller: 'unknown', model: 'test-combo', input: '-1', output: '1' }, owner), /bad_input/);
    await a['price.save']!({ provider: 'openai', biller: 'unknown', model: 'test-combo', blend: [{ model: 'm1', weight: 50, input: '2', output: '2' }, { model: 'm2', weight: 50, input: '4', output: '4' }] }, owner);
    const preview = await a['record.preview']!({}, owner) as { hash: string; notionalCents: string; claims?: unknown };
    assert.equal(preview.notionalCents, '300.0000000');
    assert.equal(preview.claims, undefined);
    await a['record.start']!({ previewHash: preview.hash }, owner);
    await host.settled();
    assert.equal(paper.adjustments.size, 1);
    assert.equal(host.activities.length, 1);
    await a['fee.save']!({ provider: 'anthropic', monthlyUsd: '20' }, owner);
    assert.equal((await overview(host, COMPANY, {})).fees[0]?.monthlyCents, '2000.0000000');
  });

  test('setup and run views', async () => {
    const run = await claudeRun();
    await gateway(pg);
    const setup = await setupView(host, COMPANY);
    assert.deepEqual([setup.subscription.runs, setup.subscription.notionalCents], [1, '50.0000000']);
    assert.deepEqual([setup.gateway.models[0]!.model, setup.gateway.models[0]!.combo, setup.gateway.models[0]!.priced, setup.gateway.models[0]!.basis], ['test-combo', true, true, 'default']);
    const view = await runView(host, COMPANY, run.runId);
    assert.deepEqual([view.running, view.lines[0]!.status, view.lines[0]!.amountCents], [false, 'not_recorded', '50.0000000']);
    assert.equal((await runView(host, OTHER, run.runId)).lines.length, 0);
    const plan = await planRecord(host, COMPANY, {});
    await startBatch(host, COMPANY, 'record', {}, plan.hash, 'user-1');
    await drain(host, COMPANY);
    const recorded = (await runView(host, COMPANY, run.runId)).lines[0]!;
    assert.deepEqual([recorded.status, recorded.calc?.source], ['recorded', 'claude-code'], 'a recorded run keeps its source');
  });

  test('no token appears in logs, errors, activity, database or view data', async () => {
    await claudeRun();
    paper.script = ['500'];
    await record(); await drain(host, COMPANY);
    omni.mode = '401'; await syncPrices(host, COMPANY);
    const tables = await pg.query<{ t: string }>(`select table_name as t from information_schema.tables where table_schema = '${NS}'`);
    let dump = JSON.stringify([host.logs, host.activities, await overview(host, COMPANY, {}), await setupView(host, COMPANY), await evaluate(host, COMPANY)]);
    for (const { t } of tables) dump += JSON.stringify(await pg.query(`select * from ${NS}.${t}`));
    for (const token of Object.values(TOKEN)) assert.equal(dump.includes(token), false);
    assert.ok(paper.requests.every((r) => r.auth === `Bearer ${TOKEN.paperclip}`), 'each token goes only to its own server');
    assert.ok(SECRET.paperclip && AGENT);
  });
});
