// Every mutating action: the acting user must be an active owner or admin of the company from host context.
import type { Host } from './host.ts';
import { PluginError, errorCode } from './errors.ts';
import { forgetAddress, paperclipAddress, paperclipProblem, paperclipToken, probeHealth, type Address } from './ledger/client.ts';
import { isLoopbackUrl } from './net/address.ts';
import { parseOrigin, trustedFetch } from './net/trusted-fetch.ts';
import { drain, planRecord, planReverse, startBatch, stopBatch, TICK_DEADLINE_MS, type Filters, type Plan, type Preview } from './ledger/recorder.ts';
import { blendRates } from './pricing/calculate.ts';
import { routeKey } from './pricing/classify.ts';
import { centsToUnits, shiftToCents } from './pricing/money.ts';
import type { BlendTarget, Kind, Override, Rates, RouteRule } from './pricing/types.ts';
import { loadSettings, patchSettings, type Settings } from './settings.ts';
import { omnirouteKey, saveSnapshot, syncPrices, syncStatus } from './sync.ts';
import { pollCallLogs } from './combo/collect.ts';
import { reconcileCombos } from './combo/reconcile.ts';
import { fetchOmniRoute } from './sources/omniroute.ts';
import { clearState, deleteOverrides, deleteRule, insertOverride, listBatches, loadFees, saveFee, saveRule, setState } from './store/db.ts';

export interface Actor { type: string; userId: string | null; companyId: string | null }

export async function isAdmin(host: Host, actor: Actor): Promise<boolean> {
  if (actor.type !== 'user' || !actor.userId || !actor.companyId) return false;
  try {
    const members = await host.members(actor.companyId);
    return members.some((m) => m.principalType === 'user' && m.principalId === actor.userId && m.status === 'active' && (m.membershipRole === 'owner' || m.membershipRole === 'admin'));
  } catch {
    return false;
  }
}

type P = Record<string, unknown>;
const bad = (message: string) => new PluginError('bad_input', message);
const text = (p: P, k: string, max = 300): string => { const v = p[k]; if (typeof v !== 'string' || !v.trim() || v.length > max) throw bad(`${k} is required.`); return v.trim(); };
const optional = (p: P, k: string, max = 300): string | undefined => (p[k] === undefined || p[k] === null || p[k] === '' ? undefined : text(p, k, max));
const date = (p: P, k: string): string | undefined => { const v = optional(p, k, 40); if (v === undefined) return undefined; if (Number.isNaN(Date.parse(v))) throw bad(`${k} is not a date.`); return new Date(v).toISOString(); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (p: P, k: string): string | undefined => { const v = optional(p, k, 36); if (v !== undefined && !UUID.test(v)) throw bad(`${k} is not an id.`); return v; };
const route = (p: P) => ({ provider: text(p, 'provider', 100), biller: text(p, 'biller', 100), model: text(p, 'model') });

/** A price typed as USD per 1M tokens, stored as cents per 1M tokens. */
function usdRate(value: unknown, label: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  const cents = shiftToCents(value, 2);
  if (cents === null || centsToUnits(cents) > 10n ** 16n) throw bad(`${label} is not a valid price.`);
  return cents;
}

export interface KeyInfo { keyId: string; name: string; expiresAt: string | null; createdBy: string; createdByName: string | null }
export interface ConnectResult { status: 'ok' | 'no_address' | 'rejected' | 'not_configured' | 'error'; address: string | null; code?: string }

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length < 300) : []);

async function connectPaperclip(host: Host, company: string, p: P): Promise<ConnectResult> {
  const config = await host.config(company);
  if (!config.paperclipKey) return { status: 'not_configured', address: null };
  forgetAddress(host);
  let address: Address | null;
  const typed = optional(p, 'url');
  if (typed) {
    // An address a person typed is checked without the token first.
    const origin = parseOrigin(typed, { target: 'paperclip' });
    address = await probeHealth(origin) ? { origin, own: false, how: 'override' } : null;
  } else {
    if (paperclipProblem(config)) return { status: 'error', address: null, code: paperclipProblem(config)! };
    // The page offers only this machine's ports and its own https origin.
    const candidates = strings(p.candidates).flatMap((c) => { try { return c.startsWith('https:') || isLoopbackUrl(c) ? [parseOrigin(c)] : []; } catch { return []; } });
    address = await paperclipAddress(host, company, config, { candidates, bootId: optional(p, 'bootId') ?? null, commit: optional(p, 'commit') ?? null });
  }
  if (!address) return { status: 'no_address', address: null };
  try {
    const res = await trustedFetch('paperclip', address.origin, 'GET', `/api/companies/${company}/budgets/overview`, await paperclipToken(host, company, config), undefined, { own: address.own });
    if (res.status === 401 || res.status === 403) return { status: 'rejected', address: address.origin };
    if (res.status !== 200) return { status: 'error', address: address.origin, code: `http_${res.status}` };
  } catch (e) {
    return { status: 'error', address: address.origin, code: errorCode(e) };
  }
  await clearState(host.db, company, 'paperclipRejected');
  return { status: 'ok', address: address.origin };
}

export function filtersFrom(p: P): Filters {
  const kinds = Array.isArray(p.kinds) ? p.kinds.filter((k): k is Kind => k === 'billed' || k === 'notional') : undefined;
  return { from: date(p, 'from'), to: date(p, 'to'), agentId: uuid(p, 'agentId'), batchId: uuid(p, 'batchId'), ...(kinds ? { kinds } : {}) };
}

const publicPreview = ({ claims: _claims, ...preview }: Plan): Preview => preview;

function parseOverride(host: Host, p: P, user: string): Override {
  const r = route(p);
  const note = optional(p, 'note', 500) ?? null;
  let rates: Rates, blend: BlendTarget[] | null = null;
  if (Array.isArray(p.blend) && p.blend.length) {
    if (p.blend.length > 20) throw bad('Too many blend targets.');
    blend = (p.blend as P[]).map((t) => {
      const input = usdRate(t.input, 'Input price'), output = usdRate(t.output, 'Output price');
      if (input === null || output === null) throw bad('Every blend target needs an input and output price.');
      return { model: text(t, 'model'), weight: Number(t.weight), input, output, cacheRead: usdRate(t.cacheRead, 'Cached price'), cacheWrite: usdRate(t.cacheWrite, 'Cache-write price') };
    });
    try { rates = blendRates(blend); } catch (e) { throw bad((e as Error).message); }
  } else {
    const cacheWrite = usdRate(p.cacheWrite, 'Cache-write price');
    rates = { input: usdRate(p.input, 'Input price'), output: usdRate(p.output, 'Output price'), cacheRead: usdRate(p.cacheRead, 'Cached price'), cacheWrite5m: cacheWrite, cacheWrite1h: cacheWrite };
  }
  if (rates.input === null || rates.output === null) throw bad('Input and output prices are required.');
  if (centsToUnits(rates.input) === 0n && centsToUnits(rates.output) === 0n && p.confirmedFree !== true) throw bad('A price of 0 needs "This model is free".');
  return { ...rates, ...r, id: host.uuid(), effectiveFrom: date(p, 'effectiveFrom') ?? null, effectiveTo: date(p, 'effectiveTo') ?? null, blend, note, createdBy: user, createdAt: new Date(host.now()).toISOString() };
}

export function actions(host: Host): Record<string, (params: P, actor: Actor) => Promise<unknown>> {
  const admin = (fn: (company: string, p: P, user: string) => Promise<unknown>) => async (p: P, actor: Actor) => {
    if (!await isAdmin(host, actor)) throw new PluginError('forbidden', 'Only a company owner or admin can do this.');
    const company = actor.companyId!;
    // remembers the company so scheduled jobs visit it
    await setState(host.db, company, 'seen', { at: host.now() }, new Date(host.now()).toISOString());
    return fn(company, p, actor.userId!);
  };
  const resume = (company: string) => host.background(async () => { await drain(host, company, { deadlineMs: TICK_DEADLINE_MS * 15 }); });

  return {
    whoami: async (_p, actor) => ({ canManage: await isAdmin(host, actor) }),

    'settings.update': admin(async (company, p) => {
      const patch: Partial<Settings> = {};
      for (const key of ['litellmEnabled', 'autoRecord', 'notionalPaused', 'pauseOnBudget'] as const) if (typeof p[key] === 'boolean') patch[key] = p[key] as boolean;
      if (typeof p.budgetAck === 'string') patch.budgetAck = p.budgetAck.slice(0, 20_000);
      if (patch.autoRecord && !(await listBatches(host.db, company, 200)).some((b) => b.kind === 'record' && b.trigger === 'manual' && b.done > 0)) {
        throw new PluginError('record_first', 'Record once by hand before turning on automatic recording.');
      }
      return patchSettings(host, company, patch);
    }),

    'prices.download': admin(async (company) => {
      return syncPrices(host, company);
    }),

    'omniroute.test': admin(async (company) => {
      const auth = await omnirouteKey(host, company);
      if (!auth) throw new PluginError('omniroute_not_configured', 'Enter the address and choose a key first.');
      const entries = await fetchOmniRoute(auth.origin, auth.key);
      await saveSnapshot(host, company, 'omniroute', entries);
      const at = new Date(host.now()).toISOString();
      const priced = entries.filter((e) => e.input !== null && e.output !== null).length;
      await setState(host.db, company, 'sync:omniroute', { lastAttempt: at, lastSuccess: at, errorCode: null, errorMessage: null, models: entries.length, priced }, at);
      return { models: entries.length, priced };
    }),

    // Reads the request log now and reconciles every closed hour that is complete. Runs in the background.
    'combo.reconcile': admin(async (company) => {
      host.background(async () => { await pollCallLogs(host, company); await reconcileCombos(host, company); });
      return { started: true };
    }),
    // Forgets the last reading of the request log and the reconciliation record. Adjustments already made stay in Paperclip.
    'combo.disconnect': admin(async (company) => { for (const key of ['combo:collector', 'combo:recon', 'combo:rates']) await clearState(host.db, company, key); return {}; }),

    'rule.save': admin(async (company, p, user) => {
      const rule: RouteRule = {
        ...route(p),
        treatment: p.treatment === 'billed' || p.treatment === 'notional' || p.treatment === 'ignore' ? p.treatment : (() => { throw bad('Choose how this route is billed.'); })(),
        priceSource: p.priceSource === 'litellm' ? 'litellm' : 'omniroute',
        priceMode: p.priceMode === 'override' ? 'override' : 'catalog',
        priceKey: optional(p, 'priceKey') ?? text(p, 'model'),
        confirmedFree: p.confirmedFree === true,
      };
      await saveRule(host.db, company, rule, user, new Date(host.now()).toISOString());
      return rule;
    }),
    'rule.delete': admin(async (company, p) => { await deleteRule(host.db, company, route(p)); return {}; }),

    'price.save': admin(async (company, p, user) => {
      if (p.clear === true) { await deleteOverrides(host.db, company, route(p)); return {}; }
      const override = parseOverride(host, p, user);
      await insertOverride(host.db, company, override);
      return { key: routeKey(override) };
    }),

    'fee.save': admin(async (company, p) => {
      await saveFee(host.db, company, text(p, 'provider', 100), usdRate(p.monthlyUsd, 'Monthly fee'));
      return loadFees(host.db, company);
    }),

    'record.preview': admin(async (company, p) => publicPreview(await planRecord(host, company, filtersFrom(p)))),
    'record.start': admin(async (company, p, user) => {
      const batchId = await startBatch(host, company, 'record', filtersFrom(p), text(p, 'previewHash', 64), user);
      resume(company);
      return { batchId };
    }),
    'reverse.preview': admin(async (company, p) => publicPreview(await planReverse(host, company, filtersFrom(p)))),
    'reverse.start': admin(async (company, p, user) => {
      const batchId = await startBatch(host, company, 'reverse', filtersFrom(p), text(p, 'previewHash', 64), user);
      resume(company);
      return { batchId };
    }),
    'batch.stop': admin(async (company, p) => { await stopBatch(host, company, uuid(p, 'batchId') ?? (() => { throw bad('batchId is required.'); })()); resume(company); return {}; }),
    'batch.resume': admin(async (company) => { resume(company); return {}; }),
    'settings.get': admin(async (company) => loadSettings(host, company)),

    // Run when an owner or admin opens a page: the first price list arrives without a click.
    'setup.begin': admin(async (company) => {
      const last = await syncStatus(host, company, 'litellm');
      const due = !last || (!last.lastSuccess && host.now() - Date.parse(last.lastAttempt) > 60_000);
      if (due && (await loadSettings(host, company)).litellmEnabled) return { prices: await syncPrices(host, company) };
      return { prices: null };
    }),

    // Finds the server, tests the saved key against it and remembers the non-secret facts about the key.
    'paperclip.connect': admin(async (company, p, user) => {
      const keyId = uuid(p, 'keyId');
      if (keyId) {
        const info: KeyInfo = { keyId, name: optional(p, 'keyName') ?? 'Usage Pricing plugin', expiresAt: date(p, 'expiresAt') ?? null, createdBy: user, createdByName: optional(p, 'createdByName') ?? null };
        await setState(host.db, company, 'paperclipKey', info, new Date(host.now()).toISOString());
      }
      return connectPaperclip(host, company, p);
    }),
    'paperclip.disconnect': admin(async (company) => {
      await patchSettings(host, company, { autoRecord: false });
      for (const key of ['paperclipKey', 'paperclipRejected', 'paperclipAddress']) await clearState(host.db, company, key);
      return {};
    }),

    'gateway.billing': admin(async (company, p) => {
      if (p.billing !== 'billed' && p.billing !== 'notional' && p.billing !== 'ignore') throw bad('Choose how the gateway is billed.');
      return patchSettings(host, company, { gatewayBilling: p.billing, gatewayBillingConfirmed: true });
    }),
    // Forgets the last connection result. The page removes the address and key from the plugin settings.
    'gateway.disconnect': admin(async (company) => { await clearState(host.db, company, 'sync:omniroute'); return {}; }),
  };
}
