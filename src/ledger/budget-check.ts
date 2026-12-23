// Anything that could stop work because of recorded cost: budget policies, monthly budgets and per-agent daily cost caps.
import type { Host } from '../host.ts';
import { trustedFetch } from '../net/trusted-fetch.ts';
import { companyBudgetCents, loadAgents } from '../store/db.ts';
import { errorCode, PluginError } from '../errors.ts';
import { paperclipAuth } from './client.ts';

export const CAP_KEYS = ['maxDailyCostCents', 'dailyCostCentsLimit', 'dailySpendCentsLimit', 'dailyBudgetCents'] as const;

export interface BudgetStatus {
  /** false when a check failed: recording must be held. */
  ok: boolean; errorCode: string | null;
  /** false when budget policies could not be read because no Paperclip key is set up. */
  policiesChecked: boolean;
  budgets: { scope: string; name: string; cents: number }[];
  caps: { agentId: string; name: string; cents: number }[];
  any: boolean; signature: string;
}

/** The first cap name that is set wins, as in Paperclip's timer policy. A cap of 0 also stops work. */
export function dailyCap(runtimeConfig: Record<string, any> | null): number | null {
  const hb = runtimeConfig?.heartbeat ?? {};
  for (const key of CAP_KEYS) {
    const v = hb[key];
    if (v === undefined || v === null || v === '') continue;
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

export async function checkBudgets(host: Host, company: string): Promise<BudgetStatus> {
  const budgets: BudgetStatus['budgets'] = [];
  const caps: BudgetStatus['caps'] = [];
  let policiesChecked = false, failed: string | null = null;
  try {
    const companyCents = await companyBudgetCents(host.db, company);
    if (companyCents > 0) budgets.push({ scope: 'company', name: 'Company monthly budget', cents: companyCents });
    for (const a of await loadAgents(host.db, company)) {
      if (a.budgetCents > 0) budgets.push({ scope: 'agent', name: `${a.name} monthly budget`, cents: a.budgetCents });
      const cap = dailyCap(a.runtimeConfig);
      if (cap !== null) caps.push({ agentId: a.id, name: a.name, cents: cap });
    }
    const auth = await paperclipAuth(host, company);
    if (auth) {
      const res = await trustedFetch('paperclip', auth.origin, 'GET', `/api/companies/${company}/budgets/overview`, auth.token);
      const policies = (res.json as { policies?: unknown } | null)?.policies;
      if (res.status !== 200 || !Array.isArray(policies)) throw new PluginError(res.status === 401 || res.status === 403 ? 'paperclip_key_rejected' : `http_${res.status}`, 'Could not read budgets.');
      for (const p of policies as Record<string, any>[]) {
        if (p.isActive && Number(p.amount) > 0) budgets.push({ scope: String(p.scopeType), name: `${p.scopeName ?? p.scopeType} budget policy`, cents: Number(p.amount) });
      }
      policiesChecked = true;
    }
  } catch (e) {
    failed = errorCode(e);
  }
  return {
    ok: failed === null, errorCode: failed, policiesChecked, budgets, caps, any: budgets.length + caps.length > 0,
    signature: JSON.stringify([...budgets.map((b) => [b.scope, b.name, b.cents]), ...caps.map((c) => [c.agentId, c.cents])].sort()),
  };
}
