// Data the pages read with the signed-in person's own session, and who that person is here.
import { useEffect, useState } from 'react';
import { usePluginAction } from '@paperclipai/plugin-sdk/ui';
import { call } from './api.ts';
import { paperclipFees, type SubscriptionReport } from './flows.ts';
import type { Fee } from '../store/db.ts';

export interface Rights { loading: boolean; instanceAdmin: boolean; companyAdmin: boolean; userName: string | null; error: unknown }
export function useRights(companyId: string): Rights {
  const whoami = usePluginAction('whoami');
  const [rights, setRights] = useState<Rights>({ loading: true, instanceAdmin: false, companyAdmin: false, userName: null, error: null });
  useEffect(() => {
    let live = true;
    void Promise.all([
      call<{ isInstanceAdmin?: boolean; source?: string; user?: { name?: string | null } | null }>('GET', '/cli-auth/me'),
      whoami({ companyId }) as Promise<{ canManage?: boolean }>,
    ]).then(([me, who]) => {
      if (live) setRights({ loading: false, instanceAdmin: !!me.isInstanceAdmin || me.source === 'local_implicit', companyAdmin: !!who.canManage, userName: me.user?.name ?? null, error: null });
    }).catch((error) => { if (live) setRights((r) => ({ ...r, loading: false, error })); });
    return () => { live = false; };
  }, [companyId]);
  return rights;
}

export interface FeeLine { provider: string; monthlyCents: string; fromPaperclip: boolean }
/** Paperclip's own subscription prices first; a typed fee only where Paperclip has none. */
export function useFees(companyId: string, typed: Fee[] | undefined): { fees: FeeLine[]; paperclip: Record<string, string> } {
  const [paperclip, setPaperclip] = useState<Record<string, string>>({});
  useEffect(() => {
    let live = true;
    call<SubscriptionReport>('GET', `/companies/${encodeURIComponent(companyId)}/costs/subscriptions`)
      .then((r) => { if (live) setPaperclip(paperclipFees(r)); }).catch(() => {});
    return () => { live = false; };
  }, [companyId]);
  const own = (typed ?? []).filter((f) => !paperclip[f.provider]);
  return {
    paperclip,
    fees: [...Object.entries(paperclip).map(([provider, monthlyCents]) => ({ provider, monthlyCents, fromPaperclip: true })), ...own.map((f) => ({ provider: f.provider, monthlyCents: f.monthlyCents, fromPaperclip: false }))],
  };
}
