// Which Orca worker made the logged requests of an orca-* combo. The log names the combo and the time, not the worker,
// so a request goes to the workers of that combo that were running then, split evenly when there are several.
import { distribute } from '../combo/calc.ts';

/** Only Orca workers use these combos. Other combos are shared with Paperclip runs and would count twice. */
export const ORCA_COMBO_PREFIX = 'orca-';
export const UNATTRIBUTED = '00000000-0000-0000-0000-000000000000';

export interface OrcaWorker {
  id: string; issueId: string; issueIdentifier: string; projectId: string | null; agentId: string;
  agentKind: string | null; model: string | null; combo: string | null;
  launchedAt: number; firedAt: number | null; closedAt: number | null;
}
export interface RequestGroup { at: number; combo: string; input: number; cached: number; cacheWrite: number; output: number; costNum: string; requests: number; unpriced: number }
export interface Share { workerId: string; hour: string; model: string; requests: number; input: number; cached: number; cacheWrite: number; output: number; costNum: bigint; estimated: boolean; unpriced: number }

/**
 * Running first: from launch until it was seen to finish (or closed, or now). A finished worker that still waits to be
 * closed only gets requests no running worker can have made.
 */
export function candidates(workers: OrcaWorker[], combo: string, at: number, now: number): OrcaWorker[] {
  const same = workers.filter((w) => w.combo === combo && w.launchedAt <= at);
  const running = same.filter((w) => at <= (w.firedAt !== null && w.firedAt >= w.launchedAt ? w.firedAt : w.closedAt ?? now));
  return running.length ? running : same.filter((w) => at <= (w.closedAt ?? now));
}

export function attribute(groups: RequestGroup[], workers: OrcaWorker[], now: number): Share[] {
  const out = new Map<string, Share>();
  const sorted = [...workers].sort((a, b) => a.id.localeCompare(b.id));
  for (const g of groups) {
    const found = candidates(sorted, g.combo, g.at, now).map((w) => w.id);
    const ids = found.length ? found : [UNATTRIBUTED];
    const even = ids.map(() => 1n);
    const split = (n: number | string) => distribute(BigInt(n), even);
    const parts = { requests: split(g.requests), input: split(g.input), cached: split(g.cached), cacheWrite: split(g.cacheWrite), output: split(g.output), costNum: split(g.costNum), unpriced: split(g.unpriced) };
    const hour = new Date(g.at).toISOString().slice(0, 13);
    ids.forEach((workerId, i) => {
      const key = `${workerId}|${hour}|${g.combo}`;
      let s = out.get(key);
      if (!s) out.set(key, (s = { workerId, hour, model: g.combo, requests: 0, input: 0, cached: 0, cacheWrite: 0, output: 0, costNum: 0n, estimated: false, unpriced: 0 }));
      for (const f of ['requests', 'input', 'cached', 'cacheWrite', 'output', 'unpriced'] as const) s[f] += Number(parts[f][i]);
      s.costNum += parts.costNum[i]!;
      if (ids.length > 1) s.estimated = true;
    });
  }
  return [...out.values()];
}
