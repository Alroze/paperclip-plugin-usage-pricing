import type { Host } from './host.ts';
import { errorCode } from './errors.ts';
import { autoRecord, drain, TICK_DEADLINE_MS, TICK_MAX } from './ledger/recorder.ts';
import { syncPrices } from './sync.ts';
import { knownCompanies } from './store/db.ts';

async function forEachCompany(host: Host, what: string, fn: (company: string) => Promise<void>): Promise<void> {
  for (const company of await knownCompanies(host.db)) {
    try { await fn(company); } catch (e) { host.log.warn(`${what} failed`, { code: errorCode(e) }); }
  }
}

export const syncPricesJob = (host: Host) => forEachCompany(host, 'price sync', async (c) => { await syncPrices(host, c); });

/** Resumes unfinished writes, then records new usage if automatic recording is on. Pricing itself is computed on read. */
export const priceUsageJob = (host: Host) => forEachCompany(host, 'price usage', async (c) => {
  await drain(host, c, { max: TICK_MAX, deadlineMs: TICK_DEADLINE_MS });
  await autoRecord(host, c);
  await drain(host, c, { max: TICK_MAX, deadlineMs: TICK_DEADLINE_MS });
});
