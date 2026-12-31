import type { Host } from './host.ts';
import { errorCode } from './errors.ts';
import { autoRecord, drain, TICK_DEADLINE_MS, TICK_MAX } from './ledger/recorder.ts';
import { pollCallLogs } from './combo/collect.ts';
import { reconcileCombos } from './combo/reconcile.ts';
import { orcaSync } from './orca/sync.ts';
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
  await orcaSync(host, c);
});

/** Every 2 minutes: read OmniRoute's request log into hourly totals. Does nothing without a management key. */
export const collectCombosJob = (host: Host) => forEachCompany(host, 'combo log poll', async (c) => { await pollCallLogs(host, c); });
/** Hourly: correct combo events of closed hours to what OmniRoute charged. */
export const reconcileCombosJob = (host: Host) => forEachCompany(host, 'combo reconcile', async (c) => { await pollCallLogs(host, c); await reconcileCombos(host, c); });
