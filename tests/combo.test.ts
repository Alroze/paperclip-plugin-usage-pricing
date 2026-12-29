// Combo reconciliation: pricing logged requests, de-duplication, hourly totals, coverage, spreading a total over events,
// idempotent adjustments, and the check against OmniRoute's analytics. Fixtures are real (scrubbed) OmniRoute responses.
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseConfig } from '../src/config.ts';
import { absorb, freshState, loadCollector, managementAuth, pollCallLogs, type Fetchers } from '../src/combo/collect.ts';
import { addRow, bucketOf, bucketUnits, catalogRate, distribute, effectiveRate, hourCoverage, hourKey, hourStart, HOUR_MS, rateFromAnalytics, rowNumerator, numeratorToUnits, type Hours, type Rate } from '../src/combo/calc.ts';
import { holeMs, loadRecon, reconcileCombos, versionFor } from '../src/combo/reconcile.ts';
import { comboView } from '../src/combo/view.ts';
import { actions } from '../src/actions.ts';
import { collectCombosJob } from '../src/jobs.ts';
import { fetchAnalytics, fetchCallLogs, parseAnalytics, parseCallLogs, type CallRow } from '../src/sources/calllogs.ts';
import { trustedFetch } from '../src/net/trusted-fetch.ts';
import { centsToUnits, unitsToCents } from '../src/pricing/money.ts';
import type { PriceEntry } from '../src/pricing/types.ts';
import { insertSnapshotFor } from './combo-helpers.ts';
import { COMPANY, TOKEN, event, fakeOmniRoute, fakePaperclip, fullConfig, gateway, reset, startDb, testHost, withManagementKey, type Fake, type FakeOmni, type TestHost } from './fakes.ts';
import type { TestPg } from './pg-helper.ts';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const LOGS = fixture('omniroute-call-logs.json');
const ANALYTICS = fixture('omniroute-analytics-window.json');
const rows = parseCallLogs(LOGS);
const SOL: Rate = { input: centsToUnits('200'), cacheRead: centsToUnits('10'), cacheWrite: centsToUnits('200'), output: centsToUnits('1000'), source: 'catalog' };
const QWEN: Rate = { input: centsToUnits('6'), cacheRead: centsToUnits('0.3'), cacheWrite: centsToUnits('6'), output: centsToUnits('36'), source: 'catalog' };
const rateOf = (m: string): Rate | null => (m === 'gpt-6.2-sol' ? SOL : m === 'qwen4-35b-a3b-ud-iq4_xs' ? QWEN : m.includes('nemotron') || m.includes('luna') ? { ...SOL, input: 0n, cacheRead: 0n, cacheWrite: 0n, output: 0n } : null);
const catalogEntry = (key: string, input: string, output: string, cached: string | null, flags = {}): PriceEntry => ({ modelKey: key, input, output, cacheRead: cached, cacheWrite5m: null, cacheWrite1h: null, flags });

describe('fixtures and pricing', () => {
  test('call-log rows parse; the in-flight and failed rows are not billable', () => {
    assert.equal(rows.length, 209);
    const done = rows.filter((r) => r.status === 200 && !r.active);
    assert.ok(done.length > 100);
    assert.ok(rows.filter((r) => r.status !== 200).every((r) => r.tokens.in === 0 && r.tokens.out === 0));
    assert.ok(done.every((r) => r.tokens.in >= r.tokens.cacheRead), 'in includes the cached tokens');
  });

  test('analytics: prompt tokens = fresh + cached, and our price reproduces OmniRoute cost for gpt-6.2-sol and qwen', () => {
    const a = parseAnalytics(ANALYTICS);
    for (const [model, rate] of [['gpt-6.2-sol', SOL], ['qwen4-35b-a3b-ud-iq4_xs', QWEN]] as const) {
      const m = a.models.find((x) => x.model === model)!;
      const fresh = ANALYTICS.byModel.find((x: any) => x.model === model).knownFreshInputTokens;
      assert.equal(m.promptTokens - m.cachedTokens, fresh);
      const units = numeratorToUnits(rowNumerator({ in: m.promptTokens, cacheRead: m.cachedTokens, cacheWrite: 0, out: m.completionTokens }, rate));
      const expected = Number(centsToUnits(m.costCents));
      assert.ok(Math.abs(Number(units) - expected) / expected < 0.0005, `${model}: ${unitsToCents(units)} vs ${m.costCents}`);
    }
  });

  test('effective rate from analytics reproduces the window cost', () => {
    const m = parseAnalytics(ANALYTICS).models.find((x) => x.model === 'gpt-6-luna')!;
    const r = rateFromAnalytics(effectiveRate(m)!);
    const units = numeratorToUnits(rowNumerator({ in: m.promptTokens, cacheRead: m.cachedTokens, cacheWrite: 0, out: m.completionTokens }, r));
    assert.ok(Math.abs(Number(units) - Number(centsToUnits(m.costCents))) / Number(centsToUnits(m.costCents)) < 0.001);
    assert.equal(effectiveRate({ promptTokens: 0, cachedTokens: 0, completionTokens: 0, costCents: '0' }), null);
  });

  test('catalog matching: exact id, last path segment, ambiguity and combos', () => {
    const cat = new Map<string, PriceEntry>([
      ['codex/gpt-6.2-sol', catalogEntry('codex/gpt-6.2-sol', '200', '1000', '10')],
      ['nvidia/nemotron-x', catalogEntry('nvidia/nemotron-x', '0', '0', '0')],
      ['a/dup', catalogEntry('a/dup', '1', '2', null)], ['b/dup', catalogEntry('b/dup', '3', '4', null)],
      ['paperclip-agents-secure', catalogEntry('paperclip-agents-secure', '200', '1000', '10', { combo: true })],
      ['unpriced/m', { ...catalogEntry('unpriced/m', '1', '1', null), input: null }],
    ]);
    assert.equal(catalogRate('gpt-6.2-sol', cat)!.output, centsToUnits('1000'));
    assert.equal(catalogRate('nvidia/nemotron-x', cat)!.input, 0n);
    assert.equal(catalogRate('dup', cat), null);
    assert.equal(catalogRate('paperclip-agents-secure', cat), null);
    assert.equal(catalogRate('m', cat), null);
    assert.equal(catalogRate('missing', cat), null);
    // no cached price: cached input is billed as input
    assert.equal(catalogRate('a/dup', new Map([['a/dup', catalogEntry('a/dup', '1', '2', null)]]))!.cacheRead, centsToUnits('1'));
  });

  test('hourly aggregation per key and combo with the upstream model mix', () => {
    const hours: Hours = {};
    for (const r of rows.filter((x) => x.status === 200 && !x.active)) addRow(hours, r, rateOf(r.model));
    const h = bucketOf(hours, '2026-12-29T00', 'paperclip-app', 'paperclip-agents-secure')!;
    assert.equal(h.requests, 52);
    assert.equal(h.models['qwen4-35b-a3b-ud-iq4_xs']!.requests, 36);
    assert.equal(h.models['gpt-6.2-sol']!.requests, 16);
    const sum = Object.values(h.models).reduce((a, m) => a + BigInt(m.costNum), 0n);
    assert.equal(BigInt(h.costNum), sum);
    // by hand from the rows
    let want = 0n;
    for (const r of rows.filter((x) => x.status === 200 && !x.active && x.comboName === 'paperclip-agents-secure')) want += rowNumerator(r.tokens, rateOf(r.model)!);
    assert.equal(BigInt(h.costNum), want);
    assert.equal(bucketUnits(h), numeratorToUnits(want));
    // the Orca combos are kept apart from the Paperclip combo
    assert.ok(bucketOf(hours, '2026-12-29T00', 'paperclip-app', 'orca-review-secure'));
    // a model with no price is counted and flagged, not free
    const h2: Hours = {};
    addRow(h2, rows.find((r) => r.status === 200 && r.comboName === 'paperclip-agents-secure')!, null);
    assert.equal(bucketOf(h2, '2026-12-29T00', 'paperclip-app', 'paperclip-agents-secure')!.unpriced, 1);
  });
});

describe('collector state', () => {
  const NOW = Date.parse('2026-12-29T00:30:00Z');
  const rate = rateOf;

  test('rows are de-duplicated by id across overlapping polls; in-flight placeholder rows are never counted', () => {
    const s = freshState();
    const first = rows.slice(0, 120), second = rows.slice(60);
    const a = absorb(s, first, NOW, rate, 500);
    s.lastOk = NOW;
    const b = absorb(s, second, NOW + 300_000, rate, 500);
    const done = (list: CallRow[]) => list.filter((r) => r.status === 200 && !r.active).length;
    assert.equal(a, done(first));
    assert.equal(a + b, done(rows));
    assert.equal(absorb(s, rows, NOW + 600_000, rate, 500), 0);
    // a running request is a placeholder with its own id; only its final row is counted
    const live = rows.find((r) => r.active && r.status === 0)!;
    const s2 = freshState();
    absorb(s2, [live], NOW, rate, 500); s2.lastOk = NOW;
    assert.equal(Object.keys(s2.hours).length, 0);
    assert.equal(absorb(s2, [live, { ...live, id: 'final-row', active: false, status: 200, tokens: { in: 10, out: 1, cacheRead: 0, cacheWrite: 0 } }], NOW + 1000, rate, 500), 1);
  });

  test('a full page that does not reach back to the last newest row is a gap, and the hour is incomplete', () => {
    const s = freshState();
    const row = (id: string, at: number): CallRow => ({ id, at, status: 200, active: false, model: 'gpt-6.2-sol', apiKeyName: 'paperclip-app', comboName: 'paperclip-agents-secure', tokens: { in: 10, out: 1, cacheRead: 0, cacheWrite: 0 } });
    const t0 = Date.parse('2026-12-29T00:10:00Z');
    absorb(s, [row('a', t0), row('b', t0 + 1000)], t0 + 2000, rate, 2); s.lastOk = t0 + 2000;
    assert.equal(s.since, t0);
    // next page: two rows (full), both much newer: what happened in between was never returned
    absorb(s, [row('c', t0 + 600_000), row('d', t0 + 601_000)], t0 + 602_000, rate, 2); s.lastOk = t0 + 602_000;
    assert.equal(s.gaps.length, 1);
    // a short page means the log was read to its start: no gap
    const s2 = freshState();
    absorb(s2, [row('a', t0)], t0 + 1, rate, 200); s2.lastOk = t0 + 1;
    absorb(s2, [row('c', t0 + 600_000)], t0 + 600_001, rate, 200);
    assert.equal(s2.gaps.length, 0);
    const cov = { since: s.since, lastOk: Date.parse('2026-12-29T02:00:00Z'), gaps: s.gaps };
    assert.deepEqual(hourCoverage(cov, '2026-12-29T00'), { complete: false, reason: 'before_collecting' });
    assert.deepEqual(hourCoverage({ ...cov, since: hourStart('2026-12-29T00') }, '2026-12-29T00'), { complete: false, reason: 'gap' });
    assert.deepEqual(hourCoverage({ since: 0, lastOk: Date.parse('2026-12-29T01:00:30Z'), gaps: [] }, '2026-12-29T00'), { complete: false, reason: 'not_polled_yet' });
    assert.deepEqual(hourCoverage({ since: 0, lastOk: Date.parse('2026-12-29T01:05:00Z'), gaps: [] }, '2026-12-29T00'), { complete: true });
  });

  test('old ids and hours are pruned', () => {
    const s = freshState();
    const old = Date.parse('2026-12-20T00:10:00Z');
    absorb(s, [{ id: 'o', at: old, status: 200, active: false, model: 'm', apiKeyName: 'k', comboName: 'c', tokens: { in: 1, out: 1, cacheRead: 0, cacheWrite: 0 } }], old + 1, rate, 200);
    assert.equal(Object.keys(s.ids).length, 1);
    absorb(s, [], Date.parse('2026-12-29T00:00:00Z'), rate, 200);
    assert.equal(Object.keys(s.ids).length, 0);
    assert.equal(Object.keys(s.hours).length, 0);
  });
});

describe('distribution', () => {
  test('adds up exactly and follows the weights', () => {
    for (const [total, w] of [[1000n, [1n, 1n, 1n]], [7n, [5n, 0n, 3n]], [123456789n, [10n, 20n, 300n, 7n]], [0n, [1n, 2n]]] as const) {
      const parts = distribute(total, [...w]);
      assert.equal(parts.reduce((a, b) => a + b, 0n), total);
      w.forEach((x, i) => { if (x === 0n) assert.equal(parts[i], 0n); });
    }
    assert.deepEqual(distribute(8n, [1n, 3n]), [2n, 6n]);
    assert.deepEqual(distribute(100n, [0n, 0n]), [0n, 0n]);
  });
});

describe('transport and settings', () => {
  test('only the call-log and analytics paths are allowed on the gateway', async () => {
    for (const p of ['/api/usage/call-logs', '/api/usage/call-logs?limit=5&offset=1', '/api/usage/call-logs?limit=x', '/api/usage/analytics', '/api/usage/analytics?startDate=a&endDate=b', '/api/keys', '/api/settings', '/api/usage/call-logs/1']) {
      await assert.rejects(trustedFetch('omniroute', 'https://example.com', 'GET', p, 'k'), /path_not_allowed/, p);
    }
    await assert.rejects(trustedFetch('omniroute', 'https://example.com', 'POST', '/api/usage/call-logs?limit=200', 'k', '{}'), /path_not_allowed/);
    await assert.rejects(trustedFetch('paperclip', 'https://example.com', 'GET', '/api/usage/call-logs?limit=200', 'k'), /path_not_allowed/);
  });

  test('config: management key reference, origin, combos and key name', () => {
    const d = parseConfig({});
    assert.deepEqual(d.reconcileCombos, ['paperclip-agents-secure', 'paperclip-agents-unsecure']);
    assert.equal(d.omnirouteManagementKey, null);
    assert.equal(d.reconcileApiKey, 'paperclip-app');
    const c = parseConfig({ omnirouteManagementKey: { type: 'secret_ref', secretId: 's' }, omnirouteManagementKeyOrigin: 'https://x', reconcileCombos: ['a', ' b ', 'a', 3, ''], reconcileApiKey: 'k' });
    assert.equal(c.omnirouteManagementKey!.secretId, 's');
    assert.deepEqual(c.reconcileCombos, ['a', 'b']);
    assert.deepEqual(parseConfig({ reconcileCombos: [] }).reconcileCombos, []);
  });
});

const pg = await startDb() as TestPg;
const skip = !pg;
let paper: Fake, omni: FakeOmni, host: TestHost;
const HOUR = '2026-12-29T00';
const CLOCK = Date.parse('2026-12-29T02:30:00Z');
const COMBO = 'paperclip-agents-secure';
before(async () => { if (skip) return; paper = await fakePaperclip(pg); omni = await fakeOmniRoute(); });
after(async () => { if (skip) return; await paper.stop(); await omni.stop(); await pg.stop(); });
beforeEach(async () => {
  if (skip) return;
  await reset(pg);
  paper.script = []; paper.adjustments.clear(); paper.requests = [];
  omni.callLogs = LOGS; omni.analytics = ANALYTICS; omni.usageUrls = [];
  host = testHost(pg, withManagementKey(fullConfig(paper.origin), omni.origin));
  host.clock.t = CLOCK;
});

/** Starts the collector one hour early, as if it had been running, so hour 00 counts as fully seen. */
async function collected(f?: Partial<Fetchers>) {
  const early: CallRow = { id: 'early', at: Date.parse('2026-12-28T23:50:00Z'), status: 200, active: false, model: 'gpt-6-luna', apiKeyName: 'other-key', comboName: null, tokens: { in: 1, out: 1, cacheRead: 0, cacheWrite: 0 } };
  const fetchers: Fetchers = { logs: async () => [...rows, early], analytics: async () => parseAnalytics(ANALYTICS), ...f };
  host.clock.t = Date.parse('2026-12-29T00:30:00Z');
  await insertSnapshotFor(host, [catalogEntry('codex/gpt-6.2-sol', '200', '1000', '10'), catalogEntry('codex/gpt-6-luna', '60', '300', '3')]);
  assert.equal((await pollCallLogs(host, COMPANY, fetchers)).ok, true);
  host.clock.t = Date.parse('2026-12-29T01:20:00Z');
  assert.equal((await pollCallLogs(host, COMPANY, fetchers)).ok, true);
  host.clock.t = CLOCK;
  // OmniRoute's own analytics for the hour agree with the collector (the cross-check tests change this)
  omni.analytics = { summary: { totalCost: 1 }, byModel: [], byApiKey: [{ apiKeyName: 'paperclip-app', requests: 1, cost: Number((await totals()).key) / 1e9 }] };
  return fetchers;
}
const totals: () => Promise<{ s: Awaited<ReturnType<typeof loadCollector>>; b: NonNullable<ReturnType<typeof bucketOf>>; key: bigint }> = async () => {
  const s = await loadCollector(host, COMPANY);
  return { s, b: bucketOf(s.hours, HOUR, 'paperclip-app', COMBO)!, key: Object.values(s.hours[HOUR]!['paperclip-app']!).reduce((a, b) => a + bucketUnits(b), 0n) };
};
const seedEvents = async () => [
  await gateway(pg, { model: COMBO, at: '2026-12-29T00:05:00Z', input: 100_000, cached: 80_000, output: 1000 }),
  await gateway(pg, { model: COMBO, at: '2026-12-29T00:25:00Z', input: 30_000, cached: 0, output: 4000 }),
  await gateway(pg, { model: COMBO, at: '2026-12-29T00:55:00Z', input: 500_000, cached: 450_000, output: 500 }),
];
const sumCost = async (ids: string[]) => { let t = 0n; for (const id of ids) t += centsToUnits((await event(pg, id)).cost); return t; };

describe('collect and reconcile', { skip }, () => {
  test('the management key is only used for the management endpoints, and the client key is refused there', async () => {
    omni.callLogs = LOGS;
    const auth = (await managementAuth(host, COMPANY))!;
    assert.equal(auth.origin, omni.origin);
    assert.equal((await fetchCallLogs(auth.origin, auth.key)).length, 209);
    assert.equal(omni.usageUrls[0], '/api/usage/call-logs?limit=200');
    assert.equal((await fetchAnalytics(auth.origin, auth.key, Date.parse('2026-12-28T12:00:00Z'), Date.parse('2026-12-28T13:00:00Z'))).totalCostCents, parseAnalytics(ANALYTICS).totalCostCents);
    assert.equal(omni.usageUrls[1], '/api/usage/analytics?startDate=2026-12-28T12:00:00Z&endDate=2026-12-28T13:00:00Z');
    await assert.rejects(fetchCallLogs(auth.origin, TOKEN.omniroute), /management_key_rejected/);
    assert.equal(host.logs.some((l) => l.includes(TOKEN.management)), false);
  });

  test('no management key: nothing is polled and the view says so', async () => {
    host = testHost(pg, fullConfig(paper.origin, omni.origin));
    assert.equal((await pollCallLogs(host, COMPANY, { logs: async () => { throw new Error('should not be called'); }, analytics: async () => { throw new Error('no'); } })).error, 'not_configured');
    assert.equal((await comboView(host, COMPANY)).state, 'not_configured');
    assert.equal((await reconcileCombos(host, COMPANY)).error, 'not_configured');
  });

  test('a rejected management key shows in the view and keeps nothing', async () => {
    const f: Fetchers = { logs: async () => { const { PluginError } = await import('../src/errors.ts'); throw new PluginError('management_key_rejected', 'x'); }, analytics: async () => parseAnalytics(ANALYTICS) };
    assert.equal((await pollCallLogs(host, COMPANY, f)).error, 'management_key_rejected');
    const v = await comboView(host, COMPANY);
    assert.equal(v.state, 'rejected');
    assert.match((v as { error: { message: string } }).error.message, /did not accept the management key/);
  });

  test('unpriced events of the combo get the hour total, split by tokens, with provenance; other models are untouched', async () => {
    await collected();
    const ids = (await seedEvents()).map((e) => e.eventId);
    const other = (await gateway(pg, { model: 'some-other-model', at: '2026-12-29T00:30:00Z' })).eventId;
    const { b } = await totals();
    const actual = bucketUnits(b);
    assert.ok(actual > 0n);
    const r = await reconcileCombos(host, COMPANY);
    assert.equal(r.adjusted, 3);
    assert.equal(await sumCost(ids), actual, 'the three events add up to what OmniRoute charged');
    for (const id of ids) { const e = await event(pg, id); assert.equal(e.version, versionFor(HOUR)); assert.equal(e.status, 'estimated'); }
    assert.equal((await event(pg, other)).cost, '0.0000000');
    // shares follow input + 0.1 x cached + 8 x output (x10): 100k in/80k cached/1k out, 30k/0/4k, 500k/450k/500
    const parts = distribute(actual, [100_000n * 10n + 80_000n + 1000n * 80n, 30_000n * 10n + 4000n * 80n, 500_000n * 10n + 450_000n + 500n * 80n]);
    for (const [i, id] of ids.entries()) assert.equal(centsToUnits((await event(pg, id)).cost), parts[i]!);
    const recon = (await loadRecon(host, COMPANY))[`${HOUR}|${COMBO}`]!;
    assert.equal(recon.status, 'adjusted'); assert.equal(recon.adjusted, 3); assert.equal(recon.requests, 52);
    assert.equal(recon.afterUnits, actual.toString());
    assert.equal(recon.beforeUnits, '0');
    const sent = paper.requests.filter((q) => q.url.endsWith('/adjustments')).map((q) => JSON.parse(q.body));
    assert.equal(sent.length, 3);
    for (const body of sent) {
      assert.equal(body.pricing.source, 'rate_card');
      assert.match(body.idempotencyKey, /^usage-pricing:omniroute-reconcile:[0-9a-f-]{36}:2026122900:[0-9a-f]{10}$/);
      assert.match(body.pricing.evidence, /paperclip-agents-secure/);
      assert.match(body.pricing.evidence, /gpt-6\.2-sol/);
      assert.ok(body.pricing.version.length <= 100);
    }
    assert.equal(new Set(sent.map((b) => b.idempotencyKey)).size, 3);
  });

  test('a rerun adjusts nothing; a late event re-spreads the hour without double counting', async () => {
    await collected();
    const ids = (await seedEvents()).map((e) => e.eventId);
    const { b } = await totals();
    const actual = bucketUnits(b);
    await reconcileCombos(host, COMPANY);
    const calls = paper.requests.length;
    const again = await reconcileCombos(host, COMPANY);
    assert.equal(again.adjusted, 0);
    assert.equal(paper.requests.length, calls, 'no request is sent when every event is already at its share');
    assert.equal(paper.adjustments.size, 3);
    assert.equal(await sumCost(ids), actual);
    // a late event arrives in the closed hour
    const late = (await gateway(pg, { model: COMBO, at: '2026-12-29T00:58:00Z', input: 200_000, cached: 0, output: 2000 })).eventId;
    await reconcileCombos(host, COMPANY);
    assert.equal(await sumCost([...ids, late]), actual, 'the hour still adds up to what OmniRoute charged, once');
    assert.ok(centsToUnits((await event(pg, late)).cost) > 0n);
    // and again: stable
    const n = paper.adjustments.size;
    assert.equal((await reconcileCombos(host, COMPANY)).adjusted, 0);
    assert.equal(paper.adjustments.size, n);
  });

  test('an adjustment that was committed but whose answer was lost is not applied twice', async () => {
    await collected();
    const ids = (await seedEvents()).map((e) => e.eventId);
    const { b } = await totals();
    paper.script = ['timeout_after_commit'];
    await reconcileCombos(host, COMPANY);
    const rec = (await loadRecon(host, COMPANY))[`${HOUR}|${COMBO}`]!;
    assert.ok(['adjusted', 'partial'].includes(rec.status));
    await reconcileCombos(host, COMPANY);
    assert.equal(await sumCost(ids), bucketUnits(b));
    assert.equal(paper.adjustments.size, 3);
  });

  test('events already at list price are replaced, not added to', async () => {
    await collected();
    const ids = (await seedEvents()).map((e) => e.eventId);
    for (const id of ids) await pg.query("update public.cost_events set cost_cents = 50, cost_status = 'estimated', pricing_provenance = $2 where id = $1", [id, JSON.stringify({ version: 'usage-pricing/1:billed:manual:20261228' })]);
    const { b } = await totals();
    await reconcileCombos(host, COMPANY);
    assert.equal(await sumCost(ids), bucketUnits(b));
    const rec = (await loadRecon(host, COMPANY))[`${HOUR}|${COMBO}`]!;
    assert.equal(rec.beforeUnits, centsToUnits('150').toString());
    const v = await comboView(host, COMPANY);
    const line = (v as { combos: { combo: string; adjustedCents: string; recordedCents: string; actualCents: string }[] }).combos.find((c) => c.combo === COMBO)!;
    assert.equal(line.recordedCents, unitsToCents(bucketUnits(b)));
    assert.equal(centsToUnits(line.adjustedCents.replace('-', '')) , centsToUnits('150') - bucketUnits(b) > 0n ? centsToUnits('150') - bucketUnits(b) : bucketUnits(b) - centsToUnits('150'));
  });

  test('an hour the collector did not see completely is not adjusted and is flagged', async () => {
    const f: Fetchers = { logs: async () => rows, analytics: async () => parseAnalytics(ANALYTICS) };
    host.clock.t = Date.parse('2026-12-29T00:30:00Z');
    await pollCallLogs(host, COMPANY, f);
    host.clock.t = Date.parse('2026-12-29T01:20:00Z');
    await pollCallLogs(host, COMPANY, f);
    host.clock.t = CLOCK;
    const ids = (await seedEvents()).map((e) => e.eventId);
    const r = await reconcileCombos(host, COMPANY);
    assert.equal(r.adjusted, 0);
    assert.equal(await sumCost(ids), 0n);
    assert.equal(paper.requests.filter((q) => q.url.endsWith('/adjustments')).length, 0);
    const v = await comboView(host, COMPANY) as { incomplete: number; hours: { status: string; reason: string }[] };
    assert.equal(v.incomplete, 1);
    assert.equal(v.hours[0]!.reason, 'before_collecting');
  });

  test('an hour that is still open, or a model with no price, is not adjusted', async () => {
    await collected({ analytics: async () => { throw new Error('no analytics'); } });
    const ids = (await seedEvents()).map((e) => e.eventId);
    // remove the catalog so luna/qwen have no price and analytics fails: unpriced requests block the hour
    await pg.query("delete from plugin_usage_pricing_ae562c4740.price_entries");
    const s = await loadCollector(host, COMPANY);
    bucketOf(s.hours, HOUR, 'paperclip-app', COMBO)!.unpriced = 2;
    const { setState } = await import('../src/store/db.ts');
    await setState(host.db, COMPANY, 'combo:collector', s, new Date().toISOString());
    assert.equal((await reconcileCombos(host, COMPANY)).adjusted, 0);
    assert.equal((await loadRecon(host, COMPANY))[`${HOUR}|${COMBO}`]!.status, 'unpriced_model');
    assert.equal(await sumCost(ids), 0n);
    // open hour: the clock is inside hour 00
    host.clock.t = Date.parse('2026-12-29T00:58:00Z');
    assert.equal((await reconcileCombos(host, COMPANY)).hours, 0);
  });

  test('analytics cross-check: a key total that disagrees blocks the hour, a matching one shows the difference', async () => {
    await collected();
    const ids = (await seedEvents()).map((e) => e.eventId);
    const { key } = await totals();
    const analyticsFor = (units: bigint) => parseAnalytics({ summary: { totalCost: 1 }, byModel: [], byApiKey: [{ apiKeyName: 'paperclip-app', requests: 1, cost: Number(units) / 1e9 }] });
    const bad = await reconcileCombos(host, COMPANY, { logs: async () => rows, analytics: async () => analyticsFor(key * 3n) });
    assert.equal(bad.adjusted, 0);
    let rec = (await loadRecon(host, COMPANY))[`${HOUR}|${COMBO}`]!;
    assert.equal(rec.status, 'mismatch');
    assert.equal(await sumCost(ids), 0n);
    const good = await reconcileCombos(host, COMPANY, { logs: async () => rows, analytics: async () => analyticsFor(key + key / 100n) });
    assert.equal(good.adjusted, 3);
    rec = (await loadRecon(host, COMPANY))[`${HOUR}|${COMBO}`]!;
    assert.equal(rec.status, 'adjusted');
    assert.ok(Math.abs(Number(BigInt(rec.cross!.analyticsUnits) - BigInt(rec.cross!.collectorUnits))) <= Number(key) / 50);
    const v = await comboView(host, COMPANY) as { hours: { analyticsCents: string | null }[] };
    assert.ok(v.hours[0]!.analyticsCents);
  });

  test('a short hole in the log is tolerated only when the analytics agree; a long or disagreeing one stays incomplete', async () => {
    await collected();
    const ids = (await seedEvents()).map((e) => e.eventId);
    const { key } = await totals();
    const analyticsFor = (units: bigint) => parseAnalytics({ summary: { totalCost: 1 }, byModel: [], byApiKey: [{ apiKeyName: 'paperclip-app', requests: 1, cost: Number(units) / 1e9 }] });
    const s = await loadCollector(host, COMPANY);
    const { setState } = await import('../src/store/db.ts');
    const at = (hhmmss: string) => Date.parse(`2026-12-29T${hhmmss}Z`);
    s.gaps = [[at('00:40:00'), at('00:41:06')]];
    await setState(host.db, COMPANY, 'combo:collector', s, new Date().toISOString());
    const far = await reconcileCombos(host, COMPANY, { logs: async () => rows, analytics: async () => analyticsFor(key * 2n) });
    assert.equal(far.adjusted, 0);
    assert.equal((await loadRecon(host, COMPANY))[`${HOUR}|${COMBO}`]!.reason, 'gap');
    assert.equal(await sumCost(ids), 0n);
    s.gaps = [[at('00:10:00'), at('00:20:00')]];
    await setState(host.db, COMPANY, 'combo:collector', s, new Date().toISOString());
    assert.equal((await reconcileCombos(host, COMPANY, { logs: async () => rows, analytics: async () => analyticsFor(key) })).adjusted, 0, 'ten minutes of hole is too long');
    s.gaps = [[at('00:40:00'), at('00:41:06')]];
    await setState(host.db, COMPANY, 'combo:collector', s, new Date().toISOString());
    const ok = await reconcileCombos(host, COMPANY, { logs: async () => rows, analytics: async () => analyticsFor(key + key / 100n) });
    assert.equal(ok.adjusted, 3);
    assert.equal((await loadRecon(host, COMPANY))[`${HOUR}|${COMBO}`]!.status, 'adjusted');
    assert.equal(await sumCost(ids), bucketUnits((await totals()).b));
    const sent = paper.requests.filter((q) => q.url.endsWith('/adjustments')).map((q) => JSON.parse(q.body));
    for (const body of sent) assert.match(body.pricing.evidence, /hole of 66 s/);
  });

  test('holeMs counts only the part of a hole inside the hour', () => {
    const at = (t: string) => Date.parse(`2026-12-29T${t}Z`);
    assert.equal(holeMs([[at('11:55:02'), at('11:56:08')], [at('12:00:06'), at('12:00:18')]], '2026-12-29T12'), 12_000);
    assert.equal(holeMs([[at('11:59:30'), at('12:00:30')]], '2026-12-29T12'), 30_000);
    assert.equal(holeMs([], '2026-12-29T12'), 0);
  });

  test('a refused Paperclip key stops the run and is recorded', async () => {
    await collected();
    await seedEvents();
    paper.script = ['401'];
    const r = await reconcileCombos(host, COMPANY);
    assert.equal(r.adjusted, 0);
    assert.equal((await loadRecon(host, COMPANY))[`${HOUR}|${COMBO}`]!.status, 'rejected');
  });

  test('the job and the manual action poll and reconcile; the view shows today, the model mix and the state', async () => {
    host.clock.t = Date.parse('2026-12-29T00:30:00Z');
    await insertSnapshotFor(host, [catalogEntry('codex/gpt-6.2-sol', '200', '1000', '10'), catalogEntry('codex/gpt-6-luna', '60', '300', '3')]);
    await (await import('../src/store/db.ts')).setState(host.db, COMPANY, 'seen', { at: 1 }, new Date().toISOString());
    omni.callLogs = LOGS;
    await collectCombosJob(host);
    assert.equal(omni.usageUrls[0], '/api/usage/call-logs?limit=200');
    const s = await loadCollector(host, COMPANY);
    assert.ok(s.lastOk);
    const v = await comboView(host, COMPANY) as { state: string; combos: { combo: string; requests: number; models: { model: string }[]; reconciled: boolean }[] };
    assert.equal(v.state, 'ok');
    const line = v.combos.find((c) => c.combo === COMBO)!;
    assert.equal(line.requests, 52);
    assert.deepEqual(line.models.map((m) => m.model).sort(), ['gpt-6.2-sol', 'qwen4-35b-a3b-ud-iq4_xs']);
    assert.equal(v.combos.find((c) => c.combo === 'orca-review-secure')!.reconciled, false);
    // the manual action
    const act = actions(host)['combo.reconcile']!;
    assert.deepEqual(await act({}, { type: 'user', userId: 'owner-user', companyId: COMPANY }), { started: true });
    await host.settled();
    await actions(host)['combo.disconnect']!({}, { type: 'user', userId: 'owner-user', companyId: COMPANY });
    assert.equal((await loadCollector(host, COMPANY)).lastOk, null);
    await assert.rejects(actions(host)['combo.reconcile']!({}, { type: 'user', userId: 'viewer-user', companyId: COMPANY }), /forbidden/);
  });

  test('no secret value reaches the logs', async () => {
    await collected();
    await seedEvents();
    await reconcileCombos(host, COMPANY);
    assert.equal(host.logs.some((l) => l.includes(TOKEN.management) || l.includes(TOKEN.paperclip)), false);
  });
});
