// "Gateway spend and quotas": exact numbers OmniRoute reports, next to the plugin's own list-price estimate.
import { usePluginData } from '@paperclipai/plugin-sdk/ui';
import type { LimitsView } from '../limits.ts';
import { dateTime } from './format.ts';
import { Btn } from './kit.tsx';

const usd = (n: number | null) => (n === null ? 'unknown' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const centsUsd = (cents: string) => Number(cents) / 100;
export const age = (ms: number) => (ms < 90_000 ? 'just now' : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min ago` : `${Math.round(ms / 3_600_000)} h ago`);
const pct = (n: number | null) => (n === null ? 'unknown' : `${Math.round(n * 10) / 10}%`);

export function LimitsPanel({ companyId }: { companyId: string }) {
  const q = usePluginData<LimitsView>('limits', { companyId });
  const v = q.data;
  if (q.error) return <div className="card"><h3>Gateway spend and quotas</h3><p className="muted">Could not load the gateway status.</p><div><Btn onClick={() => q.refresh()}>Try again</Btn></div></div>;
  if (!v) return null;
  if (v.state === 'not_configured') return null;
  if (v.state === 'error') return <div className="card"><h3>Gateway spend and quotas</h3><p className="muted">{v.error.message}</p></div>;
  const { status: s, estimate: e } = v;
  const row = (label: string, exact: number | null, est: string) => {
    const diff = exact === null ? null : exact - centsUsd(est);
    return <tr><th scope="row">{label}</th><td className="num">{usd(exact)}</td><td className="num">{usd(centsUsd(est))}</td><td className="num">{diff === null ? '' : `${diff >= 0 ? '+' : '-'}${usd(Math.abs(diff))}`}</td></tr>;
  };
  return (
    <div className="card">
      <div className="row spread"><h3>Gateway spend and quotas</h3><span className="hint">Read {age(v.ageMs)}{s.generatedAt ? `, gateway time ${dateTime(s.generatedAt)}` : ''}</span></div>
      {v.state === 'stale' && <p className="hint">{v.error ? `${v.error.message} Showing the last reading.` : 'This reading is old.'}</p>}
      {(s.dailyUsd !== null || s.monthlyUsd !== null) && (
        <div className="scroll"><table>
          <thead><tr><th scope="col">Period (UTC)</th><th scope="col" className="num">Reported by OmniRoute (exact)</th><th scope="col" className="num">Plugin list-price estimate</th><th scope="col" className="num">Difference</th></tr></thead>
          <tbody>{row('Today', s.dailyUsd, e.todayCents)}{row('This month', s.monthlyUsd, e.monthCents)}</tbody>
        </table></div>
      )}
      <p className="hint">OmniRoute counts this key only{s.monthlyResetAt ? `; its month resets ${dateTime(s.monthlyResetAt)}` : ''}{s.budgetPercent !== null ? `; ${pct(s.budgetPercent)} of its budget used` : ''}. The estimate is billed gateway usage priced here, so some difference is expected.</p>
      {s.quotas.length === 0 ? <p className="muted">No shared subscription quota is visible to this key.</p> : (
        <div className="scroll"><table>
          <thead><tr><th scope="col">Subscription</th><th scope="col">Window</th><th scope="col" className="num">Used</th><th scope="col">Resets (UTC)</th><th scope="col">Source</th></tr></thead>
          <tbody>{s.quotas.flatMap((a) => (a.windows.length ? a.windows : [{ name: '-', usedPercent: null, resetAt: null }]).map((w) => (
            <tr key={`${a.provider}-${w.name}`}><th scope="row">{a.provider}{a.plan ? ` (${a.plan})` : ''}{a.available ? '' : ' - unavailable'}</th><td>{w.name}</td><td className="num">{pct(w.usedPercent)}</td><td>{w.resetAt ? dateTime(w.resetAt) : 'unknown'}</td><td><span className="chip ok">exact, from OmniRoute</span></td></tr>
          )))}</tbody>
        </table></div>
      )}
    </div>
  );
}
