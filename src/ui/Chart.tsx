// Daily values as two side-by-side series, never stacked. The billed series is hatched so it does not rely on colour.
import { useId } from 'react';
import { money, isZero } from './format.ts';

const value = (cents: string) => Number(cents) / 100; // only for bar heights

export function DailyChart({ data }: { data: { day: string; notionalCents: string; billedCents: string }[] }) {
  const id = useId();
  if (!data.length) return null;
  const max = Math.max(...data.map((d) => Math.max(value(d.notionalCents), value(d.billedCents))), 0.01);
  const slot = 28, height = 120, width = Math.max(data.length * slot, 280);
  const bar = (v: number) => (v > 0 ? Math.max((v / max) * height, 2) : 0);
  return (
    <figure style={{ margin: 0, display: 'grid', gap: 6 }}>
      <figcaption className="row">
        <strong>Daily (UTC)</strong>
        <span className="row" style={{ gap: 4 }}><svg width="12" height="12" aria-hidden="true"><rect width="12" height="12" fill="#2563eb" /></svg>API-equivalent</span>
        <span className="row" style={{ gap: 4 }}><svg width="12" height="12" aria-hidden="true"><rect width="12" height="12" fill={`url(#${id}-hatch)`} stroke="#d97706" /></svg>Billed estimate</span>
        <span className="hint">Highest bar: {money((max * 100).toFixed(7))}</span>
      </figcaption>
      <div className="scroll" tabIndex={0}>
        <svg width={width} height={height + 18} role="img" aria-label="Daily API-equivalent and billed estimate. The same values are in the table below.">
          <defs><pattern id={`${id}-hatch`} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="5" height="5" fill="#d97706" opacity=".35" /><rect width="2.5" height="5" fill="#d97706" /></pattern></defs>
          <line x1="0" y1={height} x2={width} y2={height} stroke="var(--border)" />
          {data.map((d, i) => {
            const n = bar(value(d.notionalCents)), b = bar(value(d.billedCents));
            return (
              <g key={d.day}>
                <title>{`${d.day}: ${money(d.notionalCents)} API-equivalent, ${money(d.billedCents)} billed estimate`}</title>
                <rect x={i * slot} y={0} width={slot} height={height} fill="transparent" />
                <rect x={i * slot + 3} y={height - n} width={10} height={n} fill="#2563eb" />
                <rect x={i * slot + 15} y={height - b} width={10} height={b} fill={`url(#${id}-hatch)`} />
                {(data.length <= 10 || i % Math.ceil(data.length / 10) === 0) && <text x={i * slot + slot / 2} y={height + 13} textAnchor="middle" fontSize="10" fill="var(--muted-foreground)">{d.day.slice(5)}</text>}
              </g>
            );
          })}
        </svg>
      </div>
      <details>
        <summary className="hint">Show chart data as a table</summary>
        <div className="scroll" tabIndex={0}><table>
          <thead><tr><th scope="col">Day</th><th scope="col" className="num">API-equivalent</th><th scope="col" className="num">Billed estimate</th></tr></thead>
          <tbody>{data.filter((d) => !isZero(d.notionalCents) || !isZero(d.billedCents)).map((d) => <tr key={d.day}><th scope="row">{d.day}</th><td className="num">{money(d.notionalCents)}</td><td className="num">{money(d.billedCents)}</td></tr>)}</tbody>
        </table></div>
      </details>
    </figure>
  );
}
