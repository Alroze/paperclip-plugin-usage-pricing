// Record and reverse both go: preview, confirm, progress, result. The preview hash is sent back so nothing unseen is written.
import { useEffect, useState } from 'react';
import { usePluginAction, usePluginData } from '@paperclipai/plugin-sdk/ui';
import type { Preview as PreviewData } from '../ledger/recorder.ts';
import type { Batch } from '../store/db.ts';
import { count, day, errorText, int, money, periodRange, type PeriodId } from './format.ts';
import { Banner, Btn, ErrorBox, Modal, Money, Skeleton, useRun } from './kit.tsx';

export interface PreviewRequest { mode: 'record' | 'reverse'; from?: string; to?: string; kinds?: ('billed' | 'notional')[]; batchId?: string }

export function Progress({ companyId, batchId, canStop, onDone }: { companyId: string; batchId: string; canStop: boolean; onDone?: () => void }) {
  const batches = usePluginData<Batch[]>('batches', { companyId });
  const stop = usePluginAction('batch.stop');
  const { error, run } = useRun();
  const batch = batches.data?.find((b) => b.id === batchId);
  const finished = batch && (batch.status === 'done' || batch.status === 'stopped' || batch.status === 'blocked');
  useEffect(() => {
    if (finished) { onDone?.(); return; }
    const t = setInterval(() => batches.refresh(), 1500);
    return () => clearInterval(t);
  }, [finished]);
  if (batches.error) return <ErrorBox error={batches.error} retry={batches.refresh} />;
  if (!batch) return <Skeleton rows={2} />;
  const reversing = batch.kind === 'reverse';
  const processed = Math.min(batch.done + batch.attention, batch.eventCount);
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <p aria-live="polite">
        {batch.status === 'running' && `${reversing ? 'Reversing' : 'Recording'} ${int(processed)} of ${int(batch.eventCount)}`}
        {batch.status === 'stopping' && 'Stopping'}
        {batch.status === 'done' && `${reversing ? 'Reversed' : 'Recorded'} ${int(batch.done)} costs.${batch.attention ? ` ${int(batch.attention)} need attention.` : ''}`}
        {batch.status === 'stopped' && `Stopped. ${int(batch.done)} of ${int(batch.eventCount)} were ${reversing ? 'reversed' : 'recorded'} and are kept.`}
        {batch.status === 'blocked' && 'Stopped: Paperclip did not accept the key. Automatic recording is off.'}
      </p>
      <progress value={processed} max={batch.eventCount} aria-label={`${processed} of ${batch.eventCount}`} />
      {error ? <ErrorBox error={error} /> : null}
      {batch.status === 'running' && canStop && <div><Btn onClick={() => void run(async () => { await stop({ companyId, batchId }); batches.refresh(); })}>Stop</Btn></div>}
    </div>
  );
}

export function PreviewDialog({ companyId, request, autoRecord, onClose, onChanged, onSeeUnpriced }: {
  companyId: string; request: PreviewRequest; autoRecord: boolean; onClose: () => void; onChanged: () => void; onSeeUnpriced?: () => void;
}) {
  const reversing = request.mode === 'reverse';
  const preview = usePluginAction(reversing ? 'reverse.preview' : 'record.preview');
  const start = usePluginAction(reversing ? 'reverse.start' : 'record.start');
  const update = usePluginAction('settings.update');
  const [range, setRange] = useState<PeriodId | 'all'>(request.from ? 'custom' : 'all');
  const [kinds, setKinds] = useState({ notional: request.kinds?.includes('notional') ?? true, billed: request.kinds?.includes('billed') ?? true });
  const [data, setData] = useState<PreviewData | null>(null);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [finished, setFinished] = useState(false);
  const [auto, setAuto] = useState(autoRecord);
  const [note, setNote] = useState('');
  const { busy, error, run } = useRun();

  const filters = () => ({
    companyId, batchId: request.batchId,
    ...(range === 'all' ? {} : range === 'custom' ? { from: request.from, to: request.to } : periodRange(range, { from: '', to: '' })),
    kinds: (['notional', 'billed'] as const).filter((k) => kinds[k]),
  });
  const load = () => run(async () => { setData(null); setData(await preview(filters()) as PreviewData); });
  useEffect(() => { void load(); }, [range, kinds.notional, kinds.billed]);

  const confirm = () => run(async () => {
    setNote('');
    try {
      const r = await start({ ...filters(), previewHash: data!.hash }) as { batchId: string };
      setBatchId(r.batchId);
    } catch (e) {
      if (errorText(e).code !== 'preview_changed') throw e;
      setNote('Usage changed since this preview. Review it again.');
      setData(await preview(filters()) as PreviewData);
    }
  });

  const n = data?.count ?? 0;
  const title = reversing ? 'Reverse recorded costs' : 'Record costs in Paperclip';
  const budgetCount = data ? data.budgets.budgets.length : 0, capCount = data ? data.budgets.caps.length : 0;
  return (
    <Modal title={title} onClose={onClose}>
      {batchId ? (
        <>
          <Progress companyId={companyId} batchId={batchId} canStop onDone={() => { setFinished(true); onChanged(); }} />
          {finished && !reversing && (
            <label className="opt"><input type="checkbox" checked={auto} onChange={(e) => { const v = e.target.checked; void run(async () => { await update({ companyId, autoRecord: v }); setAuto(v); onChanged(); }); }} />
              <span>Record new usage automatically<br /><span className="hint">Checks every 15 minutes. You can turn this off at any time.</span></span></label>
          )}
          {error ? <ErrorBox error={error} /> : null}
          <div className="row"><Btn primary onClick={onClose}>{finished ? 'Done' : 'Close (keeps running)'}</Btn></div>
        </>
      ) : (
        <>
          <div className="row">
            {!request.batchId && <label className="row">Range
              <select value={range} onChange={(e) => setRange(e.target.value as PeriodId | 'all')}>
                <option value="all">{reversing ? 'All recorded' : 'All unrecorded'}</option><option value="month">This month</option><option value="last-month">Last month</option><option value="7d">Last 7 days</option><option value="30d">Last 30 days</option>
                {request.from && <option value="custom">From {day(request.from)}</option>}
              </select></label>}
            <span className="row" role="group" aria-label="Include">
              <label className="opt"><input type="checkbox" checked={kinds.notional} onChange={(e) => setKinds({ ...kinds, notional: e.target.checked })} />API-equivalent</label>
              <label className="opt"><input type="checkbox" checked={kinds.billed} onChange={(e) => setKinds({ ...kinds, billed: e.target.checked })} />Billed estimate</label>
            </span>
          </div>
          {note && <Banner tone="warn">{note}</Banner>}
          {error ? <ErrorBox error={error} retry={() => void load()} /> : null}
          {!data && !error && <Skeleton />}
          {data && (
            <>
              {reversing && <p>Set {count(n, 'cost')} back to $0.00?</p>}
              <table>
                <tbody>
                  <tr><th scope="row">{reversing ? 'Will be reversed' : 'Will be recorded'}</th><td className="num">{count(n, 'event')}</td><td className="num"><Money cents={data.notionalCents} /> API-equivalent<br /><Money cents={data.billedCents} /> billed estimate</td></tr>
                  {!reversing && <tr><th scope="row">Will stay unpriced</th><td className="num">{count(data.unpriced, 'event')}</td><td>{data.unpriced > 0 && onSeeUnpriced && <button type="button" className="link" onClick={onSeeUnpriced}>See why</button>}</td></tr>}
                  <tr><th scope="row">Skipped</th><td className="num">{count(data.settling + data.changed + data.paused, 'event')}</td><td className="hint">{[data.settling && `${int(data.settling)} still settling`, data.changed && `${int(data.changed)} changed by someone else`, data.paused && `${int(data.paused)} paused (API-equivalent)`].filter(Boolean).join(', ')}</td></tr>
                </tbody>
              </table>
              <p>Paperclip spend for this month goes from <strong><Money cents={data.monthBeforeCents} /></strong> to <strong><Money cents={data.monthAfterCents} /></strong>. API-equivalent costs are not billed to you.</p>
              {!reversing && (!data.budgets.ok ? <Banner tone="error">Could not check budgets ({data.budgets.errorCode}). Recording is on hold until the check works.</Banner>
                : data.budgets.any ? <Banner tone="warn"><span>Budgets: {budgetCount || 'none'}. Agent daily cost caps: {capCount || 'none'}. <strong>Recorded costs, including API-equivalent ones, count toward them and can pause agents.</strong></span>
                  <ul>{data.budgets.budgets.map((b) => <li key={b.name}>{b.name}</li>)}{data.budgets.caps.map((c) => <li key={c.agentId}>{c.name}: daily cost cap</li>)}</ul></Banner>
                : <p>Budgets: none. Agent daily cost caps: none. Nothing will be paused.</p>)}
              <p className="hint">This adds {count(n, 'entry')} to the activity log. {reversing ? 'Reversed events are not recorded again automatically.' : 'You can reverse it later.'}</p>
              {reversing && data.billedCents !== '0.0000000' && <p className="hint">Paperclip will show gateway events as $0.00 estimated, not as unpriced. This plugin will still list them as unpriced or not recorded.</p>}
            </>
          )}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Btn onClick={onClose}>Cancel</Btn>
            <Btn primary disabled={busy || !n || (!reversing && data?.budgets.ok === false)} onClick={() => void confirm()}>
              {reversing ? `Reverse ${count(n, 'cost')}` : `Record ${count(n, 'cost')}`}
            </Btn>
          </div>
          {!reversing && data && <p className="sr" aria-live="polite">{int(n)} events: {money(data.notionalCents)} API-equivalent, {money(data.billedCents)} billed estimate.</p>}
        </>
      )}
    </Modal>
  );
}
