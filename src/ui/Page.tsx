import { LimitsPanel } from './Limits.tsx';
import { ComboPanel } from './Combos.tsx';
import { useEffect, useState } from 'react';
import { usePluginAction, usePluginData, useHostNavigation, type PluginPageProps } from '@paperclipai/plugin-sdk/ui';
import type { ModelRow, Overview, PriceRow, UnpricedRow } from '../views.ts';
import { DailyChart } from './Chart.tsx';
import { useFees } from './hooks.ts';
import { CONFIDENCE, KIND, PERIODS, REASON, SOURCE, STATUS, addMoney, count, dateTime, day, int, isZero, money, periodRange, rate, type PeriodId } from './format.ts';
import { PreviewDialog, Progress, type PreviewRequest } from './Preview.tsx';
import { PriceEditor } from './PriceEditor.tsx';
import { ApiEquivalent, Banner, Btn, ErrorBox, Modal, Money, Root, Skeleton, Tabs, useCanManage, useRun } from './kit.tsx';

type TabId = 'models' | 'agents' | 'unpriced' | 'activity' | 'prices';
type ViewId = 'costs' | 'limits' | 'combos';
const routeOf = (r: { provider: string; biller: string; model: string }) => `${r.model} (${r.provider}${r.biller === r.provider ? '' : `, ${r.biller === 'unknown' ? 'gateway' : r.biller}`})`;

function RunLink({ agentId, runId }: { agentId: string | null; runId: string }) {
  const nav = useHostNavigation();
  return agentId ? <a {...nav.linkProps(`/agents/${agentId}/runs/${runId}`)}>Run {runId.slice(0, 8)}</a> : <span>Run {runId.slice(0, 8)}</span>;
}

/** Rates, source, date, assumptions, the formula with its numbers, and the runs behind a row. */
function ModelDetail({ row, onClose }: { row: ModelRow; onClose: () => void }) {
  const { rates, tokens, amountCents, notes } = row.example;
  const write = rates?.cacheWrite5m ? tokens.cacheWrite ?? tokens.input : 0;
  return (
    <Modal title={routeOf(row)} onClose={onClose}>
      <p><span className={`chip ${row.kind}`}>{KIND[row.kind]}</span> <span className="chip">{CONFIDENCE[row.confidence]}</span></p>
      <p>Source: {SOURCE[row.source]}{row.sourceDate ? `, rates from ${row.sourceDate}` : ''}.</p>
      {notes.length > 0 && <ul style={{ margin: 0, paddingLeft: 18 }}>{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      {rates ? (
        <>
          <div className="scroll" tabIndex={0}><table>
            <caption className="hint" style={{ textAlign: 'left' }}>One event of this group</caption>
            <thead><tr><th scope="col">Tokens</th><th scope="col" className="num">Count</th><th scope="col" className="num">USD per 1M</th></tr></thead>
            <tbody>
              <tr><th scope="row">Input (not cache writes)</th><td className="num">{int(tokens.input - write)}</td><td className="num">{rate(rates.input)}</td></tr>
              <tr><th scope="row">Cached input</th><td className="num">{int(tokens.cached)}</td><td className="num">{rate(rates.cacheRead)}</td></tr>
              <tr><th scope="row">Cache write</th><td className="num">{int(write)}</td><td className="num">{rates.cacheWrite5m ? rate(rates.cacheWrite5m) : 'not used'}</td></tr>
              <tr><th scope="row">Output</th><td className="num">{int(tokens.output)}</td><td className="num">{rate(rates.output)}</td></tr>
            </tbody>
          </table></div>
          <p className="mono">{`${int(tokens.input - write)} x ${rate(rates.input)} + ${int(tokens.cached)} x ${rate(rates.cacheRead)}${write ? ` + ${int(write)} x ${rate(rates.cacheWrite5m)}` : ''} + ${int(tokens.output)} x ${rate(rates.output)}, each per 1M = `}<Money cents={amountCents} /></p>
        </>
      ) : <p>No rate card is applied to these events. One event: <Money cents={amountCents} />.</p>}
      <h3>Latest runs</h3>
      <ul style={{ margin: 0, paddingLeft: 18 }}>
        {row.runs.map((r, i) => <li key={`${r.runId}-${i}`}><RunLink agentId={r.agentId} runId={r.runId} />, {dateTime(r.occurredAt)}: <Money cents={r.amountCents} />, {STATUS[r.status]}</li>)}
      </ul>
    </Modal>
  );
}

function PriceModal({ companyId, route, rates, onClose, onSaved }: { companyId: string; route: { provider: string; biller: string; model: string }; rates: PriceRow['rates']; onClose: () => void; onSaved: () => void }) {
  const [mode, setMode] = useState<'manual' | 'blend'>('manual');
  return (
    <Modal title={`Set price for ${route.model}`} onClose={onClose}>
      <div className="row" role="radiogroup" aria-label="Price type">
        <label className="opt"><input type="radio" checked={mode === 'manual'} onChange={() => setMode('manual')} />One rate</label>
        <label className="opt"><input type="radio" checked={mode === 'blend'} onChange={() => setMode('blend')} />Blend of models</label>
      </div>
      <PriceEditor companyId={companyId} route={route} rates={rates} mode={mode} onSaved={onSaved} />
    </Modal>
  );
}

export function UsagePricingPage({ context }: PluginPageProps) {
  const companyId = context.companyId;
  return companyId ? <PageBody companyId={companyId} /> : <Root><p>Open this page inside a company.</p></Root>;
}

function PageBody({ companyId }: { companyId: string }) {
  const nav = useHostNavigation();
  const canManage = useCanManage(companyId);
  const [period, setPeriod] = useState<PeriodId>('month');
  const [custom, setCustom] = useState({ from: '', to: '' });
  const range = periodRange(period, custom);
  const query = usePluginData<Overview>('overview', { companyId, ...range });
  const [data, setData] = useState<Overview | null>(null);
  // Old data stays visible while a new period or a refresh loads.
  useEffect(() => { if (query.data) setData(query.data); }, [query.data]);
  const [tab, setTabState] = useState<TabId>(() => (window.location.hash === '#unpriced' ? 'unpriced' : 'models'));
  const [view, setView] = useState<ViewId>(() => (window.location.hash === '#limits' ? 'limits' : window.location.hash === '#combos' ? 'combos' : 'costs'));
  const setTab = (t: TabId) => { setTabState(t); setView('costs'); };
  const { fees: feeLines } = useFees(companyId, data?.fees);
  const begin = usePluginAction('setup.begin');
  useEffect(() => { if (canManage) void begin({ companyId }).then((r) => { if ((r as { prices?: unknown }).prices) query.refresh(); }).catch(() => {}); }, [canManage, companyId]);
  const [detail, setDetail] = useState<ModelRow | null>(null);
  const [pricing, setPricing] = useState<{ provider: string; biller: string; model: string; rates: PriceRow['rates'] } | null>(null);
  const [preview, setPreview] = useState<PreviewRequest | null>(null);
  const update = usePluginAction('settings.update');
  const download = usePluginAction('prices.download');
  const resume = usePluginAction('batch.resume');
  const clear = usePluginAction('price.save');
  const { busy, error, run } = useRun();
  const refresh = () => query.refresh();
  const act = (fn: () => Promise<unknown>) => void run(async () => { await fn(); refresh(); });
  const settings = (card: 'gateway' | 'recording') => nav.linkProps(`/company/settings/usage-pricing#${card}`);

  const t = data?.totals;
  const s = data?.status;
  const running = data?.batches.find((b) => b.status === 'running' || b.status === 'stopping');
  const nothing = data && t!.events === 0;
  const fees = data ? addMoney(...feeLines.map((f) => f.monthlyCents)) : '0';
  const stale = s ? Object.entries(s.sources).filter(([, v]) => v.stale) : [];
  const month = periodRange('month', custom);

  return (
    <Root>
      <div className="row spread">
        <h2>Usage pricing</h2>
        <div className="row">
          <label className="row">Period <select value={period} onChange={(e) => setPeriod(e.target.value as PeriodId)} title="Periods are in UTC, like Paperclip budgets.">{PERIODS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
          {period === 'custom' && <>
            <label className="row">From <input type="date" value={custom.from} onChange={(e) => setCustom({ ...custom, from: e.target.value })} /></label>
            <label className="row">To <input type="date" value={custom.to} onChange={(e) => setCustom({ ...custom, to: e.target.value })} /></label>
          </>}
          <Btn onClick={refresh} disabled={query.loading}>{query.loading ? 'Loading' : 'Refresh'}</Btn>
          {canManage && data && data.totals.unrecorded > 0 && <Btn primary onClick={() => setPreview({ mode: 'record' })}>Preview costs to add</Btn>}
        </div>
      </div>
      <p className="hint">Periods are UTC. <ApiEquivalent /> is what subscription usage would have cost at API prices; you were not charged this.</p>

      {query.error ? <ErrorBox error={query.error} retry={refresh} /> : null}
      {error ? <ErrorBox error={error} /> : null}
      {!data && !query.error && <Skeleton rows={6} />}

      {s && data && (
        <>
          {running && <div className="card"><Progress companyId={companyId} batchId={running.id} canStop={canManage} onDone={refresh} />
            {canManage && <div><Btn onClick={() => act(() => resume({ companyId }))}>Resume if it looks stuck</Btn></div>}</div>}
          {s.paperclip.rejected && <Banner tone="error">Automatic adding is off because Paperclip did not accept the key.{canManage && <div><a {...settings('recording')}>Replace key</a></div>}</Banner>}
          {s.paperclip.problem === 'address_changed' && <Banner tone="warn">The Paperclip address changed, so its saved key is not used. {canManage && <a {...settings('recording')}>Fix it in setup</a>}</Banner>}
          {s.omniroute.problem === 'address_changed' && <Banner tone="warn">The gateway address changed, so its saved key is not used. {canManage && <a {...settings('gateway')}>Connect again</a>}</Banner>}
          {!s.budgets.ok && <Banner tone="error">Could not check budgets ({s.budgets.errorCode}). Adding costs is on hold until the check works.<div className="row"><Btn onClick={refresh}>Try again</Btn>{canManage && <a {...settings('recording')}>Check the setup</a>}</div></Banner>}
          {s.budgets.any && !s.budgetAcknowledged && (
            <Banner tone="warn">
              {s.budgets.budgets.length > 0 && <><strong>A budget is set, and it counts API-equivalent costs.</strong><span>{isZero(s.recordedThisMonthNotionalCents) ? 'API-equivalent costs you add are not charged, but Paperclip counts them toward this budget. They can pause agents.' : <><Money cents={s.recordedThisMonthNotionalCents} /> added this month was not charged, but Paperclip counts it toward this budget. It can pause agents.</>}</span></>}
              {s.budgets.caps.map((c) => <span key={c.agentId}><strong>{c.name} has a daily cost cap.</strong> API-equivalent costs count toward it and can stop its scheduled runs.</span>)}
              {canManage && <div className="row">
                {!s.settings.notionalPaused && <Btn onClick={() => act(() => update({ companyId, notionalPaused: true }))}>Stop adding API-equivalent costs</Btn>}
                {!isZero(s.recordedThisMonthNotionalCents) && <Btn onClick={() => setPreview({ mode: 'reverse', from: month.from, to: month.to, kinds: ['notional'] })}>Reverse this month's</Btn>}
                <Btn onClick={() => act(() => update({ companyId, budgetAck: s.budgets.signature }))}>Keep adding</Btn>
              </div>}
            </Banner>
          )}
          {s.settings.notionalPaused && <Banner tone="info">API-equivalent costs are not being added.{canManage && <div><Btn onClick={() => act(() => update({ companyId, notionalPaused: false }))}>Add them again</Btn></div>}</Banner>}
          {!s.hasPrices && <Banner tone="info">No list prices yet. Only costs reported by Claude Code and manual rates are priced.{canManage && <div><Btn primary disabled={busy} onClick={() => act(() => download({ companyId }))}>{busy ? 'Downloading' : 'Download prices'}</Btn></div>}</Banner>}
          {stale.map(([source, v]) => (
            <Banner key={source} tone="warn">
              {source === 'omniroute' && v.errorCode === 'omniroute_key_rejected' ? <span>OmniRoute did not accept the key.{canManage && <> <a {...settings('gateway')}>Replace key</a></>}</span>
                : source === 'omniroute' && (v.errorCode === 'unreachable' || v.errorCode === 'timeout') ? <span>Could not reach OmniRoute at {s.omniroute.url}. {canManage && <a {...settings('gateway')}>Check the gateway</a>}{' '} {v.lastSuccess ? `Using prices from ${day(v.lastSuccess)}.` : 'No prices have been fetched yet.'}</span>
                : <span>{v.lastSuccess ? `${SOURCE[source]} prices are from ${day(v.lastSuccess)}.` : `No ${SOURCE[source]} prices yet.`}{v.errorMessage ? ` The last update failed: ${v.errorMessage}` : ''}</span>}
              {canManage && <div><Btn disabled={busy} onClick={() => act(() => download({ companyId }))}>Try again</Btn></div>}
            </Banner>
          ))}
          {!canManage && <p className="hint">Read only. An owner or admin of this company can add, reverse and change settings.</p>}
          {s.omniroute.url && !s.omniroute.problem && <Tabs<ViewId> idBase="up-view" value={view} onChange={setView} tabs={[['costs', 'Costs'], ['limits', 'Subscription limits'], ['combos', 'Combos']]} />}
          {view === 'limits' && s.omniroute.url && !s.omniroute.problem && <div role="tabpanel" id="up-view-panel" aria-labelledby="up-view-tab-limits"><LimitsPanel companyId={companyId} /></div>}
          {view === 'combos' && s.omniroute.url && !s.omniroute.problem && <div role="tabpanel" id="up-view-panel" aria-labelledby="up-view-tab-combos"><ComboPanel companyId={companyId} /></div>}
          {(view === 'costs' || !s.omniroute.url || !!s.omniroute.problem) && <>

          {nothing ? <div className="card"><p>No agent usage in this period.</p><div><Btn onClick={() => setPeriod(period === 'month' ? 'last-month' : 'month')}>Change period</Btn></div></div> : (
            <>
              <div className="tiles">
                <div className="tile notional"><span><ApiEquivalent /></span><span className="big"><Money cents={t!.notionalCents} /></span><span className="hint">not charged; <Money cents={t!.recordedNotionalCents} /> added</span></div>
                <div className="tile billed"><span>Billed estimate</span><span className="big"><Money cents={t!.billedCents} /></span><span className="hint">gateway usage; <Money cents={t!.recordedBilledCents} /> added</span></div>
                <div className="tile unpriced"><span>Unpriced</span><span className="big">{count(t!.unpricedEvents, 'event')}</span><span className="hint">{int(t!.unpricedTokens)} tokens {t!.unpricedEvents > 0 && <button type="button" className="link" onClick={() => setTab('unpriced')}>Fix</button>}</span></div>
              </div>
              {(!isZero(t!.externalCents) || !isZero(t!.overageCents)) && <p className="hint">Not changed by this plugin: <Money cents={t!.externalCents} /> priced by Paperclip{!isZero(t!.overageCents) && <>, <Money cents={t!.overageCents} /> billed subscription overage</>}.</p>}
              {!isZero(fees) && period !== '7d' && <p>Subscription value: <strong><Money cents={t!.notionalCents} /></strong> at API prices against <strong><Money cents={fees} /></strong> a month in fees. <span className="hint">A comparison, not money saved.</span></p>}
              {t!.unpricedEvents > 0 && <Banner tone="warn">{count(t!.unpricedEvents, 'event')} {t!.unpricedEvents === 1 ? 'has' : 'have'} no price, so the total is incomplete.<div><Btn onClick={() => setTab('unpriced')}>Fix</Btn></div></Banner>}
              {t!.unrecorded > 0 && <Banner tone="info">These costs are only shown here. Paperclip's own totals do not include them ({count(t!.unrecorded, 'event')}{t!.settling ? `, ${int(t!.settling)} still settling` : ''}).{canManage && <div><Btn onClick={() => setPreview({ mode: 'record' })}>Preview costs to add</Btn></div>}</Banner>}
              <DailyChart data={data.daily} />
            </>
          )}

          <Tabs<TabId> idBase="up-page" value={tab} onChange={setTab} tabs={[['models', 'By model'], ['agents', 'By agent'], ['unpriced', `Unpriced (${data.unpriced.length})`], ['activity', 'Activity'], ['prices', 'Prices']]} />
          <div role="tabpanel" id="up-page-panel" aria-labelledby={`up-page-tab-${tab}`} className="scroll">
            {tab === 'models' && (data.byModel.length === 0 ? <p className="muted">Nothing is priced in this period.</p> : (
              <table>
                <thead><tr><th scope="col">Model</th><th scope="col">Source</th><th scope="col" className="num">Input</th><th scope="col" className="num">Cached</th><th scope="col" className="num">Output</th><th scope="col" className="num">Cost</th><th scope="col">Kind</th><th scope="col">Ledger</th></tr></thead>
                <tbody>{data.byModel.map((row) => (
                  <tr key={row.key}>
                    <th scope="row"><button type="button" className="link" onClick={() => setDetail(row)} aria-label={`Details for ${routeOf(row)}, ${KIND[row.kind]}`}>{row.model}</button></th>
                    <td>{row.confidence === 'reported' ? CONFIDENCE.reported : `${SOURCE[row.source]}: ${CONFIDENCE[row.confidence]}`}</td>
                    <td className="num">{int(row.inputTokens)}</td><td className="num">{int(row.cachedTokens)}</td><td className="num">{int(row.outputTokens)}</td>
                    <td className="num"><Money cents={row.amountCents} /></td>
                    <td><span className={`chip ${row.kind}`}>{KIND[row.kind]}</span></td>
                    <td><span className={`chip ${row.ledger === 'recorded' ? 'ok' : row.ledger === 'attention' ? 'warn' : ''}`}>{STATUS[row.ledger]}</span></td>
                  </tr>
                ))}</tbody>
              </table>
            ))}
            {tab === 'agents' && (
              <table>
                <thead><tr><th scope="col">Agent</th><th scope="col" className="num">Events</th><th scope="col" className="num">API-equivalent</th><th scope="col" className="num">Billed estimate</th><th scope="col" className="num">Unpriced</th><th scope="col">Daily cost cap</th></tr></thead>
                <tbody>{data.byAgent.map((a) => (
                  <tr key={a.agentId}><th scope="row"><a {...nav.linkProps(`/agents/${a.agentId}`)}>{a.name}</a></th><td className="num">{int(a.events)}</td><td className="num"><Money cents={a.notionalCents} /></td><td className="num"><Money cents={a.billedCents} /></td><td className="num">{int(a.unpriced)}</td><td>{a.capCents === null ? 'none' : <span className="chip warn">{money(`${a.capCents}`)} a day</span>}</td></tr>
                ))}</tbody>
              </table>
            )}
            {tab === 'unpriced' && (data.unpriced.length === 0 ? <p className="muted">Everything covered in this period has a price.</p> : (
              <table>
                <thead><tr><th scope="col">Route</th><th scope="col">Reason</th><th scope="col" className="num">Events</th><th scope="col" className="num">Tokens</th><th scope="col">Action</th></tr></thead>
                <tbody>{data.unpriced.map((u: UnpricedRow) => (
                  <tr key={u.key}><th scope="row">{routeOf(u)}</th><td>{REASON[u.reason]}</td><td className="num">{int(u.events)}</td><td className="num">{int(u.tokens)}</td>
                    <td>{!canManage ? 'Ask an admin' : u.reason === 'route_not_configured' ? <a {...settings('gateway')}>Choose how this is billed</a>
                      : u.reason === 'not_priced_by_choice' ? <a {...settings('gateway')}>Change the choice</a>
                      : u.reason === 'invalid_tokens' || u.reason === 'cumulative_usage' ? <span className="muted">Not covered</span>
                      : <Btn onClick={() => setPricing({ ...u, rates: null })}>Set price</Btn>}</td></tr>
                ))}</tbody>
              </table>
            ))}
            {tab === 'unpriced' && t!.notCovered > 0 && <p className="hint">{int(t!.notCovered)} zero-cost events without a run or tokens are not covered.</p>}
            {tab === 'activity' && (data.batches.length === 0 ? <p className="muted">Nothing has been added yet.</p> : (
              <table>
                <thead><tr><th scope="col">When</th><th scope="col">What</th><th scope="col">Who</th><th scope="col" className="num">Events</th><th scope="col" className="num">API-equivalent</th><th scope="col" className="num">Billed estimate</th><th scope="col">State</th><th scope="col"><span className="sr">Actions</span></th></tr></thead>
                <tbody>{data.batches.map((b) => (
                  <tr key={b.id}><td>{dateTime(b.createdAt)}</td><td>{b.kind === 'record' ? 'Add' : 'Reverse'}{b.trigger === 'auto' ? ' (automatic)' : ''}</td><td className="mono">{b.requestedBy}</td>
                    <td className="num">{int(b.done)} of {int(b.eventCount)}</td><td className="num"><Money cents={b.notionalCents} /></td><td className="num"><Money cents={b.billedCents} /></td>
                    <td>{b.status}{b.attention ? `, ${int(b.attention)} need attention` : ''}</td>
                    <td>{canManage && b.kind === 'record' && b.live > 0 && <Btn onClick={() => setPreview({ mode: 'reverse', batchId: b.id })}>Reverse</Btn>}</td></tr>
                ))}</tbody>
              </table>
            ))}
            {tab === 'prices' && (
              <table>
                <thead><tr><th scope="col">Route</th><th scope="col">Source</th><th scope="col" className="num">Input</th><th scope="col" className="num">Cached</th><th scope="col" className="num">Cache write</th><th scope="col" className="num">Output</th><th scope="col">As of</th><th scope="col">Override and history</th></tr></thead>
                <tbody>{data.prices.map((p) => (
                  <tr key={`${p.provider}/${p.biller}/${p.model}`}><th scope="row">{routeOf(p)}</th><td>{SOURCE[p.source]}</td>
                    <td className="num">{rate(p.rates?.input)}</td><td className="num">{rate(p.rates?.cacheRead)}</td><td className="num">{rate(p.rates?.cacheWrite5m)}</td><td className="num">{rate(p.rates?.output)}</td><td>{p.asOf ? day(p.asOf) : ''}</td>
                    <td>
                      {p.history.length > 0 && <details><summary>{p.history.length} manual {p.history.length === 1 ? 'rate' : 'rates'}</summary><ul style={{ margin: 0, paddingLeft: 18 }}>{p.history.map((h) => <li key={h.id}>{day(h.createdAt)}: {rate(h.input)} in, {rate(h.output)} out, from {h.effectiveFrom ? day(h.effectiveFrom) : 'the start'}{h.blend ? `, blend of ${h.blend.map((b) => `${b.model} ${b.weight}%`).join(', ')}` : ''}</li>)}</ul></details>}
                      {canManage && <div className="row"><Btn onClick={() => setPricing({ ...p, rates: p.rates })} label={`Set price for ${p.model}`}>Set price</Btn>
                        {p.history.length > 0 && <Btn onClick={() => act(() => clear({ companyId, provider: p.provider, biller: p.biller, model: p.model, clear: true }))} label={`Remove manual rates for ${p.model}`}>Remove manual</Btn>}</div>}
                    </td></tr>
                ))}</tbody>
              </table>
            )}
            {tab === 'prices' && <p className="hint">USD per 1M tokens. List prices exclude discounts, tax, tool fees, service tiers and long-context surcharges.</p>}
          </div>
          </>}
        </>
      )}
      {detail && <ModelDetail row={detail} onClose={() => setDetail(null)} />}
      {pricing && <PriceModal companyId={companyId} route={pricing} rates={pricing.rates} onClose={() => setPricing(null)} onSaved={() => { setPricing(null); refresh(); }} />}
      {preview && <PreviewDialog companyId={companyId} request={preview} autoRecord={!!s?.settings.autoRecord} onClose={() => { setPreview(null); refresh(); }} onChanged={refresh} onSeeUnpriced={() => { setPreview(null); setTab('unpriced'); }} />}
    </Root>
  );
}
