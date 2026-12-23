// Read models for the UI. Billed and API-equivalent amounts are always kept apart. Money is a cents string.
import type { Host } from './host.ts';
import { evaluate, pricingContext, type Item, type Status } from './evaluate.ts';
import { checkBudgets, dailyCap, type BudgetStatus } from './ledger/budget-check.ts';
import type { KeyInfo } from './actions.ts';
import { credentialProblem, paperclipAddress, paperclipProblem } from './ledger/client.ts';
import { isGatewayRoute, routeKey, treatmentFor } from './pricing/classify.ts';
import { sumCents } from './pricing/money.ts';
import { catalogFor, price, tokensOf } from './pricing/resolve.ts';
import { isAssumed, type Basis, type Calc, type Confidence, type Kind, type Override, type Rates, type ReasonCode, type RouteRule, type SourceId, type UsageEvent } from './pricing/types.ts';
import { loadSettings, type Settings } from './settings.ts';
import { gatewayConnectionIds, getState, listBatches, loadAgents, loadFees, loadOverrides, loadRules, runStatus, snapshotHeaders, type Batch, type Fee } from './store/db.ts';
import { syncStatus, type SyncStatus } from './sync.ts';

export const STALE_MS = 7 * 86_400_000;

export type LedgerLabel = 'recorded' | 'not_recorded' | 'partly' | 'attention';
export interface RunRef { runId: string; agentId: string | null; occurredAt: string; amountCents: string; status: Status }
export interface ModelRow {
  key: string; provider: string; biller: string; model: string; kind: Kind; confidence: Confidence; source: Calc['source']; sourceDate: string | null;
  events: number; inputTokens: number; cachedTokens: number; outputTokens: number; amountCents: string; recordedCents: string; ledger: LedgerLabel;
  example: { rates: Rates | null; tokens: Calc['tokens']; amountCents: string; notes: string[] }; runs: RunRef[];
}
export interface UnpricedRow { key: string; provider: string; biller: string; model: string; reason: ReasonCode; events: number; tokens: number; gateway: boolean; kind: Kind | null }
export interface AgentRow { agentId: string; name: string; notionalCents: string; billedCents: string; events: number; unpriced: number; capCents: number | null }
export interface Totals {
  notionalCents: string; billedCents: string; recordedNotionalCents: string; recordedBilledCents: string;
  /** Cost Paperclip or a provider set. The plugin never changes it. */
  externalCents: string; overageCents: string;
  unpricedEvents: number; unpricedTokens: number; unrecorded: number; settling: number; notCovered: number; subscriptionRuns: number; events: number;
}
export interface Summary {
  totals: Totals;
  daily: { day: string; notionalCents: string; billedCents: string }[];
  byModel: ModelRow[]; byAgent: AgentRow[]; unpriced: UnpricedRow[];
}

export function summarize(items: Item[], agents: { id: string; name: string; runtimeConfig: Record<string, any> | null }[] = []): Summary {
  const names = new Map(agents.map((a) => [a.id, a]));
  const lists = { notional: [] as string[], billed: [] as string[], recNotional: [] as string[], recBilled: [] as string[], external: [] as string[], overage: [] as string[] };
  const days = new Map<string, { notional: string[]; billed: string[] }>();
  const models = new Map<string, ModelRow & { amounts: string[]; recorded: string[]; states: Set<Status> }>();
  const byAgent = new Map<string, AgentRow & { n: string[]; b: string[] }>();
  const unpriced = new Map<string, UnpricedRow>();
  const subscriptionRuns = new Set<string>();
  let unpricedEvents = 0, unpricedTokens = 0, unrecorded = 0, settling = 0, notCovered = 0;

  for (const item of items) {
    const e = item.event;
    if (e.billingType === 'subscription_included' && e.runId) subscriptionRuns.add(e.runId);
    if (item.status === 'external') { lists.external.push(item.amountCents!); continue; }
    if (item.status === 'overage') { lists.overage.push(item.amountCents!); continue; }
    if (item.status === 'not_covered') { notCovered++; continue; }
    if (item.status === 'ignored') continue;
    const agent = e.agentId ? byAgent.get(e.agentId) ?? byAgent.set(e.agentId, { agentId: e.agentId, name: names.get(e.agentId)?.name ?? 'Removed agent', notionalCents: '0', billedCents: '0', events: 0, unpriced: 0, capCents: dailyCap(names.get(e.agentId)?.runtimeConfig ?? null), n: [], b: [] }).get(e.agentId)! : null;
    if (agent) agent.events++;
    const tokens = e.inputTokens + e.cachedInputTokens + e.outputTokens;
    if (item.priced?.status === 'unpriced' && item.cls === 'usage') {
      unpricedEvents++; unpricedTokens += tokens; if (agent) agent.unpriced++;
      const reason = item.priced.reason;
      const key = JSON.stringify([e.provider, e.biller, e.model, reason]);
      const row = unpriced.get(key) ?? unpriced.set(key, { key, provider: e.provider, biller: e.biller, model: e.model, reason, events: 0, tokens: 0, gateway: isGatewayRoute(e), kind: item.priced.kind }).get(key)!;
      row.events++; row.tokens += tokens;
      continue;
    }
    // Recorded rows come from the ledger; their details come from the saved state, not from a fresh price.
    const calc = item.priced?.status === 'priced' ? item.priced.calc : item.ledger?.calc ?? null;
    const saved = item.ledger?.requestBody?.pricing?.version as string | undefined;
    const version = (e.provenanceVersion ?? saved ?? '').split(':');
    const kind = item.kind;
    const amount = item.amountCents;
    if (!kind || amount === null) continue;
    const source = (calc?.source ?? version[2] ?? 'litellm') as Calc['source'];
    const confidence: Confidence = calc?.confidence ?? (source === 'claude-code' ? 'reported' : source === 'manual' ? 'manual' : 'list');
    const written = item.status === 'recorded' || item.status === 'reversing';
    (kind === 'notional' ? lists.notional : lists.billed).push(amount);
    if (written) (kind === 'notional' ? lists.recNotional : lists.recBilled).push(amount);
    else { unrecorded++; if (item.settling) settling++; }
    if (agent) (kind === 'notional' ? agent.n : agent.b).push(amount);
    const day = e.occurredAt.slice(0, 10);
    const d = days.get(day) ?? days.set(day, { notional: [], billed: [] }).get(day)!;
    (kind === 'notional' ? d.notional : d.billed).push(amount);

    const key = JSON.stringify([e.provider, e.biller, e.model, kind, source, confidence]);
    const t = tokensOf(e);
    const row = models.get(key) ?? models.set(key, {
      key, provider: e.provider, biller: e.biller, model: e.model, kind, confidence, source, sourceDate: calc?.sourceDate ?? null,
      events: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, amountCents: '0', recordedCents: '0', ledger: 'not_recorded',
      example: { rates: calc?.rates ?? null, tokens: calc?.tokens ?? t, amountCents: amount, notes: calc?.notes ?? [] }, runs: [], amounts: [], recorded: [], states: new Set(),
    }).get(key)!;
    row.events++; row.inputTokens += t.input; row.cachedTokens += t.cached; row.outputTokens += t.output;
    row.amounts.push(amount); if (written) row.recorded.push(amount);
    row.states.add(item.status);
    if (e.runId) row.runs.push({ runId: e.runId, agentId: e.agentId, occurredAt: e.occurredAt, amountCents: amount, status: item.status });
  }

  return {
    totals: {
      notionalCents: sumCents(lists.notional), billedCents: sumCents(lists.billed), recordedNotionalCents: sumCents(lists.recNotional), recordedBilledCents: sumCents(lists.recBilled),
      externalCents: sumCents(lists.external), overageCents: sumCents(lists.overage), unpricedEvents, unpricedTokens, unrecorded, settling, notCovered, subscriptionRuns: subscriptionRuns.size, events: items.length,
    },
    daily: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, d]) => ({ day, notionalCents: sumCents(d.notional), billedCents: sumCents(d.billed) })),
    byModel: [...models.values()].map(({ amounts, recorded, states, ...row }) => ({
      ...row,
      amountCents: sumCents(amounts), recordedCents: sumCents(recorded),
      ledger: (states.has('failed') || states.has('uncertain') || states.has('superseded') ? 'attention' : recorded.length === 0 ? 'not_recorded' : recorded.length === amounts.length ? 'recorded' : 'partly') as LedgerLabel,
      runs: row.runs.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, 10),
    })).sort((a, b) => Number(b.amountCents) - Number(a.amountCents)),
    byAgent: [...byAgent.values()].map(({ n, b, ...row }) => ({ ...row, notionalCents: sumCents(n), billedCents: sumCents(b) })).sort((a, b) => Number(b.notionalCents) + Number(b.billedCents) - Number(a.notionalCents) - Number(a.billedCents)),
    unpriced: [...unpriced.values()].sort((a, b) => b.tokens - a.tokens),
  };
}

export interface StatusView {
  settings: Settings;
  sources: Partial<Record<SourceId, SyncStatus & { stale: boolean }>>;
  hasPrices: boolean;
  omniroute: { url: string | null; problem: string | null };
  paperclip: { url: string | null; problem: string | null; rejected: boolean };
  budgets: BudgetStatus; budgetAcknowledged: boolean; recordedThisMonthNotionalCents: string;
}

export async function status(host: Host, company: string): Promise<StatusView> {
  const settings = await loadSettings(host, company);
  const config = await host.config(company);
  const sources: StatusView['sources'] = {};
  for (const source of ['litellm', 'omniroute'] as const) {
    const s = await syncStatus(host, company, source);
    if (s) sources[source] = { ...s, stale: !s.lastSuccess || s.errorCode !== null || host.now() - Date.parse(s.lastSuccess) > STALE_MS };
  }
  const budgets = await checkBudgets(host, company);
  const d = new Date(host.now());
  const monthStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  const month = budgets.any ? summarize(await evaluate(host, company, { from: monthStart })).totals.recordedNotionalCents : '0.0000000';
  return {
    settings, sources,
    hasPrices: (await snapshotHeaders(host.db, company)).length > 0,
    omniroute: { url: config.omnirouteUrl, problem: credentialProblem(config.omnirouteUrl, config.omnirouteKey, config.omnirouteKeyOrigin) },
    paperclip: { url: config.paperclipUrl, problem: paperclipProblem(config), rejected: !!await getState(host.db, company, 'paperclipRejected') },
    budgets, budgetAcknowledged: settings.budgetAck === budgets.signature, recordedThisMonthNotionalCents: month,
  };
}

export interface PriceRow {
  provider: string; biller: string; model: string; source: 'litellm' | 'omniroute' | 'manual' | 'claude-code' | 'none';
  rates: Rates | null; asOf: string | null; history: Override[]; rule: RouteRule | null;
}

export interface Overview extends Summary { status: StatusView; batches: Batch[]; fees: Fee[]; prices: PriceRow[] }

export async function overview(host: Host, company: string, period: { from?: string; to?: string }): Promise<Overview> {
  const items = await evaluate(host, company, period);
  const agents = await loadAgents(host.db, company);
  const summary = summarize(items, agents);
  const rules = await loadRules(host.db, company), overrides = await loadOverrides(host.db, company);
  const ruleMap = new Map(rules.map((r) => [routeKey(r), r]));
  const routes = new Map<string, { provider: string; biller: string; model: string; reported: boolean; event: UsageEvent }>();
  for (const i of items) if (i.cls === 'usage' || i.cls === 'ours') {
    const key = routeKey(i.event);
    const r = routes.get(key) ?? routes.set(key, { provider: i.event.provider, biller: i.event.biller, model: i.event.model, reported: false, event: i.event }).get(key)!;
    if (i.priced?.status === 'priced' && i.priced.calc.source === 'claude-code') r.reported = true;
  }
  const ctx = await pricingContext(host, company, items.map((i) => i.event));
  const prices: PriceRow[] = [...routes.values()].map((r) => {
    const rule = ruleMap.get(routeKey(r)) ?? null;
    const history = overrides.filter((o) => routeKey(o) === routeKey(r)).reverse();
    const hit = catalogFor({ ...r.event, occurredAt: new Date(host.now()).toISOString() }, ctx, rule ?? undefined);
    const base = { provider: r.provider, biller: r.biller, model: r.model, history, rule };
    if (history[0]) return { ...base, source: 'manual' as const, rates: history[0], asOf: history[0].createdAt };
    if (r.reported) return { ...base, source: 'claude-code' as const, rates: hit?.entry ?? null, asOf: hit?.snapshot.fetchedAt ?? null };
    return hit?.entry.input != null ? { ...base, source: hit.source, rates: hit.entry, asOf: hit.snapshot.fetchedAt } : { ...base, source: 'none' as const, rates: null, asOf: null };
  });
  return { ...summary, status: await status(host, company), batches: await listBatches(host.db, company), fees: await loadFees(host.db, company), prices };
}

export interface RunView { running: boolean; lines: { model: string; tokens: Calc['tokens']; status: Status; kind: Kind | null; amountCents: string | null; reason: ReasonCode | null; calc: Calc | null; recordedCents: string | null }[] }

export async function runView(host: Host, company: string, runId: string): Promise<RunView> {
  const state = await runStatus(host.db, company, runId);
  const items = await evaluate(host, company, { runId });
  return {
    running: state === 'queued' || state === 'running' || state === 'scheduled_retry',
    lines: items.map((i) => ({
      model: i.event.model, tokens: tokensOf(i.event), status: i.status, kind: i.kind, amountCents: i.amountCents,
      reason: i.priced?.status === 'unpriced' ? i.priced.reason : null, calc: i.priced?.status === 'priced' ? i.priced.calc : i.cls === 'ours' ? i.ledger?.calc ?? null : null,
      recordedCents: i.cls === 'ours' ? i.event.costCents : null,
    })),
  };
}

export interface GatewayModel {
  provider: string; biller: string; model: string; events: number;
  /** null when this model is deliberately not priced. */
  kind: Kind | null; basis: Basis; priced: boolean; reason: ReasonCode | null; source: Calc['source'] | null; rates: Rates | null;
  rule: RouteRule | null; override: Override | null; combo: boolean; auto: boolean; free: boolean;
}
export interface SetupView {
  status: StatusView;
  subscription: { runs: number; notionalCents: string; unpricedRuns: number };
  gateway: {
    runs: number; models: GatewayModel[]; connectionIds: string[];
    url: string | null; keyId: string | null; problem: string | null;
    billing: Settings['gatewayBilling']; confirmed: boolean;
  };
  recording: {
    keyId: string | null; key: KeyInfo | null; rejected: boolean; problem: string | null;
    /** Where the worker reaches Paperclip; null when no address answered. */
    address: string | null;
    added: { count: number; cents: string; lastAt: string | null };
    /** Priced costs not yet in Paperclip, and how many of those wait for someone to see how they are counted. */
    pending: number; held: number; manualRecorded: boolean;
  };
  fees: Fee[];
  config: { paperclipUrl: string | null; settleMinutes: number };
}

export async function setupView(host: Host, company: string): Promise<SetupView> {
  const items = await evaluate(host, company);
  const config = await host.config(company);
  const settings = await loadSettings(host, company);
  const ctx = await pricingContext(host, company, items.map((i) => i.event));
  const now = new Date(host.now()).toISOString();

  const latest = new Map<string, { event: UsageEvent; events: number }>();
  const gatewayRuns = new Set<string>(), subscriptionRuns = new Set<string>(), unpricedRuns = new Set<string>();
  for (const i of items) {
    const e = i.event;
    if (i.cls !== 'usage' && i.cls !== 'ours') continue;
    if (e.billingType === 'subscription_included' && e.runId) {
      subscriptionRuns.add(e.runId);
      if (i.status === 'unpriced') unpricedRuns.add(e.runId);
    }
    if (!isGatewayRoute(e)) continue;
    if (e.runId) gatewayRuns.add(e.runId);
    const key = routeKey(e);
    const seen = latest.get(key);
    latest.set(key, { event: e, events: (seen?.events ?? 0) + 1 });
  }
  const models: GatewayModel[] = [...latest.values()].map(({ event, events }) => {
    const rule = ctx.rules.get(routeKey(event));
    const e = { ...event, occurredAt: now };
    const treated = treatmentFor(e, rule, settings.gatewayBilling);
    const p = price(e, ctx);
    const hit = catalogFor(e, ctx, rule);
    const kind = treated.treatment === 'billed' || treated.treatment === 'notional' ? treated.treatment : null;
    return {
      provider: event.provider, biller: event.biller, model: event.model, events, kind, basis: treated.basis,
      priced: p.status === 'priced', reason: p.status === 'unpriced' ? p.reason : null,
      source: p.status === 'priced' ? p.calc.source : null, rates: p.status === 'priced' ? p.calc.rates : hit?.entry ?? null,
      rule: rule ?? null, override: ctx.overrides.filter((o) => routeKey(o) === routeKey(event)).at(-1) ?? null,
      combo: !!hit?.entry.flags.combo, auto: event.model.startsWith('auto/') || !!hit?.entry.flags.auto,
      free: hit?.entry.input != null && Number(hit.entry.input) === 0 && Number(hit.entry.output) === 0,
    };
  }).sort((a, b) => b.events - a.events || a.model.localeCompare(b.model));

  const s = summarize(items);
  const subscription = summarize(items.filter((i) => i.event.billingType === 'subscription_included'));
  const added = items.filter((i) => i.cls === 'ours');
  const open = items.filter((i) => i.status === 'not_recorded' && !i.settling && i.priced?.status === 'priced' && Number(i.amountCents) > 0);
  const batches = await listBatches(host.db, company, 200);
  const manual = batches.filter((b) => b.kind === 'record' && b.done > 0);
  return {
    status: await status(host, company),
    subscription: { runs: subscriptionRuns.size, notionalCents: subscription.totals.notionalCents, unpricedRuns: unpricedRuns.size },
    gateway: {
      runs: gatewayRuns.size, models, connectionIds: await gatewayConnectionIds(host.db, company),
      url: config.omnirouteUrl, keyId: config.omnirouteKey?.secretId ?? null,
      problem: config.omnirouteUrl || config.omnirouteKey ? credentialProblem(config.omnirouteUrl, config.omnirouteKey, config.omnirouteKeyOrigin) : 'not_configured',
      billing: settings.gatewayBilling, confirmed: settings.gatewayBillingConfirmed,
    },
    recording: {
      keyId: config.paperclipKey?.secretId ?? null,
      key: await getState<KeyInfo>(host.db, company, 'paperclipKey'),
      rejected: !!await getState(host.db, company, 'paperclipRejected'),
      problem: paperclipProblem(config),
      address: config.paperclipKey && !paperclipProblem(config) ? (await paperclipAddress(host, company, config))?.origin ?? null : null,
      added: { count: added.length, cents: sumCents([s.totals.recordedNotionalCents, s.totals.recordedBilledCents]), lastAt: manual[0]?.createdAt ?? null },
      pending: open.length,
      held: settings.gatewayBillingConfirmed ? 0 : open.filter((i) => i.priced!.status === 'priced' && isAssumed((i.priced as { calc: Calc }).calc.basis)).length,
      manualRecorded: batches.some((b) => b.kind === 'record' && b.trigger === 'manual' && b.done > 0),
    },
    fees: await loadFees(host.db, company),
    config: { paperclipUrl: config.paperclipUrl, settleMinutes: config.settleMinutes },
  };
}

export interface AgentView { totals: Totals; byModel: ModelRow[]; unpriced: UnpricedRow[]; capCents: number | null }
/** One agent, this UTC month. */
export async function agentView(host: Host, company: string, agentId: string): Promise<AgentView> {
  const d = new Date(host.now());
  const items = await evaluate(host, company, { agentId, from: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString() });
  const agents = await loadAgents(host.db, company);
  const s = summarize(items, agents);
  return { totals: s.totals, byModel: s.byModel, unpriced: s.unpriced, capCents: dailyCap(agents.find((a) => a.id === agentId)?.runtimeConfig ?? null) };
}
