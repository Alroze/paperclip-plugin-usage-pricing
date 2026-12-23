// "Add costs to Paperclip": one button that creates the access key, then preview, automatic adding, renew and turn off.
import { useEffect, useId, useState, type FormEvent } from 'react';
import { usePluginAction } from '@paperclipai/plugin-sdk/ui';
import type { SetupView } from '../views.ts';
import { call } from './api.ts';
import { createAccess, pageHint, renewAccess, testAddress, turnOff, type KeyContext, type KeyResult } from './flows.ts';
import { count, day, int } from './format.ts';
import { PreviewDialog, type PreviewRequest } from './Preview.tsx';
import { Banner, Btn, Card, ErrorBox, LinkBtn, Money, useRun, type Chip } from './kit.tsx';
import type { Rights } from './hooks.ts';
import type { ConnectResult } from '../actions.ts';

const SOON_MS = 30 * 86_400_000;
export const UNREACHABLE = 'The key is saved, but the plugin cannot reach Paperclip from the server.';
export const ADDRESS_HINT = 'The address the Paperclip server uses to reach itself, usually http://127.0.0.1 and a port. This can differ from the address in your browser.';

export function keyState(data: SetupView, now = Date.now()) {
  const r = data.recording;
  const rejected = !!r.keyId && (r.rejected || data.status.budgets.errorCode === 'paperclip_key_rejected' || r.problem === 'address_changed');
  const expires = r.key?.expiresAt ? Date.parse(r.key.expiresAt) : null;
  return { setUp: !!r.keyId, rejected, unreachable: !!r.keyId && !r.problem && !r.address, expired: expires !== null && expires <= now, expiring: expires !== null && expires - now < SOON_MS };
}

export function AddressField({ label = 'Paperclip address', initial, busy, button = 'Test and save', onSave }: { label?: string; initial: string; busy: boolean; button?: string; onSave: (url: string) => void }) {
  const [url, setUrl] = useState(initial);
  const id = useId();
  return (
    <form className="disclosure" onSubmit={(e: FormEvent) => { e.preventDefault(); if (url.trim()) onSave(url); }}>
      <div className="field"><label htmlFor={id}>{label}</label>
        <input id={id} type="text" inputMode="url" placeholder="http://127.0.0.1:3100" aria-describedby={`${id}-hint`} value={url} onChange={(e) => setUrl(e.target.value)} />
        <span className="hint" id={`${id}-hint`}>{ADDRESS_HINT}</span></div>
      <div className="actions"><button type="submit" className="btn" disabled={busy || !url.trim()}>{busy ? 'Testing…' : button}</button></div>
    </form>
  );
}

export function RecordingCard({ companyId, data, rights, primary, onChanged }: { companyId: string; data: SetupView; rights: Rights; primary: boolean; onChanged: () => void }) {
  const r = data.recording;
  const state = keyState(data);
  const connect = usePluginAction('paperclip.connect') as unknown as (p: Record<string, unknown>) => Promise<ConnectResult>;
  const disconnect = usePluginAction('paperclip.disconnect');
  const update = usePluginAction('settings.update');
  const { busy, error, run, setError } = useRun();
  const [step, setStep] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewRequest | null>(null);
  const [asking, setAsking] = useState(false);
  const [help, setHelp] = useState(false);
  const helpId = useId();
  const canSetUp = rights.instanceAdmin && rights.companyAdmin;
  const canManage = rights.companyAdmin;
  useEffect(() => { setNotice(null); }, [companyId]);

  const context = async (): Promise<KeyContext> => ({ call, connect, companyId, userName: rights.userName, page: await pageHint(call, window.location), onStep: (s) => setStep(s) });
  const keyFlow = (fn: (x: KeyContext) => Promise<KeyResult>, thenPreview: boolean) => run(async () => {
    setNotice(null);
    setStep('Creating key');
    try {
      const result = await fn(await context());
      setNotice(result.warning ?? (result.status === 'untested' ? `The key is saved, but the test did not finish${result.detail ? ` (${result.detail})` : ''}. Try again in a moment.` : null));
      if (thenPreview && result.status === 'ok') setPreview({ mode: 'record' });
    } finally { setStep(null); onChanged(); }
  });
  const create = () => keyFlow(createAccess, true);
  const renew = () => keyFlow((x) => renewAccess(x, r.key), false);
  const saveAddress = (url: string) => void run(async () => { await testAddress(call, connect, companyId, url); onChanged(); setPreview({ mode: 'record' }); });
  // Retried with what this page knows about the server, for systems on which the worker cannot find it alone.
  const retryAddress = () => void run(async () => {
    const result = await connect({ companyId, ...await pageHint(call, window.location) });
    if (result.status === 'no_address') throw new Error('[unreachable] Still no answer. Enter the address below.');
    onChanged();
  });
  useEffect(() => {
    if (!state.unreachable || !canSetUp) return;
    void pageHint(call, window.location).then((hint) => connect({ companyId, ...hint })).then((x) => { if (x.status === 'ok') onChanged(); }).catch(() => {});
  }, [state.unreachable, canSetUp]);

  const chip: Chip = !state.setUp ? 'Optional' : state.rejected || state.unreachable || state.expiring ? 'Needs attention' : 'Connected';
  const working = step ? `${step}…` : null;

  return (
    <Card id="recording" title="Add costs to Paperclip" chip={chip} busy={!!step}>
      <p>Put these amounts into Paperclip's own cost totals, so the Costs page and dashboard show them too.</p>
      {error ? <ErrorBox error={error} /> : null}
      {notice && <Banner tone="warn">{notice}</Banner>}

      {!state.setUp && (
        <>
          <div className="actions">
            <Btn primary={primary} disabled={!canSetUp || busy} onClick={() => void create()}>{working ?? (error ? 'Try again' : 'Create access key and preview')}</Btn>
          </div>
          <p className="hint">Creates a Paperclip key and saves it as a company secret. You do not need to copy anything. You see a preview before anything is written. <LinkBtn expanded={help} onClick={() => setHelp(!help)}>What can it do?</LinkBtn></p>
        </>
      )}

      {state.setUp && state.rejected && (
        <Banner tone="error">
          <span>{r.problem === 'address_changed' ? 'The Paperclip address changed, so the saved key is not used.' : 'Paperclip no longer accepts the access key. It may have expired or been revoked.'} Adding costs is paused; nothing is lost.</span>
          {canSetUp && <div className="actions"><Btn primary={primary} disabled={busy} onClick={() => void renew()}>{working ?? 'Create a new key'}</Btn></div>}
        </Banner>
      )}
      {state.setUp && !state.rejected && state.unreachable && (
        <>
          <Banner tone="warn">{UNREACHABLE}</Banner>
          {canSetUp ? <AddressField initial={data.config.paperclipUrl ?? ''} busy={busy} onSave={saveAddress} /> : <p>Ask an instance admin to open this page.</p>}
          {canSetUp && <div className="actions"><LinkBtn disabled={busy} onClick={retryAddress}>Try to find it again</LinkBtn></div>}
        </>
      )}
      {state.setUp && !state.rejected && !state.unreachable && (
        <>
          {state.expiring && r.key?.expiresAt && (
            <Banner tone="warn">
              <span>{state.expired ? `The access key expired on ${day(r.key.expiresAt)}.` : `The access key expires on ${day(r.key.expiresAt)}.`} After that, new costs are no longer added.</span>
              {canSetUp && <div className="actions"><Btn primary={primary} disabled={busy} onClick={() => void renew()}>{working ?? 'Renew key'}</Btn></div>}
            </Banner>
          )}
          {!data.status.budgets.ok && <Banner tone="error">Could not check budgets ({data.status.budgets.errorCode}). Adding costs is on hold until the check works.</Banner>}
          {data.status.budgets.any && <Banner tone="warn">A budget or daily cap is set. Paperclip counts added costs toward it, including API-equivalent ones, and can pause agents.</Banner>}
          {r.added.count === 0 ? <p>Ready. Nothing has been added yet.</p>
            : <p>{count(r.added.count, 'cost')} added, <strong><Money cents={r.added.cents} /></strong>.{r.added.lastAt && ` Last added ${day(r.added.lastAt)}.`}{r.pending === 0 && ' Everything that has a price is already added.'}</p>}
          {r.held > 0 && data.status.settings.autoRecord && <Banner tone="info">{count(r.held, 'gateway cost')} {r.held === 1 ? 'waits' : 'wait'} until you confirm how the gateway is billed. Preview and add them, or use Change in the gateway card.</Banner>}
          {canManage && (
            <div className="actions"><Btn primary={primary && !state.expiring} disabled={busy} onClick={() => { setError(null); setPreview({ mode: 'record' }); }}>{r.added.count === 0 ? 'Preview costs' : 'Preview new costs'}</Btn></div>
          )}
          {r.added.count > 0 && (
            <label className="opt"><input type="checkbox" role="switch" checked={data.status.settings.autoRecord} disabled={!canManage || busy || (!r.manualRecorded && !data.status.settings.autoRecord)}
              onChange={(e) => void run(async () => { await update({ companyId, autoRecord: e.target.checked }); onChanged(); })} />
              <span>Add new costs automatically<br /><span className="hint">Checks every 15 minutes and waits until a run has settled. You can turn it off or reverse costs at any time.</span></span></label>
          )}
        </>
      )}

      {state.setUp && (
        <>
          <p className="hint">
            {r.key ? `Access key created by ${r.key.createdByName ?? 'an instance admin'}${r.key.expiresAt ? `, expires ${day(r.key.expiresAt)}` : ''}.` : 'Access key saved as a company secret. The plugin does not know when it expires.'}{' '}
            {canSetUp && <><LinkBtn disabled={busy} onClick={() => void renew()}>Renew</LinkBtn>{' · '}<LinkBtn disabled={busy} expanded={asking} onClick={() => setAsking(!asking)}>Turn off</LinkBtn>{' · '}</>}
            <LinkBtn expanded={help} onClick={() => setHelp(!help)}>What can it do?</LinkBtn>
          </p>
          {working && !state.rejected && !state.expiring && <p className="hint" role="status">{working}</p>}
          {asking && (
            <div className="disclosure">
              <p>Stop adding costs and revoke the key? Costs already added stay in Paperclip. To remove them, reverse them first.</p>
              <div className="actions">
                {r.added.count > 0 && !state.rejected && !state.unreachable && <Btn onClick={() => { setAsking(false); setPreview({ mode: 'reverse' }); }}>Reverse costs first</Btn>}
                <Btn disabled={busy} onClick={() => void run(async () => { const x = await turnOff(call, disconnect, companyId, r.key); setAsking(false); setNotice(x.warning ?? null); onChanged(); })}>{busy ? 'Turning off' : 'Turn off'}</Btn>
                <Btn onClick={() => setAsking(false)}>Cancel</Btn>
              </div>
            </div>
          )}
        </>
      )}
      {help && <p className="hint" id={helpId}>The key lets this plugin act as you, in this company only. Paperclip has no "costs only" key, so it could do anything you can do here. The plugin uses it for two things: reading budgets and correcting $0 costs. It expires after one year, and you can revoke it here at any time.</p>}
      <p className="sr" role="status">{working ?? ''}</p>
      {!state.setUp && <p className="note">If you skip this: costs are shown only in this plugin.</p>}
      {preview && <PreviewDialog companyId={companyId} request={preview} autoRecord={data.status.settings.autoRecord} onClose={() => { setPreview(null); onChanged(); }} onChanged={onChanged} />}
    </Card>
  );
}
