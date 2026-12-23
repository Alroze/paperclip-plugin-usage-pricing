// Everything the defaults already cover, each with what it does.
import { useEffect, useId, useState, type ReactNode } from 'react';
import { usePluginAction } from '@paperclipai/plugin-sdk/ui';
import type { GatewayModel, SetupView } from '../views.ts';
import { call } from './api.ts';
import { listSecrets, mergeConfig, testAddress, type Secret } from './flows.ts';
import { KIND, REASON, SOURCE, day, int, rate, rateInput } from './format.ts';
import { useFees, type Rights } from './hooks.ts';
import { Banner, Btn, ErrorBox, LinkBtn, Modal, useRun } from './kit.tsx';
import { AddressField } from './Recording.tsx';
import type { ConnectResult } from '../actions.ts';

const Item = ({ title, children }: { title: string; children: ReactNode }) => <div className="item"><h4>{title}</h4>{children}</div>;
const Toggle = ({ label, hint, checked, disabled, onChange }: { label: string; hint: string; checked: boolean; disabled: boolean; onChange: (v: boolean) => void }) => {
  const id = useId();
  return <label className="opt"><input type="checkbox" role="switch" aria-describedby={id} aria-label={label} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /><span>{label}<br /><span className="hint" id={id}>{hint}</span></span></label>;
};
const countedAs = (m: GatewayModel) => (m.rule?.treatment === 'ignore' || m.basis === 'gateway' && m.kind === null ? 'Not priced' : m.kind ? KIND[m.kind] : 'Not priced');

/** One model's own setting, for gateways where models are billed differently. */
function ModelDialog({ companyId, model, onClose }: { companyId: string; model: GatewayModel; onClose: (changed: boolean) => void }) {
  const save = usePluginAction('rule.save');
  const remove = usePluginAction('rule.delete');
  const [treatment, setTreatment] = useState<string>(model.rule?.treatment ?? 'follow');
  const [key, setKey] = useState(model.rule?.priceKey ?? model.model);
  const [free, setFree] = useState(!!model.rule?.confirmedFree);
  const { busy, error, run } = useRun();
  const id = useId();
  const base = { companyId, provider: model.provider, biller: model.biller, model: model.model };
  return (
    <Modal title={model.model} onClose={() => onClose(false)}>
      <fieldset>
        <legend>Counted as</legend>
        {[['follow', 'Same as the gateway'], ['billed', 'Billed estimate: paid per token'], ['notional', 'API-equivalent: covered by a subscription'], ['ignore', 'Do not price this model']].map(([v, label]) => (
          <label className="opt" key={v}><input type="radio" name={id} checked={treatment === v} onChange={() => setTreatment(v!)} />{label}</label>
        ))}
      </fieldset>
      {treatment !== 'follow' && treatment !== 'ignore' && (
        <>
          <div className="field"><label htmlFor={`${id}-key`}>Price list model id</label><input id={`${id}-key`} type="text" value={key} onChange={(e) => setKey(e.target.value)} />
            <span className="hint">Change this if the price list knows the model by another name. To type your own price, use the Prices tab on the Usage pricing page.</span></div>
          <label className="opt"><input type="checkbox" checked={free} onChange={(e) => setFree(e.target.checked)} />This model is free (allow a price of 0)</label>
        </>
      )}
      {error ? <ErrorBox error={error} /> : null}
      <div className="actions">
        <Btn primary disabled={busy || !key.trim()} onClick={() => void run(async () => {
          if (treatment === 'follow') await remove(base);
          else await save({ ...base, treatment, priceSource: model.rule?.priceSource ?? 'omniroute', priceMode: model.rule?.priceMode ?? 'catalog', priceKey: key.trim(), confirmedFree: free });
          onClose(true);
        })}>{busy ? 'Saving' : 'Save'}</Btn>
        <Btn onClick={() => onClose(false)}>Cancel</Btn>
      </div>
    </Modal>
  );
}

export function Advanced({ companyId, data, rights, open, onToggle, onChanged }: { companyId: string; data: SetupView; rights: Rights; open: boolean; onToggle: (open: boolean) => void; onChanged: () => void }) {
  const update = usePluginAction('settings.update');
  const saveFee = usePluginAction('fee.save');
  const connect = usePluginAction('paperclip.connect') as unknown as (p: Record<string, unknown>) => Promise<ConnectResult>;
  const { busy, error, run } = useRun();
  const { paperclip: known } = useFees(companyId, data.fees);
  const [fees, setFees] = useState<Record<string, string>>({});
  const [model, setModel] = useState<GatewayModel | null>(null);
  const [changingAddress, setChangingAddress] = useState(false);
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const settings = data.status.settings;
  const can = rights.companyAdmin, canConfig = rights.companyAdmin && rights.instanceAdmin;
  const [settle, setSettle] = useState(String(data.config.settleMinutes));
  useEffect(() => { setSettle(String(data.config.settleMinutes)); }, [data.config.settleMinutes]);
  useEffect(() => { if (open) listSecrets(call, companyId).then(setSecrets).catch(() => {}); }, [open, companyId, data.recording.keyId, data.gateway.keyId]);
  const act = (fn: () => Promise<unknown>) => void run(async () => { await fn(); onChanged(); });
  const patch = (p: Record<string, unknown>) => act(() => update({ companyId, ...p }));
  const secretName = (id: string | null) => {
    if (!id) return null;
    const name = secrets.find((s) => s.id === id)?.name;
    return !name ? 'a company secret' : name.startsWith('ai-') ? 'the AI connection\'s saved key' : `the secret "${name}"`;
  };
  const providers = [['anthropic', 'Claude'], ['openai', 'OpenAI']] as const;
  const settleValue = Number(settle);

  return (
    <details className="advanced" id="advanced" open={open} onToggle={(e) => onToggle((e.target as HTMLDetailsElement).open)}>
      <summary>Advanced</summary>
      {open && (
        <div>
          <p className="hint">The defaults work for most companies.</p>
          {error ? <ErrorBox error={error} /> : null}
          <Item title="Public price list">
            <Toggle label="Download public prices" checked={settings.litellmEnabled} disabled={!can || busy} onChange={(v) => patch({ litellmEnabled: v })}
              hint="Downloads public Claude and OpenAI prices from LiteLLM once a day. No company data is sent. If off, runs that do not report their own cost stay Unpriced." />
          </Item>
          {data.gateway.models.length > 0 && (
            <Item title="Billing per model">
              <p className="hint">Every gateway model follows the gateway's setting unless you change it here.</p>
              <div className="scroll" tabIndex={0}><table className="stack">
                <thead><tr><th scope="col">Model</th><th scope="col">Counted as</th><th scope="col">Price in use (USD per 1M tokens)</th><th scope="col"><span className="sr">Actions</span></th></tr></thead>
                <tbody>{data.gateway.models.map((m) => (
                  <tr key={`${m.provider}/${m.model}`}><th scope="row" className="mono">{m.model}</th><td>{countedAs(m)}{m.rule ? ' (own setting)' : ''}</td>
                    <td>{m.priced && m.rates ? `${rate(m.rates.input)} in, ${rate(m.rates.output)} out, ${SOURCE[m.source!]}` : m.reason ? REASON[m.reason] : 'None'}</td>
                    <td>{can && <Btn label={`Change ${m.model}`} onClick={() => setModel(m)}>Change</Btn>}</td></tr>
                ))}</tbody>
              </table></div>
            </Item>
          )}
          <Item title="Wait after a run">
            <form className="actions" onSubmit={(e) => { e.preventDefault(); act(() => mergeConfig(call, companyId, { settleMinutes: settleValue })); }}>
              <label className="row">Minutes <input type="number" min={0} max={10080} value={settle} disabled={!canConfig} onChange={(e) => setSettle(e.target.value)} /></label>
              <button type="submit" className="btn" aria-label="Save wait time" disabled={!canConfig || busy || !settle || !Number.isInteger(settleValue) || settleValue < 0 || settleValue > 10080 || settleValue === data.config.settleMinutes}>Save</button>
            </form>
            <p className="hint">60 by default. Late usage cannot be added to a run after its cost is recorded, so the plugin waits. Shorter waits risk incomplete costs.{!canConfig && ' Only an instance admin can change this.'}</p>
          </Item>
          <Item title="Limits on adding">
            <Toggle label="Never add API-equivalent amounts" checked={settings.notionalPaused} disabled={!can || busy} onChange={(v) => patch({ notionalPaused: v })}
              hint="Keeps amounts you were not charged out of Paperclip's totals. They stay visible in this plugin." />
            <Toggle label="Stop when a budget appears" checked={settings.pauseOnBudget} disabled={!can || busy} onChange={(v) => patch({ pauseOnBudget: v })}
              hint="Paperclip counts these amounts toward budgets, which can pause agents. If on, adding API-equivalent amounts stops when a budget or daily cap is found." />
          </Item>
          <Item title="Subscription fees">
            <p className="hint">Used only to compare your fee with the API-equivalent. Taken from Paperclip where it has a USD price.</p>
            {providers.map(([provider, label]) => {
              if (known[provider]) return <p key={provider}>{label}: ${rateInput(known[provider])} a month <span className="hint">from Paperclip</span></p>;
              const saved = data.fees.find((f) => f.provider === provider);
              const value = fees[provider] ?? rateInput(saved?.monthlyCents);
              return (
                <form key={provider} className="actions" onSubmit={(e) => { e.preventDefault(); act(() => saveFee({ companyId, provider, monthlyUsd: value })); }}>
                  <label className="row">{label}, USD a month <input type="text" inputMode="decimal" size={8} value={value} disabled={!can} onChange={(e) => setFees({ ...fees, [provider]: e.target.value })} /></label>
                  <button type="submit" className="btn" disabled={!can || busy} aria-label={`Save ${label} fee`}>Save</button>
                </form>
              );
            })}
          </Item>
          <Item title="Connections">
            <p className="hint">The addresses the plugin uses from the server. Keys are company secrets; their values are never shown.</p>
            <p>Paperclip: <span className="mono">{data.recording.address ?? data.config.paperclipUrl ?? (data.recording.keyId ? 'not found' : 'found automatically when you create the key')}</span>
              {data.recording.keyId && <>, key in {secretName(data.recording.keyId)}</>} {canConfig && data.recording.keyId && <LinkBtn expanded={changingAddress} onClick={() => setChangingAddress(!changingAddress)} label="Change the Paperclip address">Change</LinkBtn>}</p>
            {changingAddress && (
              <>
                <AddressField initial={data.config.paperclipUrl ?? data.recording.address ?? ''} busy={busy} onSave={(url) => act(async () => { await testAddress(call, connect, companyId, url); setChangingAddress(false); })} />
                {data.config.paperclipUrl && <div className="actions"><LinkBtn onClick={() => act(async () => { await mergeConfig(call, companyId, { paperclipUrl: undefined, paperclipKeyOrigin: undefined }); setChangingAddress(false); })}>Find the address automatically again</LinkBtn></div>}
                <Banner tone="info">A saved address on this machine is used only when the plugin cannot find the server itself.</Banner>
              </>
            )}
            <p>Gateway: <span className="mono">{data.gateway.url ?? 'not connected'}</span>{data.gateway.keyId && <>, key in {secretName(data.gateway.keyId)}</>}
              {data.gateway.url && <> <a href="#gateway" onClick={(e) => { e.preventDefault(); document.getElementById('gateway')?.focus(); }}>Change in the gateway card</a></>}</p>
            {data.status.sources.litellm?.lastSuccess && <p className="hint">Public price list: {int(data.status.sources.litellm.models)} models, updated {day(data.status.sources.litellm.lastSuccess)}.</p>}
          </Item>
          <p className="hint">Uninstalling the plugin does not reverse added costs; reverse them first if you want that. A budget added later counts costs already added in its window.</p>
          {model && <ModelDialog companyId={companyId} model={model} onClose={(changed) => { setModel(null); if (changed) onChanged(); }} />}
        </div>
      )}
    </details>
  );
}
