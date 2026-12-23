// Live view of the ledger: every cost event, priced now, with what the plugin has already written about it.
import type { Host } from './host.ts';
import { classify, routeKey, settleBlock, type Classification } from './pricing/classify.ts';
import { price, type PricingContext } from './pricing/resolve.ts';
import type { Kind, Priced, UsageEvent } from './pricing/types.ts';
import { centsToUnits } from './pricing/money.ts';
import { loadSettings } from './settings.ts';
import { ledgerRows, loadEvents, loadOverrides, loadRules, loadSnapshots, type EventFilter, type LedgerRow } from './store/db.ts';

export type Status = 'recorded' | 'not_recorded' | 'writing' | 'uncertain' | 'reversing' | 'reversed' | 'superseded' | 'failed' | 'unpriced' | 'ignored' | 'external' | 'overage' | 'not_covered';
export interface Item {
  event: UsageEvent; cls: Classification['type']; priced: Priced | null; ledger: LedgerRow | null; settling: boolean;
  status: Status; kind: Kind | null; amountCents: string | null;
}

export async function pricingContext(host: Host, company: string, events: UsageEvent[]): Promise<PricingContext> {
  const [rules, overrides] = [await loadRules(host.db, company), await loadOverrides(host.db, company)];
  const keys = [...events.map((e) => e.model), ...rules.map((r) => r.priceKey)].filter(Boolean);
  return { rules: new Map(rules.map((r) => [routeKey(r), r])), overrides, snapshots: await loadSnapshots(host.db, company, keys), gatewayBilling: (await loadSettings(host, company)).gatewayBilling };
}

export function itemFor(event: UsageEvent, ctx: PricingContext, ledger: LedgerRow | null, now: number, settleMinutes: number): Item {
  const cls = classify(event);
  const base = { event, cls: cls.type, priced: null, ledger, settling: false, kind: null, amountCents: null };
  if (cls.type === 'ours') {
    const status: Status = ledger?.state === 'reversing' ? 'reversing' : 'recorded';
    return { ...base, status, kind: cls.kind, amountCents: event.costCents };
  }
  if (cls.type === 'billed_elsewhere') return { ...base, status: 'external', amountCents: event.costCents };
  if (cls.type === 'overage') return { ...base, status: 'overage', amountCents: event.costCents };
  if (cls.type === 'not_covered') return { ...base, status: 'not_covered' };
  const priced = price(event, ctx);
  const settling = settleBlock(event, now, settleMinutes) !== null;
  if (priced.status === 'ignored') return { ...base, priced, settling, status: 'ignored' };
  const kind = priced.status === 'priced' ? priced.calc.kind : priced.kind;
  const amountCents = priced.status === 'priced' ? priced.calc.amountCents : null;
  // The ledger says zero here, so a "recorded" row means somebody else changed it back.
  const state = ledger?.state;
  const status: Status = state === 'writing' || state === 'uncertain' || state === 'failed' || state === 'superseded' || state === 'reversing' || state === 'reversed' ? state
    : state === 'recorded' && centsToUnits(event.costCents) === 0n ? 'superseded'
    : priced.status === 'priced' ? 'not_recorded' : 'unpriced';
  return { ...base, priced, settling, status, kind, amountCents };
}

export async function evaluate(host: Host, company: string, filter: EventFilter = {}): Promise<Item[]> {
  const events = await loadEvents(host.db, company, filter);
  const ctx = await pricingContext(host, company, events);
  const rows = await ledgerRows(host.db, company);
  const settle = (await host.config(company)).settleMinutes;
  return events.map((e) => itemFor(e, ctx, rows.get(e.id) ?? null, host.now(), settle));
}
