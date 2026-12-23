// Fetches price lists into immutable snapshots. A failed fetch keeps the last good one and remembers why.
import { createHash } from 'node:crypto';
import type { Host } from './host.ts';
import { PluginError, errorCode } from './errors.ts';
import { credentialProblem } from './ledger/client.ts';
import { parseOrigin } from './net/trusted-fetch.ts';
import type { PriceEntry, SourceId } from './pricing/types.ts';
import { loadSettings } from './settings.ts';
import { fetchLiteLlm } from './sources/litellm.ts';
import { fetchOmniRoute } from './sources/omniroute.ts';
import { getState, insertSnapshot, loadRules, setState, snapshotHeaders, usageModels } from './store/db.ts';

export interface SyncStatus { lastAttempt: string; lastSuccess: string | null; /** When the current run of failures began. */ failingSince?: string | null; errorCode: string | null; errorMessage: string | null; models: number; priced: number }
export const syncStatus = (host: Host, company: string, source: SourceId) => getState<SyncStatus>(host.db, company, `sync:${source}`);

export async function saveSnapshot(host: Host, company: string, source: SourceId, entries: PriceEntry[]): Promise<boolean> {
  const sorted = [...entries].sort((a, b) => a.modelKey.localeCompare(b.modelKey));
  const hash = createHash('sha256').update(JSON.stringify(sorted.map((e) => [e.modelKey, e.input, e.cacheRead, e.cacheWrite5m, e.cacheWrite1h, e.output, e.flags]))).digest('hex');
  const latest = (await snapshotHeaders(host.db, company)).filter((s) => s.source === source).at(-1);
  if (latest?.contentHash === hash) return false;
  const at = new Date(host.now()).toISOString();
  await insertSnapshot(host.db, company, { id: host.uuid(), source, contentHash: hash, fetchedAt: at, effectiveFrom: at, modelCount: sorted.length }, sorted);
  return true;
}

export async function omnirouteKey(host: Host, company: string): Promise<{ origin: string; key: string } | null> {
  const c = await host.config(company);
  const problem = credentialProblem(c.omnirouteUrl, c.omnirouteKey, c.omnirouteKeyOrigin);
  if (problem === 'not_configured') return null;
  if (problem) throw new PluginError(problem, problem === 'address_changed' ? 'The OmniRoute address changed. Choose the key again.' : 'The OmniRoute address is not valid.');
  let key: string;
  try { key = await host.resolveSecret(company, c.omnirouteKey!, 'omnirouteKey'); } catch { throw new PluginError('secret_unavailable', 'The OmniRoute key could not be read.'); }
  return { origin: parseOrigin(c.omnirouteUrl, { target: 'omniroute' }), key };
}

async function syncSource(host: Host, company: string, source: SourceId, fetchEntries: () => Promise<PriceEntry[]>): Promise<SyncStatus> {
  const at = new Date(host.now()).toISOString();
  const previous = await syncStatus(host, company, source);
  let status: SyncStatus;
  try {
    const entries = await fetchEntries();
    await saveSnapshot(host, company, source, entries);
    status = { lastAttempt: at, lastSuccess: at, errorCode: null, errorMessage: null, models: entries.length, priced: entries.filter((e) => e.input !== null && e.output !== null).length };
  } catch (e) {
    const message = e instanceof PluginError ? e.message.replace(/^\[[^\]]+\] /, '') : 'The update failed.';
    // The LiteLLM URL is public, so its failure reason is safe to log. Other sources log the code only.
    host.log.warn('price sync failed', { source, code: errorCode(e), ...(source === 'litellm' && e instanceof Error && e.cause instanceof Error ? { reason: e.cause.message.slice(0, 200) } : {}) });
    status = { lastAttempt: at, lastSuccess: previous?.lastSuccess ?? null, failingSince: previous?.errorCode ? previous.failingSince ?? previous.lastAttempt : at, errorCode: errorCode(e), errorMessage: message, models: previous?.models ?? 0, priced: previous?.priced ?? 0 };
  }
  await setState(host.db, company, `sync:${source}`, status, at);
  return status;
}

export async function syncPrices(host: Host, company: string): Promise<Partial<Record<SourceId, SyncStatus>>> {
  const out: Partial<Record<SourceId, SyncStatus>> = {};
  if ((await loadSettings(host, company)).litellmEnabled) {
    const wanted = new Set([...await usageModels(host.db, company), ...(await loadRules(host.db, company)).map((r) => r.priceKey)]);
    out.litellm = await syncSource(host, company, 'litellm', () => fetchLiteLlm(host.httpFetch, wanted));
  }
  const c = await host.config(company);
  if (c.omnirouteUrl && c.omnirouteKey) {
    out.omniroute = await syncSource(host, company, 'omniroute', async () => {
      const auth = (await omnirouteKey(host, company))!;
      return fetchOmniRoute(auth.origin, auth.key);
    });
  }
  return out;
}
