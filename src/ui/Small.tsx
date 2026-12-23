// The smaller surfaces: sidebar link, dashboard widget, agent tab and run details.
import { useEffect, useRef, useState } from 'react';
import { usePluginData, useHostNavigation, type PluginDetailTabProps, type PluginSidebarProps, type PluginHostContext, type PluginWidgetProps } from '@paperclipai/plugin-sdk/ui';
import type { AgentView, Overview, RunView } from '../views.ts';
import { CONFIDENCE, KIND, REASON, SOURCE, STATUS, count, day, int, money, periodRange, rate } from './format.ts';
import { ApiEquivalent, ErrorBox, Money, Root, Skeleton } from './kit.tsx';

export function UsagePricingSidebar(_: PluginSidebarProps) {
  const nav = useHostNavigation();
  return (
    <a {...nav.linkProps('/usage-pricing')} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 12px', fontSize: 13, fontWeight: 500, color: 'inherit', textDecoration: 'none' }}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" /></svg>
      Usage pricing
    </a>
  );
}

export function UsagePricingWidget({ context }: PluginWidgetProps) {
  const nav = useHostNavigation();
  const q = usePluginData<Overview>('overview', { companyId: context.companyId, ...periodRange('month', { from: '', to: '' }) });
  if (q.error) return <Root><ErrorBox error={q.error} retry={q.refresh} /></Root>;
  if (!q.data) return <Root><Skeleton rows={3} /></Root>;
  const { totals: t, status: s } = q.data;
  const line = s.paperclip.rejected ? 'Automatic adding is off: the Paperclip key was not accepted.'
    : !s.budgets.ok ? 'Could not check budgets. Adding costs is on hold.'
    : s.budgets.any && !s.budgetAcknowledged ? 'A budget or daily cap counts added costs.'
    : !s.hasPrices ? 'No list prices yet.'
    : t.unpricedEvents ? `${count(t.unpricedEvents, 'event')} ${t.unpricedEvents === 1 ? 'has' : 'have'} no price.`
    : t.unrecorded ? `${count(t.unrecorded, 'event')} not added to Paperclip.` : 'Up to date.';
  const synced = Object.values(s.sources).map((x) => x.lastSuccess).filter(Boolean).sort().at(-1);
  return (
    <Root>
      <div className="row spread"><h3>Usage pricing, this month</h3><a {...nav.linkProps('/usage-pricing')}>Details</a></div>
      <div className="tiles">
        <div className="tile notional"><span><ApiEquivalent /></span><span className="big"><Money cents={t.notionalCents} /></span></div>
        <div className="tile billed"><span>Billed estimate</span><span className="big"><Money cents={t.billedCents} /></span></div>
        <div className="tile unpriced"><span>Unpriced</span><span className="big">{int(t.unpricedEvents)}</span></div>
      </div>
      <p>{line}</p>
      <p className="hint">{synced ? `Prices updated ${day(synced)}.` : 'Prices not downloaded.'}</p>
    </Root>
  );
}

export function UsagePricingAgentTab({ context }: PluginDetailTabProps) {
  const q = usePluginData<AgentView>('agent', { companyId: context.companyId, agentId: context.entityId });
  if (q.error) return <Root><ErrorBox error={q.error} retry={q.refresh} /></Root>;
  if (!q.data) return <Root><Skeleton /></Root>;
  const { totals: t, byModel, unpriced, capCents } = q.data;
  return (
    <Root>
      {capCents !== null && <div className="banner warn" role="status">This agent has a daily cost cap ({money(`${capCents}`)}). API-equivalent costs count toward it and can stop its scheduled runs.</div>}
      <p>This month (UTC): <Money cents={t.notionalCents} /> <ApiEquivalent />, <Money cents={t.billedCents} /> billed estimate, {count(t.unpricedEvents, 'unpriced event')}.</p>
      {byModel.length === 0 && unpriced.length === 0 ? <p className="muted">No agent usage in this period.</p> : (
        <div className="scroll" tabIndex={0}><table>
          <thead><tr><th scope="col">Model</th><th scope="col">Kind</th><th scope="col">Source</th><th scope="col" className="num">Cost</th><th scope="col">Ledger</th></tr></thead>
          <tbody>
            {byModel.map((r) => <tr key={r.key}><th scope="row">{r.model}</th><td>{KIND[r.kind]}</td><td>{CONFIDENCE[r.confidence]}</td><td className="num"><Money cents={r.amountCents} /></td><td>{STATUS[r.ledger]}</td></tr>)}
            {unpriced.map((u) => <tr key={u.key}><th scope="row">{u.model}</th><td>Unpriced</td><td>{REASON[u.reason]}</td><td className="num">Unpriced</td><td>{count(u.events, 'event')}</td></tr>)}
          </tbody>
        </table></div>
      )}
    </Root>
  );
}

/** The run view offers plugins only a toolbar button, so the run's price opens in a dialog. */
export function UsagePricingRunButton({ context }: { context: PluginHostContext }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (open) ref.current?.showModal(); }, [open]);
  return (
    <Root>
      <button type="button" className="btn" aria-haspopup="dialog" onClick={() => setOpen(true)}>Usage pricing</button>
      {open && (
        <dialog ref={ref} aria-label="Usage pricing for this run" onClose={() => setOpen(false)}>
          <div className="dialog-body">
            <div className="row spread"><h3>Usage pricing for this run</h3><button type="button" className="btn" onClick={() => ref.current?.close()}>Close</button></div>
            <RunDetails companyId={context.companyId} runId={context.entityId} />
          </div>
        </dialog>
      )}
    </Root>
  );
}

function RunDetails({ companyId, runId }: { companyId: string | null; runId: string | null }) {
  const q = usePluginData<RunView>('run', { companyId, runId });
  useEffect(() => {
    if (!q.data?.running) return;
    const t = setInterval(q.refresh, 10_000);
    return () => clearInterval(t);
  }, [q.data?.running]);
  if (q.error) return <><ErrorBox error={q.error} retry={q.refresh} /></>;
  if (!q.data) return <><Skeleton /></>;
  if (q.data.running) return <><p role="status">Priced after the run finishes.</p></>;
  if (!q.data.lines.length) return <><p className="muted">This run has no recorded usage.</p></>;
  return (
    <>
      {q.data.lines.map((l, i) => (
        <div className="card" key={i}>
          <div className="row spread"><h3>{l.model}</h3><span className="row">{l.kind && <span className={`chip ${l.kind}`}>{KIND[l.kind]}</span>}<span className="chip">{STATUS[l.status]}</span></span></div>
          <p><strong>{l.amountCents === null ? 'Unpriced' : <Money cents={l.amountCents} />}</strong>{l.reason && `: ${REASON[l.reason]}`}</p>
          <div className="scroll" tabIndex={0}><table>
            <thead><tr><th scope="col">Tokens</th><th scope="col" className="num">Count</th>{l.calc?.rates && <th scope="col" className="num">USD per 1M</th>}</tr></thead>
            <tbody>
              <tr><th scope="row">Input</th><td className="num">{int(l.tokens.input)}</td>{l.calc?.rates && <td className="num">{rate(l.calc.rates.input)}</td>}</tr>
              <tr><th scope="row">Cached input</th><td className="num">{int(l.tokens.cached)}</td>{l.calc?.rates && <td className="num">{rate(l.calc.rates.cacheRead)}</td>}</tr>
              <tr><th scope="row">Output</th><td className="num">{int(l.tokens.output)}</td>{l.calc?.rates && <td className="num">{rate(l.calc.rates.output)}</td>}</tr>
            </tbody>
          </table></div>
          {l.calc && <p className="hint">{[...new Set([SOURCE[l.calc.source], CONFIDENCE[l.calc.confidence]])].join(', ')}. {l.calc.notes.join(' ')}</p>}
          {l.recordedCents && <p className="hint">Added to Paperclip: <Money cents={l.recordedCents} />.</p>}
        </div>
      ))}
    </>
  );
}
