import { createHash } from 'node:crypto';
import type { Host } from '../src/host.ts';
import type { PriceEntry } from '../src/pricing/types.ts';
import { saveSnapshot } from '../src/sync.ts';
import { COMPANY } from './fakes.ts';

/** An OmniRoute price list snapshot with the given entries, as the daily price sync would store it. */
export async function insertSnapshotFor(host: Host, entries: PriceEntry[]): Promise<void> {
  void createHash;
  await saveSnapshot(host, COMPANY, 'omniroute', entries);
}
