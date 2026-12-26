import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculate, blendRates } from '../src/pricing/calculate.ts';
import { price, tokensOf, reportedCents, type PricingContext } from '../src/pricing/resolve.ts';
import { classify, routeKey, settleBlock, treatmentFor, SUBSCRIPTION_PREFIXES } from '../src/pricing/classify.ts';
import { shiftToCents } from '../src/pricing/money.ts';
import { parseLiteLlm } from '../src/sources/litellm.ts';
import { parseOmniRoute } from '../src/sources/omniroute.ts';
import type { RouteRule, Snapshot, UsageEvent } from '../src/pricing/types.ts';
import { LITELLM } from './fakes.ts';
import { pluginPagePath, prefixFromPath } from '../src/ui/format.ts';

const R = { input: '300.0000000', cacheRead: '30.0000000', cacheWrite5m: '375.0000000', cacheWrite1h: '600.0000000', output: '1500.0000000' };
const ok = (r: ReturnType<typeof calculate>) => { assert.ok(r.ok, JSON.stringify(r)); return r; };

test('each formula line, OpenAI', () => {
  const t = (o: Partial<{ input: number; cached: number; cacheWrite: number | null; output: number }>) => ok(calculate({ input: 0, cached: 0, cacheWrite: 0, output: 0, ...o }, R, 'openai')).amountCents;
  assert.equal(t({ input: 1_000_000 }), '300.0000000');
  assert.equal(t({ cached: 1_000_000 }), '30.0000000');
  assert.equal(t({ input: 1_000_000, cacheWrite: 1_000_000 }), '375.0000000');
  assert.equal(t({ output: 1_000_000 }), '1500.0000000');
});

test('rounds once, half up, to 7 places; large counts stay exact', () => {
  const tiny = { input: '0.0000005', cacheRead: null, cacheWrite5m: null, cacheWrite1h: null, output: '0' };
  assert.equal(ok(calculate({ input: 1_000_000, cached: 0, cacheWrite: 0, output: 0 }, tiny, 'openai')).amountCents, '0.0000005');
  assert.equal(ok(calculate({ input: 100_000, cached: 0, cacheWrite: 0, output: 0 }, tiny, 'openai')).amountCents, '0.0000001');
  assert.equal(ok(calculate({ input: 99_999, cached: 0, cacheWrite: 0, output: 0 }, tiny, 'openai')).amountCents, '0.0000000');
  assert.equal(ok(calculate({ input: 9_000_000_000_001, cached: 0, cacheWrite: 0, output: 0 }, R, 'openai')).amountCents, '2700000000.0003000');
});

test('invalid tokens and missing prices are refused, never priced at zero', () => {
  const t = { input: 10, cached: 5, cacheWrite: null, output: 1 };
  assert.deepEqual(calculate({ ...t, cacheWrite: 11 }, R, 'openai'), { ok: false, reason: 'invalid_tokens' });
  assert.deepEqual(calculate({ ...t, output: -1 }, R, 'openai'), { ok: false, reason: 'invalid_tokens' });
  assert.deepEqual(calculate(t, { ...R, cacheRead: null }, 'openai'), { ok: false, reason: 'no_price_in_catalog' });
  assert.deepEqual(calculate(t, { ...R, input: null }, 'openai'), { ok: false, reason: 'no_price_in_catalog' });
  assert.ok(calculate({ ...t, cached: 0 }, { ...R, cacheRead: null }, 'openai').ok);
});

test('unknown Claude cache writes are priced at the 1-hour rate and labelled an upper estimate', () => {
  const r = ok(calculate({ input: 1_000_000, cached: 0, cacheWrite: null, output: 0 }, R, 'anthropic'));
  assert.equal(r.amountCents, '600.0000000');
  assert.equal(r.upper, true);
  const o = ok(calculate({ input: 1_000_000, cached: 0, cacheWrite: null, output: 0 }, R, 'openai'));
  assert.equal(o.amountCents, '300.0000000');
  assert.match(o.notes.join(), /not reported/);
});

test('blend weights must add to 100', () => {
  const a = { model: 'a', weight: 75, input: '100', cacheRead: '10', cacheWrite: null, output: '200' };
  const b = { ...a, model: 'b', weight: 25, input: '500', output: '600' };
  assert.equal(blendRates([a, b]).input, '200.0000000');
  assert.equal(blendRates([a, b]).cacheWrite5m, null);
  assert.throws(() => blendRates([a]), /100/);
  assert.throws(() => blendRates([{ ...a, weight: 0 }, { ...b, weight: 100 }]), /positive/);
});

test('catalog parsers convert units and keep unknown as null', () => {
  assert.equal(shiftToCents(3.75e-6, 8), '375.0000000');
  assert.equal(shiftToCents(-1, 8), null);
  const lite = parseLiteLlm(LITELLM);
  assert.deepEqual(lite.map((e) => e.modelKey).sort(), ['claude-test-1', 'gpt-test-1']);
  assert.equal(lite[0]!.cacheWrite1h, '600.0000000');
  assert.equal(lite[1]!.flags.tiers, true);
  assert.ok(parseLiteLlm(LITELLM, new Set(['other-model'])).some((e) => e.modelKey === 'other-model'));
  assert.throws(() => parseLiteLlm([]), /format/);
  const omni = parseOmniRoute({ data: [{ id: 'x', owned_by: 'combo', pricing: { input: 1, output: 4 } }, { id: 'auto/y' }, { id: 'z' }] });
  assert.equal(omni[0]!.input, '100.0000000');
  assert.equal(omni[0]!.flags.combo, true);
  assert.equal(omni[1]!.flags.auto, true);
  assert.equal(omni[2]!.input, null);
});

const ev = (o: Partial<UsageEvent> = {}): UsageEvent => ({
  id: 'e', runId: 'r', agentId: 'a', provider: 'anthropic', biller: 'anthropic', billingType: 'subscription_included', costStatus: 'reported', model: 'claude-test-1',
  inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0, costCents: '0', occurredAt: '2026-03-10T00:00:00.000Z', idempotencyKey: 'heartbeat:r:final', hasReceipt: true,
  provenanceVersion: null, usageJson: {}, accounted: true, accountingPending: false, ...o,
});
const gw = (o: Partial<UsageEvent> = {}) => ev({ provider: 'openai', biller: 'unknown', billingType: 'metered_api', costStatus: 'unpriced', model: 'test-combo', ...o });
const snap = (source: 'litellm' | 'omniroute', entries: ReturnType<typeof parseLiteLlm>, at = '2026-03-01T00:00:00Z'): Snapshot => ({ id: `${source}-${at}`, source, fetchedAt: at, effectiveFrom: at, entries: new Map(entries.map((e) => [e.modelKey, e])) });
const omniEntries = parseOmniRoute({ data: [{ id: 'test-combo', owned_by: 'combo', pricing: { input: 1, output: 4, cached: 0.1 } }, { id: 'auto/x' }, { id: 'free', pricing: { input: 0, output: 0 } }, { id: 'nothing' }] });
const rule = (o: Partial<RouteRule> = {}): RouteRule => ({ provider: 'openai', biller: 'unknown', model: 'test-combo', treatment: 'billed', priceSource: 'omniroute', priceMode: 'catalog', priceKey: 'test-combo', confirmedFree: false, ...o });
const ctx = (rules: RouteRule[] = [], o: Partial<PricingContext> = {}): PricingContext => ({ rules: new Map(rules.map((r) => [routeKey(r), r])), overrides: [], snapshots: { litellm: [snap('litellm', parseLiteLlm(LITELLM))], omniroute: [snap('omniroute', omniEntries)] }, ...o });
const reason = (p: ReturnType<typeof price>) => (p.status === 'unpriced' ? p.reason : p.status);
const calc = (p: ReturnType<typeof price>) => { assert.equal(p.status, 'priced', JSON.stringify(p)); return (p as Extract<typeof p, { status: 'priced' }>).calc; };

test('price order: override, then Claude Code, then the list', () => {
  const event = ev({ usageJson: { costUsd: 0.5, cacheAdjustedCostUsd: 0.25 } });
  assert.equal(calc(price(event, ctx())).amountCents, '25.0000000');
  assert.equal(calc(price(event, ctx())).confidence, 'reported');
  const override = { id: 'o', provider: 'anthropic', biller: 'anthropic', model: 'claude-test-1', effectiveFrom: null, effectiveTo: null, input: '100', cacheRead: null, cacheWrite5m: null, cacheWrite1h: null, output: '100', blend: null, note: null, createdBy: 'u', createdAt: '2026-03-02T00:00:00Z' };
  assert.equal(calc(price(event, ctx([], { overrides: [override] }))).amountCents, '100.0000000');
  assert.equal(calc(price(event, ctx([], { overrides: [{ ...override, effectiveFrom: '2026-04-01T00:00:00Z' }] }))).confidence, 'reported');
  const listed = calc(price(ev(), ctx()));
  assert.equal(listed.amountCents, '600.0000000');
  assert.equal(listed.confidence, 'upper');
});

test('Claude Code cost is ignored when unusable', () => {
  assert.equal(reportedCents(ev({ usageJson: { costUsd: 0 } })), null);
  assert.equal(reportedCents(ev({ usageJson: { costUsd: 1, accountingCaptureFailed: true } })), null);
  const part = ev({ idempotencyKey: 'heartbeat:r:model:1', usageJson: { costUsd: 9, usageByModel: [{ model: 'x', costUsd: 1 }, { model: 'claude-test-1', costUsd: 2 }] } });
  assert.equal(reportedCents(part), '200.0000000');
  assert.equal(reportedCents({ ...part, model: 'different' }), null);
});

test('legacy OpenAI rows subtract cached input; dated ids match the undated entry', () => {
  const legacy = ev({ provider: 'openai', model: 'gpt-test-1', hasReceipt: false, inputTokens: 100, cachedInputTokens: 40 });
  assert.equal(tokensOf(legacy).input, 60);
  assert.equal(tokensOf({ ...legacy, hasReceipt: true }).input, 100);
  assert.equal(tokensOf({ ...legacy, model: 'openai/gpt-test-1' }).input, 100);
  assert.equal(calc(price(ev({ model: 'claude-test-1-20260101' }), ctx())).source, 'litellm');
  assert.equal(reason(price(ev({ model: 'claude-test-1-latest' }), ctx())), 'model_not_found');
});

test('every reason code', () => {
  assert.equal(reason(price(gw({ billingType: 'credits' }), ctx())), 'route_not_configured');
  assert.equal(reason(price(gw(), { ...ctx(), gatewayBilling: 'ignore' })), 'not_priced_by_choice');
  assert.equal(reason(price(gw({ model: 'nope' }), ctx([rule({ model: 'nope', priceKey: 'nope' })]))), 'model_not_found');
  assert.equal(reason(price(gw(), ctx([rule({ priceKey: 'nothing' })]))), 'no_price_in_catalog');
  assert.equal(reason(price(gw(), ctx([rule({ priceKey: 'auto/x' })]))), 'combo_auto');
  assert.equal(reason(price(gw(), ctx([rule({ priceKey: 'free' })]))), 'no_price_in_catalog');
  assert.equal(calc(price(gw(), ctx([rule({ priceKey: 'free', confirmedFree: true })]))).amountCents, '0.0000000');
  assert.equal(reason(price(ev({ model: 'claude-test-1', usageJson: { usageByModel: [{ model: 'a' }, { model: 'b' }] } }), ctx())), 'mixed_models');
  assert.equal(reason(price(gw({ usageJson: { sessionReused: true } }), ctx([rule()]))), 'cumulative_usage');
  assert.equal(reason(price(gw({ inputTokens: 1, usageJson: { cacheWriteTokens: 5 } }), ctx([rule()]))), 'invalid_tokens');
  assert.equal(price(gw(), ctx([rule({ treatment: 'ignore' })])).status, 'ignored');
});

test('combo estimate, route treatment and snapshot in force', () => {
  const c = calc(price(gw(), ctx([rule({ treatment: 'notional' })])));
  assert.deepEqual([c.kind, c.confidence, c.amountCents], ['notional', 'combo', '100.0000000']);
  const later = snap('omniroute', parseOmniRoute({ data: [{ id: 'test-combo', pricing: { input: 2, output: 4 } }] }), '2026-03-15T00:00:00Z');
  const two = ctx([rule()], { snapshots: { litellm: [], omniroute: [snap('omniroute', omniEntries), later] } });
  assert.equal(calc(price(gw(), two)).amountCents, '100.0000000');
  assert.equal(calc(price(gw({ occurredAt: '2026-03-16T00:00:00Z' }), two)).amountCents, '200.0000000');
  const early = calc(price(gw({ occurredAt: '2026-01-01T00:00:00Z' }), two));
  assert.match(early.notes.join(), /rates from 2026-03-01/);
});

test('classification never touches set prices; settling holds recording', () => {
  assert.equal(classify(ev({ costCents: '5' })).type, 'billed_elsewhere');
  assert.deepEqual(classify(ev({ costCents: '5', provenanceVersion: 'usage-pricing/1:billed:manual' })), { type: 'ours', kind: 'billed' });
  assert.equal(classify(ev({ billingType: 'subscription_overage' })).type, 'overage');
  assert.equal(classify(ev({ runId: null })).type, 'not_covered');
  assert.equal(classify(ev({ inputTokens: 0 })).type, 'not_covered');
  const now = Date.parse('2026-03-10T02:00:00Z');
  assert.equal(settleBlock(ev(), now, 60), null);
  assert.equal(settleBlock(ev(), now, 180), 'settling');
  assert.equal(settleBlock(ev({ accountingPending: true }), now, 0), 'settling');
  assert.equal(settleBlock(ev({ usageJson: { accountingLateReceiptPending: true } }), now, 0), 'settling');
});

test('billed or API-equivalent: rule, then the gateway answer, then a subscription prefix, then pay per token', () => {
  const of = (patch: Parameters<typeof gw>[0], r?: Parameters<typeof treatmentFor>[1], answer: Parameters<typeof treatmentFor>[2] = null) => treatmentFor(gw(patch), r, answer);
  assert.deepEqual(of({ model: 'cc/x' }, rule({ treatment: 'billed' }), 'notional'), { treatment: 'billed', basis: 'rule' });
  assert.deepEqual(of({ model: 'cc/x' }, undefined, 'billed'), { treatment: 'billed', basis: 'gateway' });
  for (const prefix of SUBSCRIPTION_PREFIXES) assert.deepEqual(of({ model: `${prefix}x` }), { treatment: 'notional', basis: 'prefix' });
  assert.deepEqual(of({ model: 'openrouter/cc/x' }), { treatment: 'billed', basis: 'default' });
  assert.deepEqual(of({ billingType: 'subscription_included' }), { treatment: 'notional', basis: 'subscription' });
});

test('plugin page links carry the company prefix', () => {
  assert.equal(pluginPagePath('ABC'), '/ABC/usage-pricing');
  assert.equal(pluginPagePath('ABC', '#unpriced'), '/ABC/usage-pricing#unpriced');
  assert.equal(pluginPagePath(null), '/usage-pricing');
  assert.equal(prefixFromPath('/ALR/dashboard'), 'ALR');
  assert.equal(prefixFromPath('/usage-pricing'), null);
  assert.equal(prefixFromPath('/'), null);
  assert.equal(prefixFromPath(null), null);
});
