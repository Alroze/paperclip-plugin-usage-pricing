import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { definePlugin, runWorker, type PluginContext } from '@paperclipai/plugin-sdk';
import { actions } from './actions.ts';
import { parseConfig } from './config.ts';
import type { Host } from './host.ts';
import { PluginError, errorCode } from './errors.ts';
import { comboView } from './combo/view.ts';
import { gatewayLimits } from './limits.ts';
import { listenersOf } from './net/self-address.ts';
import { collectCombosJob, priceUsageJob, reconcileCombosJob, syncPricesJob } from './jobs.ts';
import { inBackground, withScopeRetry } from './scope-retry.ts';
import { agentView, overview, runView, setupView } from './views.ts';
import { listBatches, setState } from './store/db.ts';

export function hostFor(raw: PluginContext): Host {
  const ctx = withScopeRetry(raw);
  // Created during setup, outside any invocation, so background work does not carry a finished request's scope.
  const outside = new AsyncResource('usage-pricing-background');
  const log: Host['log'] = { info: (m, meta) => raw.logger.info(m, meta), warn: (m, meta) => raw.logger.warn(m, meta) };
  return {
    db: { namespace: raw.db.namespace, query: (s, p) => ctx.db.query(s, p), execute: (s, p) => ctx.db.execute(s, p) },
    now: () => Date.now(),
    uuid: () => randomUUID(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
    config: async (company) => {
      // A company with no saved settings is refused by the host in background work; that means "not configured".
      try { return parseConfig(await ctx.config.get(company)); } catch { return parseConfig({}); }
    },
    resolveSecret: (company, ref, configPath) => ctx.secrets.resolve(ref, { companyId: company, configPath }),
    listeners: async () => listenersOf(process.ppid),
    httpFetch: (url, init) => ctx.http.fetch(url, init),
    members: (companyId) => ctx.access.members.list({ companyId }),
    activity: async (companyId, message, metadata) => {
      try { await ctx.activity.log({ companyId, message, metadata }); } catch { log.warn('activity log entry failed'); }
    },
    background: (fn) => outside.runInAsyncScope(() => {
      setImmediate(() => { inBackground(fn).catch((e) => log.warn('background work failed', { code: errorCode(e) })); });
    }),
  };
}

const companyOf = (params: Record<string, unknown>): string => {
  if (typeof params.companyId !== 'string' || !params.companyId) throw new PluginError('bad_input', 'companyId is required.');
  return params.companyId;
};
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

export function register(ctx: PluginContext, host: Host): void {
  ctx.jobs.register('sync-prices', () => inBackground(() => syncPricesJob(host)));
  ctx.jobs.register('price-usage', () => inBackground(() => priceUsageJob(host)));
  ctx.jobs.register('collect-combo-logs', () => inBackground(() => collectCombosJob(host)));
  ctx.jobs.register('reconcile-combos', () => inBackground(() => reconcileCombosJob(host)));
  ctx.data.register('combos', (p) => comboView(host, companyOf(p)));
  ctx.data.register('overview', (p) => overview(host, companyOf(p), { from: str(p.from), to: str(p.to) }));
  ctx.data.register('limits', (p) => gatewayLimits(host, companyOf(p)));
  ctx.data.register('setup', (p) => setupView(host, companyOf(p)));
  ctx.data.register('agent', (p) => agentView(host, companyOf(p), String(p.agentId)));
  ctx.data.register('batches', (p) => listBatches(host.db, companyOf(p), 5));
  ctx.data.register('run', (p) => runView(host, companyOf(p), String(p.runId)));
  for (const [key, handler] of Object.entries(actions(host))) {
    ctx.actions.register(key, (params, context) => handler(params, { type: context.actor.type, userId: context.actor.userId, companyId: context.companyId }));
  }
}

const plugin = definePlugin({
  async setup(ctx) {
    host = hostFor(ctx);
    register(ctx, host);
  },
  async onConfigChanged(_config, context) {
    const company = (context as { companyId?: string } | undefined)?.companyId;
    if (company && host) await setState(host.db, company, 'seen', { at: host.now() }, new Date().toISOString());
  },
});
let host: Host | null = null;

export default plugin;
runWorker(plugin, import.meta.url);
