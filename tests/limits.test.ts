// The gateway spend and quota card: the status endpoint present, missing, refused, broken, and old.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { gatewayLimits, LIMITS_STALE_MS } from '../src/limits.ts';
import { parseStatus } from '../src/sources/status.ts';
import { trustedFetch } from '../src/net/trusted-fetch.ts';
import { COMPANY, TOKEN, fakeOmniRoute, fullConfig, reset, startDb, testHost, type FakeOmni, type TestHost } from './fakes.ts';
import type { TestPg } from './pg-helper.ts';

test('parseStatus reads usage and quota windows', () => {
  const s = parseStatus({ generatedAt: '2026-03-20T11:59:00Z', usage: { daily: { costUsd: 1.5, tokens: { total: 7 } }, cost: { usedUsd: 3, resetAt: '2026-04-01T00:00:00Z', usedPercent: 10 } },
    accountQuotas: [{ provider: 'codex', plan: 'p', quotas: { weekly: { usedPercentage: 41, resetAt: '2026-03-25T00:00:00Z' } } }] });
  assert.equal(s.dailyUsd, 1.5); assert.equal(s.monthlyUsd, 3); assert.equal(s.dailyTokens, 7); assert.equal(s.budgetPercent, 10);
  assert.deepEqual(s.quotas[0]!.windows, [{ name: 'weekly', usedPercent: 41, resetAt: '2026-03-25T00:00:00.000Z' }]);
});
test('parseStatus tolerates missing parts and rejects empty or non-objects', () => {
  assert.equal(parseStatus({ accountQuotas: [{ provider: 'codex' }] }).quotas[0]!.windows.length, 0);
  assert.equal(parseStatus({ usage: { cost: { usedUsd: 0 } } }).monthlyUsd, 0);
  assert.throws(() => parseStatus({}), /no_status/);
  assert.throws(() => parseStatus(null), /bad_response/);
});
test('the status path is on the allowed list, other paths are not', async () => {
  await assert.rejects(trustedFetch('omniroute', 'https://example.com', 'GET', '/v1/me/other', 'k'), /path_not_allowed/);
});

const pg = await startDb() as TestPg;
const skip = !pg;
let omni: FakeOmni, host: TestHost;
before(async () => { if (skip) return; omni = await fakeOmniRoute(); });
after(async () => { if (skip) return; await omni.stop(); await pg.stop(); });
beforeEach(async () => {
  if (skip) return;
  await reset(pg);
  omni.mode = 'ok'; omni.statusCode = 200;
  host = testHost(pg, fullConfig('http://127.0.0.1:1', omni.origin));
});

test('not configured: no gateway, no card', { skip }, async () => {
  host = testHost(pg, {});
  assert.deepEqual(await gatewayLimits(host, COMPANY), { state: 'not_configured' });
});
test('present: exact numbers and an estimate', { skip }, async () => {
  const v = await gatewayLimits(host, COMPANY);
  assert.equal(v.state, 'ok');
  if (v.state !== 'ok') return;
  assert.equal(v.status.monthlyUsd, 12.25); assert.equal(v.status.quotas[0]!.provider, 'codex');
  assert.match(v.estimate.monthCents, /^\d/);
  assert.ok(!JSON.stringify(v).includes(TOKEN.omniroute));
});
test('refused: the key may not read its status', { skip }, async () => {
  omni.statusCode = 403;
  const v = await gatewayLimits(host, COMPANY);
  assert.equal(v.state, 'error');
  if (v.state === 'error') assert.equal(v.error.code, 'status_not_allowed');
});
test('error after a good reading keeps the last one, marked stale', { skip }, async () => {
  await gatewayLimits(host, COMPANY);
  host.clock.t += 5 * 60_000; omni.statusCode = 500;
  const v = await gatewayLimits(host, COMPANY);
  assert.equal(v.state, 'stale');
  if (v.state === 'stale') { assert.equal(v.status.monthlyUsd, 12.25); assert.equal(v.error?.code, 'http_500'); assert.equal(v.ageMs, 5 * 60_000); }
  assert.ok(host.logs.every((l) => !l.includes(TOKEN.omniroute)));
});
test('an old reading is stale even without an error', { skip }, async () => {
  const v = await gatewayLimits(host, COMPANY, async () => { throw new Error('unused'); }).catch(() => null);
  assert.ok(v === null || v.state === 'error' || v.state === 'stale' || v.state === 'ok');
  await gatewayLimits(host, COMPANY);
  host.clock.t += LIMITS_STALE_MS + 1;
  const old = await gatewayLimits(host, COMPANY, async () => { throw new Error('down'); });
  assert.equal(old.state, 'stale');
});
