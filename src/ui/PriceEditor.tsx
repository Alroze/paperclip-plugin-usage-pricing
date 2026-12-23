import { useId, useState } from 'react';
import { usePluginAction } from '@paperclipai/plugin-sdk/ui';
import { rateInput } from './format.ts';
import { Btn, ErrorBox, useRun } from './kit.tsx';
import type { Rates } from '../pricing/types.ts';

type Fields = { input: string; output: string; cacheRead: string; cacheWrite: string };
const fieldsFrom = (r: Rates | null): Fields => ({ input: rateInput(r?.input), output: rateInput(r?.output), cacheRead: rateInput(r?.cacheRead), cacheWrite: rateInput(r?.cacheWrite5m) });
const LABELS: [keyof Fields, string][] = [['input', 'Input'], ['cacheRead', 'Cached input'], ['cacheWrite', 'Cache write'], ['output', 'Output']];

function RateInputs({ value, onChange, legend }: { value: Fields; onChange: (f: Fields) => void; legend: string }) {
  const id = useId();
  return (
    <div className="rates" role="group" aria-label={legend}>
      {LABELS.map(([k, label]) => (
        <div className="field" key={k}><label htmlFor={`${id}-${k}`}>{label}</label><input id={`${id}-${k}`} type="text" inputMode="decimal" value={value[k]} placeholder="unknown" onChange={(e) => onChange({ ...value, [k]: e.target.value.trim() })} /></div>
      ))}
    </div>
  );
}

/** Manual rate or blend of several models, in USD per 1M tokens. */
export function PriceEditor({ companyId, route, rates, mode, onSaved }: { companyId: string; route: { provider: string; biller: string; model: string }; rates: Rates | null; mode: 'manual' | 'blend'; onSaved: () => void }) {
  const save = usePluginAction('price.save');
  const { busy, error, run } = useRun();
  const id = useId();
  const [single, setSingle] = useState(() => fieldsFrom(rates));
  const [targets, setTargets] = useState(() => [{ model: '', weight: '50', ...fieldsFrom(rates) }, { model: '', weight: '50', ...fieldsFrom(null) }]);
  const [from, setFrom] = useState('');
  const [free, setFree] = useState(false);
  const total = targets.reduce((s, t) => s + (Number(t.weight) || 0), 0);
  const submit = () => run(async () => {
    const base = { companyId, provider: route.provider, biller: route.biller, model: route.model, effectiveFrom: from || undefined, confirmedFree: free };
    await save(mode === 'manual' ? { ...base, ...single } : { ...base, blend: targets.map((t) => ({ ...t, weight: Number(t.weight) })) });
    onSaved();
  });
  const edit = (i: number, patch: Record<string, string>) => setTargets(targets.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  return (
    <form style={{ display: 'grid', gap: 10 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <p className="hint">Prices are in USD per 1 million tokens. Leave cached input or cache write empty if unknown.</p>
      {mode === 'manual' ? <RateInputs value={single} onChange={setSingle} legend="Manual rate" /> : (
        <>
          {targets.map((t, i) => (
            <fieldset key={i}>
              <legend>Target {i + 1}</legend>
              <div className="row">
                <div className="field"><label htmlFor={`${id}-m${i}`}>Model</label><input id={`${id}-m${i}`} type="text" value={t.model} onChange={(e) => edit(i, { model: e.target.value })} /></div>
                <div className="field"><label htmlFor={`${id}-w${i}`}>Share %</label><input id={`${id}-w${i}`} type="text" inputMode="decimal" size={6} value={t.weight} onChange={(e) => edit(i, { weight: e.target.value })} /></div>
                {targets.length > 1 && <Btn onClick={() => setTargets(targets.filter((_, j) => j !== i))}>Remove</Btn>}
              </div>
              <RateInputs value={t} onChange={(f) => edit(i, f)} legend={`Target ${i + 1} rates`} />
            </fieldset>
          ))}
          <div className="row"><Btn onClick={() => setTargets([...targets, { model: '', weight: '0', ...fieldsFrom(null) }])}>Add target</Btn><span role="status" className="hint">Shares add to {total}%{total === 100 ? '' : ' (must be 100%)'}</span></div>
        </>
      )}
      <div className="field"><label htmlFor={`${id}-from`}>Applies to usage from</label><div className="row"><input id={`${id}-from`} type="date" value={from} onChange={(e) => setFrom(e.target.value)} /><span className="hint">Empty means all usage. Recorded costs are never repriced.</span></div></div>
      <label className="opt"><input type="checkbox" checked={free} onChange={(e) => setFree(e.target.checked)} />This model is free (allow a price of 0)</label>
      {error ? <ErrorBox error={error} /> : null}
      <div><button type="submit" className="btn primary" disabled={busy || (mode === 'blend' && total !== 100)}>{busy ? 'Saving' : 'Save price'}</button></div>
    </form>
  );
}
