// "Combo reconciliation": what OmniRoute charged per combo today next to what Paperclip recorded, and which hours were corrected.
import { useEffect, useState } from 'react';
import { usePluginAction, usePluginData } from '@paperclipai/plugin-sdk/ui';
import type { ComboView } from '../combo/view.ts';
import { call } from './api.ts';
import { clearManagementKey, listSecrets, saveManagementKey, type Secret } from './flows.ts';
import { dateTime, int, money } from './format.ts';
import { Banner, Btn, ErrorBox, LinkBtn, useCanManage, useRun } from './kit.tsx';
import { age } from './Limits.tsx';

const STATUS: Record<string, string> = {
  adjusted: 'Corrected', reconciled: 'Matches OmniRoute', partial: 'Partly corrected', incomplete: 'Incomplete', no_log: 'No requests logged', no_events: 'No Paperclip events',
  unpriced_model: 'A model has no price', mismatch: 'Differs from OmniRoute analytics', rejected: 'Paperclip key refused',
};
const REASON: Record<string, string> = {
  before_collecting: 'before the plugin started reading the log', gap: 'the log was missed for a while', not_polled_yet: 'not read since the hour ended',
  paperclip_key_missing: 'no Paperclip key set up', run_limit: 'will continue next run', will_retry: 'will retry', changed_elsewhere: 'an event was changed elsewhere',
  differs_from_analytics: 'the log total differs from OmniRoute analytics, so nothing was changed',
};
const signedMoney = (cents: string | null) => (cents === null ? '' : cents.startsWith('-') ? `-${money(cents.slice(1))}` : `+${money(cents)}`);

function KeyForm({ companyId, origin, onSaved, busy, run, error }: { companyId: string; origin: string | null; onSaved: () => void; busy: boolean; run: ReturnType<typeof useRun>['run']; error: unknown }) {
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [picked, setPicked] = useState('');
  useEffect(() => { let live = true; listSecrets(call, companyId).then((l) => { if (live) { setSecrets(l); setPicked((p) => p || l.find((s) => /management/i.test(s.name))?.id || ''); } }).catch(() => {}); return () => { live = false; }; }, [companyId]);
  if (!origin) return <p className="hint">Connect the gateway first (Usage pricing settings), then choose its management key here.</p>;
  return (
    <div className="disclosure">
      <div className="field"><label htmlFor="combo-secret">Saved secret with the OmniRoute management key</label>
        <select id="combo-secret" value={picked} onChange={(e) => setPicked(e.target.value)}><option value="">Choose a secret</option>{secrets.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
        <span className="hint">The normal gateway key cannot read the request log. The key stays a company secret; only a reference is saved.</span></div>
      {error ? <ErrorBox error={error} /> : null}
      <div className="actions"><Btn primary disabled={!picked || busy} onClick={() => void run(async () => { await saveManagementKey(call, companyId, origin, picked); onSaved(); })}>{busy ? 'Saving' : 'Use this key'}</Btn></div>
    </div>
  );
}

export function ComboPanel({ companyId }: { companyId: string }) {
  const q = usePluginData<ComboView>('combos', { companyId });
  const canManage = useCanManage(companyId);
  const reconcile = usePluginAction('combo.reconcile');
  const forget = usePluginAction('combo.disconnect');
  const { busy, error, run } = useRun();
  const [changing, setChanging] = useState(false);
  const v = q.data;
  if (q.error) return <div className="card"><h3>Combo reconciliation</h3><p className="muted">Could not load the combo reconciliation.</p><div><Btn onClick={() => q.refresh()}>Try again</Btn></div></div>;
  if (!v) return null;
  const form = (origin: string | null) => canManage && <KeyForm companyId={companyId} origin={origin} busy={busy} run={run} error={error} onSaved={() => { setChanging(false); q.refresh(); }} />;
  if (v.state === 'not_configured') {
    return (
      <div className="card"><h3>Combo reconciliation</h3>
        <p>A combo such as paperclip-agents-secure is priced here at its list price, but OmniRoute routes each request to a cheaper or dearer model. Give the plugin OmniRoute's management key and it will read what each combo was really charged and correct the recorded cost, hour by hour. It is optional.</p>
        {form(v.gatewayOrigin)}
      </div>
    );
  }
  return (
    <div className="card">
      <div className="row spread"><h3>Combo reconciliation</h3><span className="hint">{v.lastOk ? `Log read ${age(sinceMs(v.lastOk))}` : 'Log not read yet'}{v.lastPoll && v.lastPoll !== v.lastOk ? `, last try ${age(sinceMs(v.lastPoll))}` : ''}</span></div>
      {v.error && <Banner tone="warn"><span>{v.error.message}</span>{canManage && v.error.code !== 'secret_unavailable' && <div><LinkBtn onClick={() => setChanging(true)}>Choose the key again</LinkBtn></div>}</Banner>}
      {v.state === 'stale' && !v.error && <p className="hint">The request log has not been read for a while.</p>}
      {v.state === 'waiting' && !v.error && <p className="hint">Waiting for the first reading of the request log (every 5 minutes).</p>}
      {v.combos.length > 0 && (
        <div className="scroll"><table>
          <caption className="hint" style={{ textAlign: 'left' }}>Today (UTC), requests made with the key "{v.apiKey}"</caption>
          <thead><tr><th scope="col">Combo</th><th scope="col" className="num">Requests</th><th scope="col" className="num">OmniRoute charged</th><th scope="col" className="num">Paperclip recorded</th><th scope="col" className="num">Corrected so far</th><th scope="col">Upstream models</th></tr></thead>
          <tbody>{v.combos.map((c) => (
            <tr key={c.combo}><th scope="row">{c.combo}{!c.reconciled && <span className="hint"> (not reconciled)</span>}</th><td className="num">{int(c.requests)}</td><td className="num">{money(c.actualCents)}</td>
              <td className="num">{c.recordedCents === null ? '' : money(c.recordedCents)}</td><td className="num">{signedMoney(c.adjustedCents)}</td>
              <td>{c.models.length ? c.models.map((m) => `${m.model} ${int(m.requests)}`).join(', ') : ''}</td></tr>
          ))}</tbody>
        </table></div>
      )}
      {v.incomplete > 0 && <p className="hint">{v.incomplete === 1 ? '1 hour was' : `${v.incomplete} hours were`} not seen completely, so it was not corrected.</p>}
      {v.hours.length > 0 && (
        <details><summary>Hours in the last day</summary>
          <div className="scroll"><table>
            <thead><tr><th scope="col">Hour (UTC)</th><th scope="col">Combo</th><th scope="col">State</th><th scope="col" className="num">OmniRoute charged</th><th scope="col" className="num">OmniRoute analytics</th><th scope="col" className="num">Events corrected</th></tr></thead>
            <tbody>{v.hours.map((h) => (
              <tr key={`${h.hour}-${h.combo}`}><td>{dateTime(`${h.hour}:00:00Z`).slice(0, 16)} UTC</td><td>{h.combo}</td><td>{STATUS[h.status] ?? h.status}{h.reason ? <span className="hint"> ({REASON[h.reason] ?? h.reason})</span> : ''}</td>
                <td className="num">{money(h.actualCents)}</td><td className="num">{h.analyticsCents === null ? '' : money(h.analyticsCents)}</td><td className="num">{int(h.adjusted)}</td></tr>
            ))}</tbody>
          </table></div>
        </details>
      )}
      <p className="hint">Each closed hour is corrected to what OmniRoute charged for the combo, spread over that hour's events by their tokens (input, 0.1 cached, 8 output). Hours the plugin did not see completely are left alone. Not an invoice.</p>
      {changing && form(v.gatewayOrigin)}
      {canManage && !changing && (
        <div className="actions">
          <Btn disabled={busy || v.state === 'rejected'} onClick={() => void run(async () => { await reconcile({ companyId }); q.refresh(); })}>{busy ? 'Starting' : 'Reconcile now'}</Btn>
          <LinkBtn onClick={() => setChanging(true)}>Change key</LinkBtn>
          <LinkBtn onClick={() => void run(async () => { await clearManagementKey(call, forget, companyId); q.refresh(); })}>Remove key</LinkBtn>
        </div>
      )}
    </div>
  );
}
/** `age` takes a duration, the view gives timestamps. */
const sinceMs = (at: number) => Math.max(0, Date.now() - at);
