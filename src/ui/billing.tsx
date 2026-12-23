// How gateway usage is counted: one sentence with a default, and Change.
import { useId, useState } from 'react';
import { usePluginAction } from '@paperclipai/plugin-sdk/ui';
import type { SetupView } from '../views.ts';
import { isAssumed } from '../pricing/types.ts';
import { count } from './format.ts';
import { Btn, ErrorBox, LinkBtn, useRun } from './kit.tsx';

type Gateway = SetupView['gateway'];

export function billingSentence(gateway: Pick<Gateway, 'models' | 'billing' | 'confirmed'>): { lead: string; rest: string } {
  if (gateway.billing === 'ignore') return { lead: 'Not priced.', rest: 'You chose not to price gateway usage. It stays Unpriced.' };
  const of = (kind: 'billed' | 'notional') => gateway.models.filter((m) => m.kind === kind);
  const billed = of('billed'), notional = of('notional');
  const assumed = !gateway.confirmed && gateway.models.some((m) => m.kind && isAssumed(m.basis));
  if (billed.length && notional.length) return { lead: `Counted as: pay per token for ${count(billed.length, 'model')}, subscription for ${count(notional.length, 'model')}${assumed ? ' (assumed)' : ''}.`, rest: 'Pay per token is shown as Billed estimate. Subscription is shown as API-equivalent: what it would have cost, not what you paid.' };
  if (notional.length) {
    const fromName = notional.every((m) => m.basis === 'prefix');
    return { lead: `Counted as: subscription${fromName ? ' (from the model name)' : ''}.`, rest: `${fromName ? 'These models run on a subscription account in OmniRoute, so the amount' : 'The amount'} is shown as API-equivalent: what it would have cost, not what you paid.` };
  }
  return { lead: `Counted as: pay per token${assumed ? ' (assumed)' : ''}.`, rest: assumed ? 'Paperclip records this usage as pay per use, so it is shown as Billed estimate.' : 'It is shown as Billed estimate.' };
}

const CHOICES: ['billed' | 'notional' | 'ignore', string, string][] = [
  ['billed', 'Per token.', 'You get a bill based on usage. Shown as Billed estimate.'],
  ['notional', 'A flat subscription, such as Claude Max or ChatGPT.', 'Shown as API-equivalent, not as money spent.'],
  ['ignore', 'Do not price this usage.', 'It stays Unpriced.'],
];

export function Billing({ companyId, gateway, canChange, hasRecorded, onSaved, onPerModel }: {
  companyId: string; gateway: Gateway; canChange: boolean; hasRecorded: boolean; onSaved: () => void; onPerModel: () => void;
}) {
  const save = usePluginAction('gateway.billing');
  const [open, setOpen] = useState(false);
  const current = gateway.billing ?? (gateway.models.filter((m) => m.kind === 'notional').length > gateway.models.length / 2 ? 'notional' : 'billed');
  const [choice, setChoice] = useState<'billed' | 'notional' | 'ignore'>(current);
  const { busy, error, run } = useRun();
  const id = useId();
  const { lead, rest } = billingSentence(gateway);
  const perModel = gateway.models.some((m) => m.rule);
  return (
    <div className="disclosure">
      <p><strong>{lead}</strong> {rest}{perModel && ' Some models have their own setting.'} {canChange && !open && <LinkBtn expanded={false} onClick={() => { setChoice(current); setOpen(true); }} label="Change how gateway usage is counted">Change</LinkBtn>}</p>
      {open && (
        <fieldset disabled={busy}>
          <legend>How do you pay for the models behind this gateway?</legend>
          {CHOICES.map(([value, label, hint]) => (
            <label className="opt" key={value}><input type="radio" name={id} checked={choice === value} onChange={() => setChoice(value)} /><span>{label} <span className="hint">{hint}</span></span></label>
          ))}
          <p className="hint">This only changes the label and which total the amount goes into. The amount is the same.{hasRecorded && ' Costs already added to Paperclip keep their label. Reverse and add them again to change it.'}</p>
          {error ? <ErrorBox error={error} /> : null}
          <div className="actions">
            <Btn onClick={() => void run(async () => { await save({ companyId, billing: choice }); setOpen(false); onSaved(); })}>{busy ? 'Saving' : 'Save'}</Btn>
            <Btn onClick={() => setOpen(false)}>Cancel</Btn>
            <span className="hint">Different for some models? <LinkBtn onClick={onPerModel}>Set it per model</LinkBtn></span>
          </div>
        </fieldset>
      )}
    </div>
  );
}
