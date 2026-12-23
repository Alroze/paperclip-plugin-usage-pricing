/** Rates are cents per 1M tokens, as exact decimal strings. null means unknown, never zero. */
export interface Rates {
  input: string | null;
  cacheRead: string | null;
  cacheWrite5m: string | null;
  cacheWrite1h: string | null;
  output: string | null;
}
export interface PriceFlags { combo?: boolean; auto?: boolean; free?: boolean; tiers?: boolean }
export interface PriceEntry extends Rates { modelKey: string; flags: PriceFlags }
export type SourceId = 'omniroute' | 'litellm';
export interface Snapshot { id: string; source: SourceId; effectiveFrom: string; fetchedAt: string; entries: Map<string, PriceEntry> }

export interface Override extends Rates {
  id: string; provider: string; biller: string; model: string;
  effectiveFrom: string | null; effectiveTo: string | null;
  blend: BlendTarget[] | null; note: string | null; createdBy: string; createdAt: string;
}
export interface BlendTarget { model: string; weight: number; input: string; cacheRead: string | null; cacheWrite: string | null; output: string }

export type Treatment = 'billed' | 'notional' | 'ignore';
export interface RouteRule {
  provider: string; biller: string; model: string; treatment: Treatment;
  priceSource: SourceId; priceMode: 'catalog' | 'override'; priceKey: string; confirmedFree: boolean;
}

export type Kind = 'billed' | 'notional';
/** `prefix` and `default` are assumptions; automatic recording waits until a person has seen them. */
export type Basis = 'subscription' | 'rule' | 'gateway' | 'prefix' | 'default';
export const isAssumed = (basis: Basis | undefined) => basis === 'prefix' || basis === 'default';
export type Confidence = 'reported' | 'list' | 'combo' | 'manual' | 'upper';
export type ReasonCode = 'model_not_found' | 'no_price_in_catalog' | 'combo_auto' | 'mixed_models' | 'cumulative_usage' | 'invalid_tokens' | 'route_not_configured' | 'not_priced_by_choice';

/** One cost_events row joined with its run. */
export interface UsageEvent {
  id: string; runId: string | null; agentId: string | null;
  provider: string; biller: string; billingType: string; costStatus: string; model: string;
  inputTokens: number; cachedInputTokens: number; outputTokens: number;
  costCents: string; occurredAt: string; idempotencyKey: string | null; hasReceipt: boolean;
  provenanceVersion: string | null;
  usageJson: Record<string, unknown> | null;
  accounted: boolean; accountingPending: boolean;
}

export interface Calc {
  kind: Kind;
  amountCents: string;
  confidence: Confidence;
  source: 'claude-code' | 'litellm' | 'omniroute' | 'manual';
  sourceDate: string | null;
  snapshotId: string | null;
  rates: Rates | null;
  tokens: { input: number; cached: number; cacheWrite: number | null; output: number };
  notes: string[];
  /** How billed versus API-equivalent was decided. */
  basis?: Basis;
}
export type Priced =
  | { status: 'priced'; calc: Calc }
  | { status: 'unpriced'; kind: Kind | null; reason: ReasonCode }
  | { status: 'ignored' };
