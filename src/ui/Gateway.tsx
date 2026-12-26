// The gateway card: find the gateway from the AI connections, take over or paste its key, and show what got priced.
import { useEffect, useId, useState, type FormEvent } from 'react';
import { usePluginAction } from '@paperclipai/plugin-sdk/ui';
import type { SetupView } from '../views.ts';
import { gatewayAddress } from '../net/address.ts';
import { call } from './api.ts';
import { Billing } from './billing.tsx';
import { connectGateway, disconnectGateway, gatewayError, hostOf, listSecrets, offeredGateways, type Connection, type Secret } from './flows.ts';
import { count, day, int } from './format.ts';
import { Banner, Btn, Card, ErrorBox, LinkBtn, useRun, type Chip } from './kit.tsx';
import { usePageLink } from './links.ts';

const ADDRESS_PROBLEM = {
  empty: 'Enter the gateway address.',
  invalid: 'That is not a web address.',
  path: 'This gateway uses a path. Enter an address without one, or set prices by hand.',
  credentials: 'The address must not contain a user name or password.',
  insecure: 'Use https. Plain http works only for this machine or a private IP address.',
} as const;
const PLAINTEXT = 'This connection is not encrypted. Anyone on the network between Paperclip and the gateway could read the key.';

export const gatewayConfigured = (g: SetupView['gateway']) => !!(g.url || g.keyId);
export const gatewayVisible = (g: SetupView['gateway']) => g.runs > 0 || gatewayConfigured(g);

export function GatewayCard({ companyId, data, canConnect, canChoose, primary, onChanged, onPerModel }: {
  companyId: string; data: SetupView; canConnect: boolean; canChoose: boolean; primary: boolean; onChanged: () => void; onPerModel: () => void;
}) {
  const pageLink = usePageLink();
  const g = data.gateway;
  const sync = data.status.sources.omniroute;
  const connected = gatewayConfigured(g) && !g.problem && !!sync?.lastSuccess;
  const failing = connected && !!sync.errorCode;
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const { busy, error, run, setError } = useRun();
  const testAction = usePluginAction('omniroute.test');
  const forget = usePluginAction('gateway.disconnect');
  const [working, setWorking] = useState(false);
  const form = !connected || editing;
  const host = hostOf(g.url);

  const priced = g.models.filter((m) => m.priced).length;
  const unpriced = g.models.filter((m) => !m.priced && m.kind !== null);
  const autos = unpriced.filter((m) => m.auto);
  const combos = g.models.some((m) => m.priced && m.combo);
  const chip: Chip = failing || (gatewayConfigured(g) && !connected) ? 'Needs attention' : connected ? 'Connected' : 'Optional';
  const unpricedLink = <a {...pageLink('#unpriced')}>Set a price</a>;
  const billing = (connected || priced > 0) && g.models.length > 0 && <Billing companyId={companyId} gateway={g} canChange={canChoose} hasRecorded={data.recording.added.count > 0} onSaved={onChanged} onPerModel={onPerModel} />;

  return (
    <Card id="gateway" title="Gateway usage" chip={chip} busy={working}>
      {!connected && g.runs > 0 && <p>{count(g.runs, 'run')} went through your AI gateway. Paperclip does not know their price. Connect the gateway to read its price list.{priced > 0 && ` ${priced} of ${count(g.models.length, 'model')} already ${priced === 1 ? 'has' : 'have'} a price.`}</p>}
      {gatewayConfigured(g) && !connected && (
        <Banner tone="warn">{g.problem === 'address_changed' ? 'The gateway address changed, so its saved key is not used. Connect again.'
          : sync?.errorCode ? `${gatewayError(sync.errorCode, host)}` : `The gateway ${host} has not been tested yet. Connect again.`}</Banner>
      )}
      {connected && (
        <>
          {failing ? (
            <Banner tone="warn">
              <span>{sync.errorCode === 'omniroute_key_rejected' ? `The gateway stopped accepting the key on ${day(sync.failingSince ?? sync.lastAttempt)}.` : `The last update failed: ${gatewayError(sync.errorCode!, host)}`} Using prices from {day(sync.lastSuccess)}.</span>
              {canConnect && !editing && <div className="actions"><Btn primary={primary} onClick={() => setEditing(true)}>{sync.errorCode === 'omniroute_key_rejected' ? 'Replace key' : 'Connect again'}</Btn></div>}
            </Banner>
          ) : <p>Reading prices from <strong>{host}</strong>. {g.models.length ? `${priced} of ${count(g.models.length, 'model')} your agents used ${priced === 1 && g.models.length === 1 ? 'has' : 'have'} a price. ` : 'No gateway usage yet. '}Updated {day(sync.lastSuccess)}.</p>}
          {g.url?.startsWith('http:') && gatewayAddress(g.url).ok && (gatewayAddress(g.url) as { plaintext: boolean }).plaintext && <p className="hint">{PLAINTEXT}</p>}
        </>
      )}
      {billing}
      {connected && unpriced.length > 0 && (
        <div>
          <p>{unpriced.length === 1 ? 'This model has no price' : `${int(unpriced.length)} models have no price`}: {unpriced.slice(0, 3).map((m) => m.model).join(', ')}{unpriced.length > 3 ? `, and ${unpriced.length - 3} more` : ''}. {unpriced.length === 1 ? 'Its' : 'Their'} usage stays Unpriced. {unpricedLink}</p>
          {autos.map((m) => <p key={m.model} className="hint">{m.model} picks a model for each request, so it has no fixed price.</p>)}
        </div>
      )}
      {combos && <p className="hint">Some of these are combos. OmniRoute gives only the price of a combo's first model, so the real cost may differ.</p>}
      {form && (
        <ConnectForm companyId={companyId} data={data} canConnect={canConnect} primary={primary && !failing} busy={busy} error={error} onDismiss={() => setError(null)}
          onCancel={editing ? () => setEditing(false) : undefined}
          onConnect={(input) => run(async () => {
            setWorking(true);
            try { await connectGateway(call, testAction, companyId, input); setEditing(false); onChanged(); }
            finally { setWorking(false); }
          })} />
      )}
      {gatewayConfigured(g) && canConnect && !editing && (asking ? (
        <div className="disclosure">
          <p>Stop reading this gateway's price list? Prices already read stay in use. A key the plugin saved is deleted.</p>
          {error ? <ErrorBox error={error} /> : null}
          <div className="actions">
            <Btn onClick={() => void run(async () => { await disconnectGateway(call, forget, companyId); setAsking(false); onChanged(); })}>{busy ? 'Disconnecting' : 'Disconnect'}</Btn>
            <Btn onClick={() => setAsking(false)}>Cancel</Btn>
          </div>
        </div>
      ) : <div className="actions">{connected && <LinkBtn onClick={() => setEditing(true)}>Change gateway or key</LinkBtn>}<LinkBtn expanded={false} onClick={() => setAsking(true)}>Disconnect</LinkBtn></div>)}
      {!connected && <p className="note">If you skip this: gateway usage stays Unpriced unless its model is on the public price list.</p>}
    </Card>
  );
}

function ConnectForm({ companyId, data, canConnect, primary, busy, error, onDismiss, onConnect, onCancel }: {
  companyId: string; data: SetupView; canConnect: boolean; primary: boolean; busy: boolean; error: unknown; onDismiss: () => void;
  onConnect: (input: { origin: string; secretId?: string; pastedKey?: string }) => unknown; onCancel?: () => void;
}) {
  const id = useId();
  const [found, setFound] = useState<Connection[] | null>(null);
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [other, setOther] = useState(false);
  const [address, setAddress] = useState(data.gateway.url ?? '');
  const [key, setKey] = useState('');
  const [useSecret, setUseSecret] = useState(false);
  const [secretId, setSecretId] = useState('');
  const [invalid, setInvalid] = useState('');
  useEffect(() => {
    let live = true;
    void Promise.all([
      call<{ connections?: Connection[] }>('GET', `/companies/${encodeURIComponent(companyId)}/ai-connections`).then((r) => r.connections ?? []).catch(() => [] as Connection[]),
      listSecrets(call, companyId).catch(() => [] as Secret[]),
    ]).then(([connections, list]) => { if (live) { setSecrets(list); setFound(offeredGateways(connections, data.gateway.connectionIds)); } });
    return () => { live = false; };
  }, [companyId]);
  if (!found) return <p className="hint" role="status">Looking for your gateway…</p>;

  const connection = other ? null : found.find((c) => c.id === picked) ?? found[0] ?? null;
  const target = connection ? gatewayAddress(connection.routing!.baseUrl!) : null;
  const shared = connection?.ownership === 'shared' ? secrets.find((s) => s.name === `ai-${connection.grantId}`) : undefined;
  const reuse = !!shared && !!target?.ok;
  const typeAddress = !connection || !target!.ok;
  const typed = gatewayAddress(address);
  const origin = typeAddress ? (typed.ok ? typed.origin : null) : (target as { origin: string }).origin;
  const plaintext = typeAddress ? typed.ok && typed.plaintext : !!target?.ok && target.plaintext;
  const picking = !reuse && useSecret;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    onDismiss();
    if (!origin) return setInvalid(ADDRESS_PROBLEM[typed.ok ? 'invalid' : typed.problem]);
    if (!reuse && !(picking ? secretId : key.trim())) return setInvalid(picking ? 'Choose a secret.' : 'Enter a gateway key.');
    setInvalid('');
    void onConnect(reuse ? { origin, secretId: shared!.id } : picking ? { origin, secretId } : { origin, pastedKey: key.trim() });
  };

  return (
    <form className="disclosure" onSubmit={submit} noValidate>
      <fieldset disabled={!canConnect || busy} style={{ border: 0, padding: 0 }}>
        {found.length > 1 && !other && (
          <fieldset>
            <legend>Which gateway do your agents use?</legend>
            {found.map((c) => <label className="opt" key={c.id}><input type="radio" name={`${id}-gw`} checked={connection?.id === c.id} onChange={() => { setPicked(c.id); setInvalid(''); }} /><span>{c.name} <span className="hint">at {hostOf(c.routing!.baseUrl!)}{data.gateway.connectionIds[0] === c.id ? ', used on recent runs' : ''}</span></span></label>)}
          </fieldset>
        )}
        {connection && found.length === 1 && <p>Found: <strong>"{connection.name}"</strong> at {hostOf(connection.routing!.baseUrl!)}</p>}
        {connection && !target!.ok && <p>{ADDRESS_PROBLEM[(target as { problem: keyof typeof ADDRESS_PROBLEM }).problem]}</p>}
        {!connection && !other && <p>We could not find the gateway's address.</p>}
        {connection && target!.ok && !shared && <p>{connection.ownership === 'personal'
          ? 'Its key belongs to a personal connection, so the plugin cannot use it. Paste a gateway key once; it is saved as a company secret.'
          : 'Its saved key could not be found. Paste a gateway key once; it is saved as a company secret.'}</p>}
        {typeAddress && (
          <div className="field"><label htmlFor={`${id}-url`}>Gateway address</label>
            <input id={`${id}-url`} type="text" inputMode="url" autoComplete="off" aria-describedby={`${id}-url-hint`} value={address} onChange={(e) => { setAddress(e.target.value); setInvalid(''); }} />
            <span className="hint" id={`${id}-url-hint`}>The address of your OmniRoute server, for example https://gateway.example.com</span></div>
        )}
        {!reuse && (picking ? (
          <div className="field"><label htmlFor={`${id}-secret`}>Saved secret with the gateway key</label>
            <select id={`${id}-secret`} value={secretId} onChange={(e) => { setSecretId(e.target.value); setInvalid(''); }}><option value="">Choose a secret</option>{secrets.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>
        ) : (
          <div className="field"><label htmlFor={`${id}-key`}>Gateway key</label>
            <input id={`${id}-key`} type="password" autoComplete="off" aria-describedby={`${id}-key-hint`} value={key} onChange={(e) => { setKey(e.target.value); setInvalid(''); }} />
            <span className="hint" id={`${id}-key-hint`}>A normal API key from OmniRoute. An admin key is not needed.</span></div>
        ))}
        {plaintext && <p className="hint">{PLAINTEXT}</p>}
        {invalid && <Banner tone="error">{invalid}</Banner>}
        {error ? <ErrorBox error={error} /> : null}
        <div className="actions">
          <button type="submit" className={`btn${primary ? ' primary' : ''}`}>{busy ? 'Connecting…' : 'Connect gateway'}</button>
          {connection && <LinkBtn onClick={() => { setOther(true); setInvalid(''); }}>Use a different one</LinkBtn>}
          {other && found.length > 0 && <LinkBtn onClick={() => { setOther(false); setUseSecret(false); }}>Use the connection found</LinkBtn>}
          {!reuse && secrets.length > 0 && <LinkBtn onClick={() => setUseSecret(!useSecret)}>{useSecret ? 'Paste a key instead' : 'Use a saved secret instead'}</LinkBtn>}
          {onCancel && <LinkBtn onClick={onCancel}>Cancel</LinkBtn>}
        </div>
        {reuse && <p className="hint">Uses the key already saved for this connection, only to read the list of models and prices.</p>}
      </fieldset>
      <p className="sr" role="status">{busy ? 'Connecting to the gateway' : ''}</p>
    </form>
  );
}
