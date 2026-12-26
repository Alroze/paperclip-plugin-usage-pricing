// Company settings: one screen, three cards and Advanced. Nothing is required.
import { useEffect, useRef, useState } from 'react';
import { usePluginAction, usePluginData, useHostNavigation, type PluginPageProps, type PluginSettingsPageProps } from '@paperclipai/plugin-sdk/ui';
import type { SetupView } from '../views.ts';
import { Advanced } from './Advanced.tsx';
import { count, day } from './format.ts';
import { GatewayCard, gatewayConfigured, gatewayVisible } from './Gateway.tsx';
import { useRights, type Rights } from './hooks.ts';
import { Banner, Btn, Card, ErrorBox, Money, Root, Skeleton, useRun, type Chip } from './kit.tsx';
import { keyState, RecordingCard } from './Recording.tsx';
import { usePageLink } from './links.ts';

export function rightsMessage(r: Rights): string | null {
  if (r.instanceAdmin && r.companyAdmin) return null;
  if (r.companyAdmin) return 'Paperclip lets only an instance admin save plugin keys. Ask an instance admin to open this page. You can still choose how usage is billed and switch automatic adding.';
  if (r.instanceAdmin) return 'You manage this Paperclip, but you are not an owner or admin of this company. The key would have no access. Ask an owner to add you.';
  return 'You can view this page. An owner or admin can change it.';
}

function SubscriptionCard({ data, loadingPrices, canRetry, primary, onRetry, busy }: { data: SetupView; loadingPrices: boolean; canRetry: boolean; primary: boolean; onRetry: () => void; busy: boolean }) {
  const pageLink = usePageLink();
  const s = data.subscription;
  const lite = data.status.sources.litellm;
  const off = !data.status.settings.litellmEnabled;
  const failed = !off && !!lite?.errorCode && !lite.lastSuccess;
  const chip: Chip = loadingPrices ? 'Loading' : failed ? 'Needs attention' : 'Working';
  const unpriced = <a {...pageLink('#unpriced')}>See which</a>;
  return (
    <Card id="subscription" title="Subscription usage" chip={chip} busy={loadingPrices}>
      {loadingPrices ? <p role="status">{s.runs ? `${count(s.runs, 'subscription run')} found. ` : ''}Getting public list prices…</p>
        : s.runs === 0 ? <p>No subscription runs yet. Amounts appear here after an agent on a subscription finishes a run. There is nothing to set up.</p>
        : s.unpricedRuns ? <p><strong><Money cents={s.notionalCents} /></strong> at API prices so far. {count(s.unpricedRuns, 'run')} {s.unpricedRuns === 1 ? 'has' : 'have'} no price yet. {unpriced}</p>
        : (
          <>
            <p><strong><Money cents={s.notionalCents} /></strong> at API prices, from {count(s.runs, 'run')}. You were not charged this.</p>
            <p className="hint">This is what your Claude and Codex subscription runs would have cost if you paid per token. There is nothing to set up.</p>
          </>
        )}
      {off && <p className="hint">The public price list is off (Advanced). Only costs that runs report themselves are priced.</p>}
      {!loadingPrices && !off && lite?.errorCode && (
        <Banner tone="warn">
          <span>{lite.lastSuccess ? `Using prices from ${day(lite.lastSuccess)}. The last update failed: ${lite.errorMessage}` : `Could not download the public price list: ${lite.errorMessage} Claude costs may still appear, because Claude Code reports its own. The plugin tries again every day.`}</span>
          {canRetry && <div className="actions"><Btn primary={primary} disabled={busy} onClick={onRetry}>{busy ? 'Downloading' : 'Try again'}</Btn></div>}
        </Banner>
      )}
    </Card>
  );
}

export function UsagePricingSettings({ context }: PluginPageProps) {
  const companyId = context.companyId;
  return companyId ? <SettingsBody key={companyId} companyId={companyId} /> : <Root label="Usage pricing settings"><p>Open this page inside a company.</p></Root>;
}

function SettingsBody({ companyId }: { companyId: string }) {
  const pageLink = usePageLink();
  const rights = useRights(companyId);
  const query = usePluginData<SetupView>('setup', { companyId });
  const [data, setData] = useState<SetupView | null>(null);
  useEffect(() => { if (query.data) setData(query.data); }, [query.data]);
  const refresh = () => query.refresh();
  const begin = usePluginAction('setup.begin');
  const download = usePluginAction('prices.download');
  const { busy, error, run } = useRun();
  const [beginning, setBeginning] = useState(true);
  const [advanced, setAdvanced] = useState(false);
  const scrolled = useRef(false);

  // The first visit fetches the price list, so subscription amounts appear without a click.
  useEffect(() => {
    if (rights.loading) return;
    if (!rights.companyAdmin) { setBeginning(false); return; }
    void begin({ companyId }).catch(() => {}).finally(() => { setBeginning(false); refresh(); });
  }, [rights.loading, rights.companyAdmin]);

  // Links from the other pages end in #gateway or #recording.
  useEffect(() => {
    if (!data || scrolled.current) return;
    scrolled.current = true;
    const id = window.location.hash.slice(1);
    const target = id ? document.getElementById(id) : null;
    target?.scrollIntoView({ block: 'start' });
    target?.focus({ preventScroll: true });
  }, [data]);

  const header = (
    <>
      <div className="row spread"><h2>Usage pricing</h2><a {...pageLink()}>Open usage pricing</a></div>
      <p className="muted">Paperclip shows $0 for subscription and gateway usage. This plugin works out what that usage is worth. Nothing in Paperclip changes until you approve a preview.</p>
    </>
  );
  if (query.error && !data) return <Root label="Usage pricing settings"><div className="setup">{header}<ErrorBox error={query.error} retry={refresh} /></div></Root>;
  if (!data || rights.loading) return <Root label="Usage pricing settings"><div className="setup">{header}<Card id="loading" title="Checking your usage" chip="Loading" busy><Skeleton rows={4} /></Card></div></Root>;

  const lite = data.status.sources.litellm;
  const loadingPrices = beginning && data.status.settings.litellmEnabled && !lite?.lastSuccess;
  const message = rights.error ? 'Could not check your rights. Reload the page.' : rightsMessage(rights);
  const state = keyState(data);
  const gatewayUnfinished = gatewayVisible(data.gateway) && (!gatewayConfigured(data.gateway) || !!data.status.sources.omniroute?.errorCode || !data.status.sources.omniroute?.lastSuccess || !!data.gateway.problem && data.gateway.problem !== 'not_configured');
  // One primary button on the page: the first unfinished card's.
  const primary = !loadingPrices && !!lite?.errorCode && !lite.lastSuccess && data.status.settings.litellmEnabled ? 'subscription'
    : gatewayUnfinished && rights.companyAdmin && rights.instanceAdmin ? 'gateway'
    : (!state.setUp && data.subscription.runs + data.gateway.runs > 0) || state.rejected || state.expiring || data.recording.pending > 0 ? 'recording' : null;

  return (
    <Root label="Usage pricing settings">
      <div className="setup">
        {header}
        {message && <Banner tone="info">{message}</Banner>}
        {error ? <ErrorBox error={error} /> : null}
        <SubscriptionCard data={data} loadingPrices={loadingPrices} canRetry={rights.companyAdmin} primary={primary === 'subscription'} busy={busy}
          onRetry={() => void run(async () => { await download({ companyId }); refresh(); })} />
        {gatewayVisible(data.gateway) && (
          <GatewayCard companyId={companyId} data={data} canConnect={rights.companyAdmin && rights.instanceAdmin} canChoose={rights.companyAdmin} primary={primary === 'gateway'} onChanged={refresh}
            onPerModel={() => { setAdvanced(true); setTimeout(() => document.getElementById('advanced')?.scrollIntoView({ block: 'start' }), 50); }} />
        )}
        <RecordingCard companyId={companyId} data={data} rights={rights} primary={primary === 'recording'} onChanged={refresh} />
        <Advanced companyId={companyId} data={data} rights={rights} open={advanced} onToggle={setAdvanced} onChanged={refresh} />
        <p className="sr" role="status">{query.loading ? 'Updating' : ''}</p>
      </div>
    </Root>
  );
}

/** The instance page for this plugin. Without it Paperclip shows the raw configuration fields, which nobody should fill in by hand. */
export function UsagePricingInstanceSettings({ context }: PluginSettingsPageProps) {
  const nav = useHostNavigation();
  return (
    <Root label="Usage pricing">
      <div className="setup">
        <p>There is nothing to fill in here. Usage pricing is set up separately in each company, on that company's settings page.</p>
        <p>Addresses are found automatically, and the keys are created or reused from that page.</p>
        {context.companyId
          ? <div className="actions"><a className="btn primary" style={{ textDecoration: 'none' }} {...nav.linkProps('/company/settings/usage-pricing')}>Open setup for this company</a></div>
          : <p>Open a company, then Settings, Usage pricing.</p>}
        <p className="hint">Saving keys needs an instance admin who is also an owner or admin of the company.</p>
      </div>
    </Root>
  );
}
