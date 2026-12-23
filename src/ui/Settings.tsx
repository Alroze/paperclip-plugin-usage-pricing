// The first-run checklist. Each step saves by itself. Steps 1 and 2 need no credential.
import { useEffect, useState, type ReactNode } from 'react';
import { usePluginAction, usePluginData, useHostNavigation, type PluginPageProps } from '@paperclipai/plugin-sdk/ui';
import type { SetupView } from '../views.ts';
import { createPaperclipKey, createSecret, listSecrets, saveConfig, secretName, type ConfigInput, type SecretLite } from './api.ts';
import { count, day, int, rate, rateInput } from './format.ts';
import { PreviewDialog } from './Preview.tsx';
import { PriceEditor } from './PriceEditor.tsx';
import { Banner, Btn, ErrorBox, Money, Root, Skeleton, useCanManage, useRun } from './kit.tsx';

type Route = SetupView['routes'][number];

function Step({ n, title, done, children }: { n: number; title: string; done: boolean; children: ReactNode }) {
  return (
    <li className="card">
      <div className="row"><span className={`stepno${done ? ' done' : ''}`} aria-hidden="true">{done ? '✓' : n}</span><h3>{title}</h3>{done && <span className="chip ok">Done</span>}</div>
      {children}
    </li>
  );
}

/** Address plus a key that is either an existing secret or pasted once. Changing the address clears the choice. */
function Connection({ companyId, what, label, savedUrl, savedKeyId, placeholder, hint, onSave, extra }: {
  companyId: string; what: 'omniroute' | 'paperclip'; label: string; savedUrl: string | null; savedKeyId: string | null; placeholder: string; hint: ReactNode;
  onSave: (url: string, keyId: string) => Promise<void>; extra?: (url: string, choose: (keyId: string) => Promise<void>, busy: boolean) => ReactNode;
}) {
  const [url, setUrl] = useState(savedUrl ?? placeholder);
  const [keyId, setKeyId] = useState(savedKeyId ?? '');
  const [pasted, setPasted] = useState('');
  const [secrets, setSecrets] = useState<SecretLite[] | null>(null);
  const [secretsError, setSecretsError] = useState<unknown>(null);
  const { busy, error, run } = useRun();
  const load = () => listSecrets(companyId).then(setSecrets).catch(setSecretsError);
  useEffect(() => { void load(); }, [companyId]);
  const origin = (v: string) => { try { return new URL(v).origin; } catch { return v.trim(); } };
  const save = async (id: string) => { await onSave(origin(url), id); await load(); setKeyId(id); setPasted(''); };
  return (
    <form style={{ display: 'grid', gap: 10 }} onSubmit={(e) => { e.preventDefault(); void run(async () => save(pasted ? (await createSecret(companyId, secretName(what), pasted, `Used by the Usage Pricing plugin for ${label}.`)).id : keyId)); }}>
      <div className="field"><label htmlFor={`up-${what}-url`}>{label} address</label>
        <input id={`up-${what}-url`} type="text" value={url} placeholder="https://" onChange={(e) => { setUrl(e.target.value); if (savedUrl && origin(e.target.value) !== savedUrl) setKeyId(''); }} />
        <span className="hint">{hint}</span></div>
      <div className="row">
        <div className="field"><label htmlFor={`up-${what}-secret`}>Use a company secret</label>
          <select id={`up-${what}-secret`} value={keyId} onChange={(e) => { setKeyId(e.target.value); setPasted(''); }}>
            <option value="">Choose a secret</option>{(secrets ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select></div>
        <div className="field"><label htmlFor={`up-${what}-paste`}>or paste a key</label>
          <input id={`up-${what}-paste`} type="password" autoComplete="off" value={pasted} onChange={(e) => { setPasted(e.target.value); setKeyId(''); }} /></div>
      </div>
      {secretsError ? <ErrorBox error={secretsError} /> : null}
      {error ? <ErrorBox error={error} /> : null}
      <div className="row"><button type="submit" className="btn" disabled={busy || !url || (!keyId && !pasted)}>{busy ? 'Saving' : 'Save'}</button>{extra?.(origin(url), (id) => save(id), busy)}</div>
    </form>
  );
}

function RouteQuestion({ companyId, route, onChanged }: { companyId: string; route: Route; onChanged: () => void }) {
  const save = usePluginAction('rule.save');
  const remove = usePluginAction('rule.delete');
  const { busy, error, run } = useRun();
  const { rule, catalog } = route;
  // The choice shows at once; the saved rule replaces it when it arrives.
  const [picked, setPicked] = useState<string | null>(null);
  const saved = rule?.treatment === 'billed' || rule?.treatment === 'notional' ? rule.treatment : 'unsure';
  const answer = picked ?? saved;
  useEffect(() => { setPicked(null); }, [saved]);
  const [mode, setMode] = useState<'catalog' | 'manual' | 'blend'>(rule?.priceMode === 'override' ? (route.override?.blend ? 'blend' : 'manual') : 'catalog');
  const [key, setKey] = useState(rule?.priceKey ?? route.model);
  const base = { companyId, provider: route.provider, biller: route.biller, model: route.model };
  const put = (patch: Record<string, unknown>) => run(async () => {
    await save({ ...base, treatment: rule?.treatment ?? 'billed', priceSource: 'omniroute', priceMode: rule?.priceMode ?? 'catalog', priceKey: rule?.priceKey ?? route.model, confirmedFree: rule?.confirmedFree ?? false, ...patch });
    onChanged();
  });
  const choose = (value: string) => { setPicked(value); if (value === 'unsure') void run(async () => { await remove(base); onChanged(); }); else void put({ treatment: value }); };
  const name = `up-bill-${route.provider}-${route.model}`;
  return (
    <fieldset disabled={busy}>
      <legend>Does OmniRoute pay per token for {route.model}?</legend>
      <span className="hint">{count(route.events, 'event')}, provider {route.provider}. Nothing is assumed until you answer.</span>
      {[['billed', 'Yes, pay per token', 'Shown as Billed estimate'], ['notional', 'No, it uses a subscription', 'Shown as API-equivalent'], ['unsure', 'Not sure (leave unpriced)', '']].map(([v, label, h]) => (
        <label className="opt" key={v}><input type="radio" name={name} checked={answer === v} onChange={() => choose(v!)} /><span>{label}{h && <span className="hint"> ({h})</span>}</span></label>
      ))}
      {answer !== 'unsure' && (
        <fieldset>
          <legend>Price to use</legend>
          <label className="opt"><input type="radio" name={`${name}-price`} checked={mode === 'catalog'} onChange={() => { setMode('catalog'); void put({ priceMode: 'catalog' }); }} />{catalog.combo ? "The combo's first model (catalog price)" : 'Catalog price'}</label>
          <label className="opt"><input type="radio" name={`${name}-price`} checked={mode === 'manual'} onChange={() => { setMode('manual'); void put({ priceMode: 'override' }); }} />Manual rate</label>
          <label className="opt"><input type="radio" name={`${name}-price`} checked={mode === 'blend'} onChange={() => { setMode('blend'); void put({ priceMode: 'override' }); }} />Manual blend of models</label>
          {mode === 'catalog' && (
            <>
              <div className="row"><div className="field"><label htmlFor={`${name}-key`}>Catalog model id</label><input id={`${name}-key`} type="text" value={key} onChange={(e) => setKey(e.target.value)} /></div>{key !== (rule?.priceKey ?? route.model) && <Btn onClick={() => void put({ priceKey: key.trim() })}>Use this id</Btn>}</div>
              {!catalog.found ? <Banner tone="warn">The catalog has no model with this id. Test the connection, change the id, or set a manual rate.</Banner>
                : catalog.auto && !catalog.priced ? <Banner tone="warn">This is an automatic combo without a price. Set a manual rate or a blend.</Banner>
                : !catalog.priced ? <Banner tone="warn">The catalog has no price for this model. Set a manual rate.</Banner>
                : <p>Input {rate(catalog.rates!.input)}, cached {rate(catalog.rates!.cacheRead)}, output {rate(catalog.rates!.output)} per 1M tokens.</p>}
              {catalog.combo && catalog.priced && <Banner tone="info">OmniRoute gives only the price of the combo's first model. Fallbacks may cost more or less.</Banner>}
              {catalog.free && <label className="opt"><input type="checkbox" checked={!!rule?.confirmedFree} onChange={(e) => void put({ confirmedFree: e.target.checked })} />This model is free</label>}
            </>
          )}
          {mode !== 'catalog' && (
            <>
              {route.override && <p className="hint">Current manual rate: input {rateInput(route.override.input)}, output {rateInput(route.override.output)} USD per 1M, saved {day(route.override.createdAt)}.</p>}
              <PriceEditor key={mode} companyId={companyId} route={route} rates={route.override ?? catalog.rates} mode={mode} onSaved={onChanged} />
            </>
          )}
        </fieldset>
      )}
      {error ? <ErrorBox error={error} /> : null}
    </fieldset>
  );
}

export function UsagePricingSettings({ context }: PluginPageProps) {
  const companyId = context.companyId;
  return companyId ? <SettingsBody companyId={companyId} /> : <Root label="Usage pricing settings"><p>Open this page inside a company.</p></Root>;
}

function SettingsBody({ companyId }: { companyId: string }) {
  const nav = useHostNavigation();
  const canManage = useCanManage(companyId);
  const query = usePluginData<SetupView>('setup', { companyId });
  const [data, setData] = useState<SetupView | null>(null);
  useEffect(() => { if (query.data) setData(query.data); }, [query.data]);
  const refresh = () => query.refresh();
  const download = usePluginAction('prices.download');
  const test = usePluginAction('omniroute.test');
  const update = usePluginAction('settings.update');
  const saveFee = usePluginAction('fee.save');
  const { busy, error, run } = useRun();
  const omni = useRun();
  const [tested, setTested] = useState<{ models: number; priced: number } | null>(null);
  const [preview, setPreview] = useState(false);
  const [fees, setFees] = useState<Record<string, string>>({});
  const act = (fn: () => Promise<unknown>) => void run(async () => { await fn(); refresh(); });

  if (query.error && !data) return <Root label="Usage pricing settings"><ErrorBox error={query.error} retry={refresh} /></Root>;
  if (!data) return <Root label="Usage pricing settings"><Skeleton rows={8} /></Root>;
  const { status: s, config } = data;
  const save = async (patch: Partial<ConfigInput>) => { await saveConfig(companyId, { ...config, ...patch }); refresh(); };
  const port = window.location.port || '3100';
  const lite = s.sources.litellm;
  const paperclipReady = !!s.paperclip.url && !s.paperclip.problem && !s.paperclip.rejected;
  let n = 2;

  return (
    <Root label="Usage pricing settings">
      <div className="row spread"><h2>Usage pricing setup</h2><a {...nav.linkProps('/usage-pricing')}>Open usage pricing</a></div>
      <p className="muted">Nothing is written to Paperclip until you preview it and press Record. Steps 1 and 2 need no key.</p>
      {!canManage && <Banner tone="info">Read only. An owner or admin of this company can change these settings.</Banner>}
      {error ? <ErrorBox error={error} /> : null}
      <fieldset disabled={!canManage} style={{ border: 0, padding: 0 }}>
        <ol className="steps">
          <Step n={1} title="See subscription usage" done={data.subscriptionRuns > 0}>
            {data.subscriptionRuns > 0
              ? <p>{int(data.subscriptionRuns)} subscription runs found. At API prices: <strong><Money cents={data.subscriptionNotionalCents} /></strong>{data.subscriptionUnpriced > 0 && ` so far; ${int(data.subscriptionUnpriced)} events still need prices`}. <span className="hint">You were not charged this.</span></p>
              : <p>No subscription usage yet. It appears here after an agent on a subscription finishes a run.</p>}
          </Step>
          <Step n={2} title="Get list prices" done={!!lite?.lastSuccess}>
            <p>Download Claude and OpenAI list prices from LiteLLM once a day.</p>
            {lite?.lastSuccess && <p className="hint">{int(lite.models)} models, last updated {day(lite.lastSuccess)}.</p>}
            {lite?.errorMessage && <Banner tone="warn">The last update failed: {lite.errorMessage}</Banner>}
            <div><Btn primary={!lite?.lastSuccess} disabled={busy} onClick={() => act(() => download({ companyId }))}>{busy ? 'Downloading' : lite?.lastSuccess ? 'Download again' : 'Download now'}</Btn></div>
          </Step>
          {data.routes.length > 0 && (
            <>
              <Step n={++n} title="Connect OmniRoute" done={!!s.sources.omniroute?.lastSuccess && !s.omniroute.problem}>
                {s.omniroute.problem === 'address_changed' && <Banner tone="warn">The address changed. Choose the key again.</Banner>}
                <Connection companyId={companyId} what="omniroute" label="OmniRoute" savedUrl={config.omnirouteUrl} savedKeyId={s.omniroute.problem === 'address_changed' ? null : config.omnirouteKeyId} placeholder=""
                  hint="Use https. A normal API key is enough; only the model list is read."
                  onSave={(url, keyId) => save({ omnirouteUrl: url, omnirouteKeyId: keyId, omnirouteKeyOrigin: url })} />
                {config.omnirouteKeyId && !s.omniroute.problem && <div><Btn disabled={omni.busy} onClick={() => void omni.run(async () => { setTested(null); setTested(await test({ companyId }) as { models: number; priced: number }); refresh(); })}>{omni.busy ? 'Testing' : 'Test connection'}</Btn></div>}
                {omni.error ? <ErrorBox error={omni.error} /> : null}
                {tested && <Banner tone="ok">Connected. {int(tested.models)} models, {int(tested.priced)} with a price.
                  <ul style={{ margin: 0, paddingLeft: 18 }}>{data.routes.map((r) => <li key={r.model}>{r.model}: {!r.catalog.found ? 'not in the catalog' : !r.catalog.priced ? 'no price' : r.catalog.combo ? 'priced as its first model' : 'priced'}</li>)}</ul></Banner>}
              </Step>
              <Step n={++n} title="How is each route billed?" done={data.routes.every((r) => r.rule)}>
                {data.routes.map((r) => <RouteQuestion key={`${r.provider}/${r.model}`} companyId={companyId} route={r} onChanged={refresh} />)}
              </Step>
            </>
          )}
          <Step n={++n} title="Record in Paperclip" done={data.manualRecorded}>
            <p>Optional. Without it, costs are shown only in this plugin.</p>
            {s.paperclip.rejected && <Banner tone="error">Paperclip did not accept the key. Choose or create another one.</Banner>}
            <Connection companyId={companyId} what="paperclip" label="Paperclip" savedUrl={config.paperclipUrl} savedKeyId={s.paperclip.problem === 'address_changed' ? null : config.paperclipKeyId} placeholder={`http://127.0.0.1:${port}`}
              hint="This is the address the Paperclip server uses to reach itself, which may differ from the address in your browser."
              onSave={(url, keyId) => save({ paperclipUrl: url, paperclipKeyId: keyId, paperclipKeyOrigin: url })}
              extra={(url, choose, saving) => <Btn disabled={busy || saving || !url} onClick={() => act(async () => choose(await createPaperclipKey(companyId)))}>Create a key for this company</Btn>} />
            <p className="hint">This key can do what you can do in this company. Paperclip cannot limit it to costs only. A new key expires after one year.</p>
            <div className="row"><Btn primary disabled={!paperclipReady} onClick={() => setPreview(true)}>Preview</Btn>{!paperclipReady && <span className="hint">Save an address and a key first.</span>}</div>
            <label className="opt"><input type="checkbox" checked={s.settings.autoRecord} disabled={!data.manualRecorded || busy} onChange={(e) => act(() => update({ companyId, autoRecord: e.target.checked }))} />
              <span>Record new usage automatically<br /><span className="hint">{data.manualRecorded ? 'Checks every 15 minutes.' : 'Available after the first recording by hand.'}</span></span></label>
          </Step>
        </ol>
        <div className="card">
          <h3>Options</h3>
          <label className="opt"><input type="checkbox" checked={s.settings.notionalPaused} onChange={(e) => act(() => update({ companyId, notionalPaused: e.target.checked }))} />Pause API-equivalent recording</label>
          <label className="opt"><input type="checkbox" checked={s.settings.pauseOnBudget} onChange={(e) => act(() => update({ companyId, pauseOnBudget: e.target.checked }))} />Pause API-equivalent recording when a budget or daily cap appears</label>
          <div className="row">
            <label className="row">Wait after a run before recording (minutes) <input type="number" min={0} max={10080} defaultValue={config.settleMinutes} onBlur={(e) => { const v = Number(e.target.value); if (Number.isInteger(v) && v >= 0 && v !== config.settleMinutes) act(() => save({ settleMinutes: v })); }} /></label>
          </div>
          <fieldset>
            <legend>Subscription fees (optional)</legend>
            <span className="hint">What you pay per month, in USD. Used only to compare with the API-equivalent.</span>
            {[['anthropic', 'Claude'], ['openai', 'OpenAI']].map(([provider, label]) => {
              const saved = data.fees.find((f) => f.provider === provider);
              const value = fees[provider!] ?? rateInput(saved?.monthlyCents);
              return (
                <form key={provider} className="row" onSubmit={(e) => { e.preventDefault(); act(() => saveFee({ companyId, provider, monthlyUsd: value })); }}>
                  <label className="row">{label} <input type="text" inputMode="decimal" size={8} value={value} onChange={(e) => setFees({ ...fees, [provider!]: e.target.value })} /></label><button type="submit" className="btn" aria-label={`Save ${label} fee`}>Save</button>
                </form>
              );
            })}
          </fieldset>
          <p className="hint">Saving an address or key needs an instance admin. Uninstalling the plugin does not reverse recorded costs; reverse them first if you want that. A budget added later counts costs already recorded in its window.</p>
        </div>
      </fieldset>
      {preview && <PreviewDialog companyId={companyId} request={{ mode: 'record' }} autoRecord={s.settings.autoRecord} onClose={() => { setPreview(false); refresh(); }} onChanged={refresh} />}
    </Root>
  );
}
