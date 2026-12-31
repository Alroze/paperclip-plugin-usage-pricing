// Turns attributed OmniRoute shares and the token counts of Claude and Codex workers into priced hourly usage rows.
import { numeratorToUnits } from '../combo/calc.ts';
import { calculate, type CacheWriteFamily } from '../pricing/calculate.ts';
import { centsToUnits, unitsToCents } from '../pricing/money.ts';
import { lookupEntry, snapshotAt } from '../pricing/resolve.ts';
import type { PriceEntry, Snapshot, SourceId } from '../pricing/types.ts';
import type { Share } from './attribute.ts';

export interface UsageRow {
  workerId: string; hour: string; model: string; source: 'omniroute' | 'claude' | 'codex'; billing: 'billed' | 'notional';
  requests: number; input: number; cached: number; cacheWrite: number; output: number;
  costCents: string; estimated: boolean; unpriced: number;
}
/** As the Orca plugin reports it; `input` excludes cache writes and reads. */
export interface TranscriptUsage { workerId: string; hour: string; model: string; requests: number; input: number; cached: number; cacheWrite5m: number; cacheWrite1h: number; output: number }

/** `input` of a usage row includes cache writes and excludes cache reads, as Paperclip's cost events do. */
export const fromShare = (s: Share, billing: 'billed' | 'notional'): UsageRow => ({
  workerId: s.workerId, hour: s.hour, model: s.model, source: 'omniroute', billing, requests: s.requests, input: s.input, cached: s.cached, cacheWrite: s.cacheWrite, output: s.output,
  costCents: unitsToCents(numeratorToUnits(s.costNum)), estimated: s.estimated, unpriced: s.unpriced,
});

function entryFor(snapshots: Record<SourceId, Snapshot[]>, order: SourceId[], model: string, hour: string): PriceEntry | null {
  for (const source of order) {
    const found = snapshotAt(snapshots[source], `${hour}:00:00Z`);
    // a model first seen today may only be in a newer list
    const entry = (found && lookupEntry(found.snapshot, model)) || snapshots[source].map((s) => lookupEntry(s, model)).find(Boolean) || null;
    if (entry && entry.input !== null && entry.output !== null) return entry;
  }
  return null;
}

/** List price: Claude from the public list, Codex from the gateway's list first. */
export function priceTranscript(u: TranscriptUsage, source: 'claude' | 'codex', billing: 'billed' | 'notional', snapshots: Record<SourceId, Snapshot[]>): UsageRow {
  const writes = u.cacheWrite5m + u.cacheWrite1h;
  const row: UsageRow = { workerId: u.workerId, hour: u.hour, model: u.model, source, billing, requests: u.requests, input: u.input + writes, cached: u.cached, cacheWrite: writes, output: u.output, costCents: '0.0000000', estimated: false, unpriced: u.requests };
  const entry = entryFor(snapshots, source === 'claude' ? ['litellm', 'omniroute'] : ['omniroute', 'litellm'], u.model, u.hour);
  if (!entry) return row;
  const family: CacheWriteFamily = source === 'claude' ? 'anthropic' : 'openai';
  // The two cache-write durations have their own rates, so the 5-minute writes are priced on their own.
  const main = calculate({ input: u.input + u.cacheWrite1h, cached: u.cached, cacheWrite: u.cacheWrite1h, output: u.output }, entry, family);
  const short = calculate({ input: u.cacheWrite5m, cached: 0, cacheWrite: u.cacheWrite5m, output: 0 }, { ...entry, cacheWrite1h: entry.cacheWrite5m }, family);
  if (!main.ok || !short.ok) return row;
  return { ...row, costCents: unitsToCents(centsToUnits(main.amountCents) + centsToUnits(short.amountCents)), unpriced: 0 };
}
