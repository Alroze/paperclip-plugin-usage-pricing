// The worker side of the setup page: address, access key, billing default, price fallback and the upgrade from 0.1.
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { actions, type Actor, type ConnectResult } from '../src/actions.ts';
import { drain, planRecord, startBatch, autoRecord } from '../src/ledger/recorder.ts';
import { forgetAddress, paperclipAddress } from '../src/ledger/client.ts';
import { loadSettings, patchSettings } from '../src/settings.ts';
import { getState, setState } from '../src/store/db.ts';
import { syncPrices } from '../src/sync.ts';
import { setupView } from '../src/views.ts';
import { COMPANY, LITELLM, SECRET, TOKEN, fakeOmniRoute, fakePaperclip, gateway, reset, startDb, testHost, type Fake, type FakeOmni, type TestHost, seed } from './fakes.ts';
import type { TestPg } from './pg-helper.ts';

const pg = await startDb() as TestPg;
const skip = !pg;
let paper: Fake, omni: FakeOmni, host: TestHost;
const owner: Actor = { type: 'user', userId: 'owner-user', companyId: COMPANY };
const LIST = { ...LITELLM, 'test/unknown': { litellm_provider: 'elsewhere', input_cost_per_token: 2e-6, output_cost_per_token: 4e-6 } };
const keyOnly = { paperclipKey: { type: 'secret_ref', secretId: SECRET.paperclip } };

before(async () => { if (skip) return; paper = await fakePaperclip(pg); omni = await fakeOmniRoute(); });
after(async () => { if (skip) return; await paper.stop(); await omni.stop(); await pg.stop(); });
beforeEach(async () => {
  if (skip) return;
  await reset(pg);
  paper.requests = []; paper.adjustments.clear(); paper.health = { status: 'ok', deploymentMode: 'authenticated', commit: 'abc123' };
  host = testHost(pg, { ...keyOnly }, LIST);
  host.sockets = [{ origin: paper.origin, own: false }];
});

const act = <T = any>(key: string, params: Record<string, unknown> = {}, actor = owner) => actions(host)[key]!(params, actor) as Promise<T>;
const tokensSent = () => paper.requests.filter((r) => r.auth).map((r) => r.url);

describe('setup', { skip }, () => {
  test('the first visit downloads the price list once; a choice to switch it off is kept', async () => {
    assert.equal((await loadSettings(host, COMPANY)).litellmEnabled, true);
    await act('setup.begin');
    assert.equal((await setupView(host, COMPANY)).status.sources.litellm!.models, 2);
    assert.equal((await act('setup.begin')).prices, null);
    await act('settings.update', { litellmEnabled: false });
    host.clock.t += 3_600_000;
    assert.equal((await act('setup.begin')).prices, null);
    assert.equal((await loadSettings(host, COMPANY)).litellmEnabled, false);
  });

  test('upgrade from 0.1: the stored default "off" is not a choice; other settings and the saved key stay', async () => {
    await setState(host.db, COMPANY, 'settings', { litellmEnabled: false, autoRecord: true, notionalPaused: true, pauseOnBudget: false, budgetAck: null }, new Date(host.now()).toISOString());
    const settings = await loadSettings(host, COMPANY);
    assert.deepEqual([settings.litellmEnabled, settings.autoRecord, settings.notionalPaused, settings.gatewayBilling, settings.gatewayBillingConfirmed], [true, true, true, null, false]);
    // a 0.1 config: address and key saved together
    host.raw = { paperclipUrl: paper.origin, paperclipKeyOrigin: paper.origin, ...keyOnly, omnirouteUrl: omni.origin, omnirouteKeyOrigin: omni.origin, omnirouteKey: { type: 'secret_ref', secretId: SECRET.omniroute } };
    await syncPrices(host, COMPANY);
    const view = await setupView(host, COMPANY);
    assert.deepEqual([view.recording.address, view.recording.problem, view.status.sources.omniroute!.errorCode], [paper.origin, null, null]);
  });

  test('address: the server’s own socket wins over a saved loopback guess, and no token is used to check', async () => {
    host.raw = { paperclipUrl: 'http://127.0.0.1:1', paperclipKeyOrigin: 'http://127.0.0.1:1', ...keyOnly };
    assert.equal((await paperclipAddress(host, COMPANY, await host.config(COMPANY)))!.origin, paper.origin);
    assert.deepEqual(tokensSent(), []);
    const result = await act<ConnectResult>('paperclip.connect', { keyId: SECRET.paperclip, keyName: 'k', expiresAt: '2027-01-01T00:00:00Z' });
    assert.deepEqual(result, { status: 'ok', address: paper.origin });
    assert.deepEqual((await setupView(host, COMPANY)).recording.key, { keyId: SECRET.paperclip, name: 'k', expiresAt: '2027-01-01T00:00:00.000Z', createdBy: 'owner-user', createdByName: null });
  });

  test('address: a candidate that fails the health check never gets the token', async () => {
    host.sockets = [];
    for (const page of [{ candidates: [paper.origin], commit: 'other' }, { candidates: [paper.origin] }, { candidates: ['http://gateway.example.com'], commit: 'abc123' }]) {
      forgetAddress(host);
      assert.equal((await act<ConnectResult>('paperclip.connect', page)).status, 'no_address');
    }
    paper.health = { hello: 'world' };
    assert.equal((await act<ConnectResult>('paperclip.connect', { candidates: [paper.origin], commit: 'abc123' })).status, 'no_address');
    assert.equal((await act<ConnectResult>('paperclip.connect', { url: paper.origin })).status, 'no_address');
    assert.deepEqual(tokensSent(), []);
    assert.equal((await setupView(host, COMPANY)).recording.address, null);
    await assert.rejects(startBatch(host, COMPANY, 'record', {}, null, 'u'), /paperclip_unreachable/);
  });

  test('address: without /proc the page’s candidate is checked, used and remembered', async () => {
    host.sockets = [];
    assert.deepEqual(await act('paperclip.connect', { candidates: [paper.origin], commit: 'abc123' }), { status: 'ok', address: paper.origin });
    // after a restart nothing is in memory and no page is open
    forgetAddress(host);
    assert.equal((await setupView(host, COMPANY)).recording.address, paper.origin);
    paper.health = { status: 'ok', deploymentMode: 'authenticated', commit: 'another-build' };
    assert.equal((await setupView(host, COMPANY)).recording.address, null);
  });

  test('only an owner or admin may connect, disconnect or choose billing', async () => {
    for (const userId of ['viewer-user', 'gone-admin']) {
      for (const key of ['paperclip.connect', 'paperclip.disconnect', 'gateway.billing', 'gateway.disconnect', 'setup.begin']) await assert.rejects(act(key, { billing: 'billed' }, { ...owner, userId }), /forbidden/);
    }
  });

  test('disconnect turns automatic adding off and forgets the key', async () => {
    await patchSettings(host, COMPANY, { autoRecord: true });
    await act('paperclip.connect', { keyId: SECRET.paperclip });
    await act('paperclip.disconnect');
    assert.equal((await loadSettings(host, COMPANY)).autoRecord, false);
    assert.equal(await getState(host.db, COMPANY, 'paperclipKey'), null);
  });

  test('billing: default per token, subscription by prefix, an answer for the gateway, a rule per model', async () => {
    await gateway(pg, { model: 'test/unknown', connectionId: 'conn-1' });
    await gateway(pg, { model: 'cc/claude-test-1' });
    await syncPrices(host, COMPANY);
    let view = await setupView(host, COMPANY);
    assert.deepEqual(view.gateway.connectionIds, ['conn-1']);
    const by = () => Object.fromEntries(view.gateway.models.map((m) => [m.model, [m.kind, m.basis, m.priced, m.source]]));
    // without a gateway connection an exact id in the public list is enough; a prefixed id is not
    assert.deepEqual(by(), { 'test/unknown': ['billed', 'default', true, 'litellm'], 'cc/claude-test-1': ['notional', 'prefix', false, null] });
    await act('gateway.billing', { billing: 'notional' });
    view = await setupView(host, COMPANY);
    assert.deepEqual([by()['test/unknown']!.slice(0, 2), view.gateway.confirmed], [['notional', 'gateway'], true]);
    await act('rule.save', { provider: 'openai', biller: 'unknown', model: 'test/unknown', treatment: 'billed' });
    view = await setupView(host, COMPANY);
    assert.deepEqual(by()['test/unknown']!.slice(0, 2), ['billed', 'rule']);
    await act('rule.delete', { provider: 'openai', biller: 'unknown', model: 'test/unknown' });
    await act('gateway.billing', { billing: 'ignore' });
    view = await setupView(host, COMPANY);
    assert.deepEqual(view.gateway.models.map((m) => [m.priced, m.reason]), [[false, 'not_priced_by_choice'], [false, 'not_priced_by_choice']]);
    assert.equal((await planRecord(host, COMPANY, {})).count, 0);
  });

  test('automatic adding skips assumed labels until a person has seen them', async () => {
    await gateway(pg, { model: 'test/unknown', input: 1_000_000, output: 0 });
    await seed(pg, { usage: { costUsd: 0.5 } });
    await syncPrices(host, COMPANY);
    await patchSettings(host, COMPANY, { autoRecord: true });
    await autoRecord(host, COMPANY);
    await drain(host, COMPANY);
    assert.equal(paper.adjustments.size, 1, 'the subscription cost only');
    let view = await setupView(host, COMPANY);
    assert.deepEqual([view.recording.pending, view.recording.held, view.gateway.confirmed], [1, 1, false]);

    const plan = await planRecord(host, COMPANY, {});
    assert.deepEqual([plan.billing, plan.billedCents], [{ billedModels: 1, notionalModels: 0, assumed: true, fromName: false }, '200.0000000']);
    assert.equal((await planRecord(host, COMPANY, {}, 'auto')).held, 1);
    await act('record.start', { previewHash: plan.hash });
    await host.settled();
    assert.equal((await loadSettings(host, COMPANY)).gatewayBillingConfirmed, true);
    await gateway(pg, { model: 'test/unknown', input: 1_000_000, output: 0 });
    await autoRecord(host, COMPANY);
    await drain(host, COMPANY);
    view = await setupView(host, COMPANY);
    assert.deepEqual([paper.adjustments.size, view.recording.pending, view.recording.added.count], [3, 0, 3]);
  });

  test('a gateway model without a catalog price falls back to the public list by exact id', async () => {
    host.raw = { omnirouteUrl: omni.origin, omnirouteKeyOrigin: omni.origin, omnirouteKey: { type: 'secret_ref', secretId: SECRET.omniroute } };
    await syncPrices(host, COMPANY);
    await gateway(pg, { model: 'test/unknown' });
    await gateway(pg, { model: 'test/priced' });
    host.clock.t += 86_400_000;
    await syncPrices(host, COMPANY);
    await gateway(pg, { model: 'auto/fast' });
    await gateway(pg, { model: 'test/free' });
    const view = await setupView(host, COMPANY);
    assert.deepEqual(Object.fromEntries(view.gateway.models.map((m) => [m.model, [m.source, m.reason]])), {
      'test/unknown': ['litellm', null], 'test/priced': ['omniroute', null], 'auto/fast': [null, 'combo_auto'], 'test/free': [null, 'no_price_in_catalog'],
    });
    omni.mode = '401';
    await syncPrices(host, COMPANY);
    const first = (await setupView(host, COMPANY)).status.sources.omniroute!.failingSince;
    host.clock.t += 86_400_000;
    await syncPrices(host, COMPANY);
    assert.equal((await setupView(host, COMPANY)).status.sources.omniroute!.failingSince, first);
    omni.mode = 'ok';
  });

  test('the token appears in no log, state or view', async () => {
    await act('paperclip.connect', { keyId: SECRET.paperclip });
    const state = await pg.query<{ v: string }>(`select value::text as v from plugin_usage_pricing_ae562c4740.sync_state`);
    assert.doesNotMatch(JSON.stringify([host.logs, state, await setupView(host, COMPANY)]), new RegExp(TOKEN.paperclip));
  });
});
