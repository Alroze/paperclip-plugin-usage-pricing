import type { Basis, Kind, RouteRule, UsageEvent } from './types.ts';
import { compareCents } from './money.ts';

export const PROVENANCE_PREFIX = 'usage-pricing/1:';

export const routeKey = (r: { provider: string; biller: string; model: string }) => JSON.stringify([r.provider, r.biller, r.model]);

export type Classification =
  | { type: 'ours'; kind: Kind }            // recorded by this plugin, cost > 0
  | { type: 'billed_elsewhere' }            // Paperclip or a provider set a price: never touched
  | { type: 'overage' }                     // real money, never adjusted
  | { type: 'not_covered' }                 // zero cost but no run (or no tokens)
  | { type: 'usage' };                      // zero cost, ours to price

export function classify(e: UsageEvent): Classification {
  const hasCost = compareCents(e.costCents, '0') !== 0;
  // Orca worker events are written by this plugin with their cost, which is zero for a free model.
  if (!hasCost && e.provenanceVersion?.startsWith(PROVENANCE_PREFIX) && e.provenanceVersion.includes(':orca:')) return { type: 'ours', kind: e.provenanceVersion.startsWith(`${PROVENANCE_PREFIX}billed`) ? 'billed' : 'notional' };
  if (hasCost && e.provenanceVersion?.startsWith(PROVENANCE_PREFIX)) return { type: 'ours', kind: e.provenanceVersion.startsWith(`${PROVENANCE_PREFIX}billed`) ? 'billed' : 'notional' };
  if (e.billingType === 'subscription_overage') return { type: 'overage' };
  if (hasCost) return { type: 'billed_elsewhere' };
  if (e.inputTokens + e.cachedInputTokens + e.outputTokens <= 0 || !e.runId) return { type: 'not_covered' };
  // A reversed gateway event cannot return to `unpriced`; our own mark keeps it covered.
  if (e.costStatus !== 'unpriced' && e.billingType !== 'subscription_included' && !e.provenanceVersion?.startsWith(PROVENANCE_PREFIX)) return { type: 'not_covered' };
  return { type: 'usage' };
}

/** Why a usage event cannot be recorded yet, or null when it can. */
export function settleBlock(e: UsageEvent, now: number, settleMinutes: number): 'settling' | null {
  if (!e.accounted || e.accountingPending || e.usageJson?.accountingLateReceiptPending === true) return 'settling';
  return Date.parse(e.occurredAt) <= now - settleMinutes * 60_000 ? null : 'settling';
}

/** Gateway usage is metered usage through a biller Paperclip does not know. It needs the operator's route rule. */
export const isGatewayRoute = (e: { billingType: string; biller: string }) => e.billingType === 'metered_api' && e.biller === 'unknown';

/** Model id prefixes of OmniRoute's subscription (OAuth) providers. Nothing is guessed for other prefixes. */
export const SUBSCRIPTION_PREFIXES = ['cc/', 'claude/', 'cx/', 'codex/', 'gh/', 'github/', 'cu/', 'cursor/'] as const;

export interface Treatmented { treatment: Kind | 'ignore' | 'unpriced_by_choice' | null; basis: Basis }
/** First match wins: a rule for the model, the answer for the gateway, a subscription prefix, then what Paperclip stored. */
export function treatmentFor(e: UsageEvent, rule: RouteRule | undefined, gateway: Kind | 'ignore' | null = null): Treatmented {
  if (rule?.treatment === 'ignore') return { treatment: 'ignore', basis: 'rule' };
  if (e.billingType === 'subscription_included') return { treatment: 'notional', basis: 'subscription' };
  if (rule) return { treatment: rule.treatment, basis: 'rule' };
  if (e.billingType !== 'metered_api') return { treatment: null, basis: 'default' };
  if (isGatewayRoute(e)) {
    if (gateway) return { treatment: gateway === 'ignore' ? 'unpriced_by_choice' : gateway, basis: 'gateway' };
    if (SUBSCRIPTION_PREFIXES.some((p) => e.model.startsWith(p))) return { treatment: 'notional', basis: 'prefix' };
  }
  return { treatment: 'billed', basis: 'default' };
}
