import type { Host } from './host.ts';
import { getState, setState } from './store/db.ts';

export interface Settings {
  litellmEnabled: boolean; autoRecord: boolean; notionalPaused: boolean; pauseOnBudget: boolean; budgetAck: string | null;
  /** The owner's answer for the whole gateway; null until they give one. */
  gatewayBilling: 'billed' | 'notional' | 'ignore' | null;
  /** True once a person has seen how gateway usage is counted and saved it or recorded it. */
  gatewayBillingConfirmed: boolean;
}
export const DEFAULT_SETTINGS: Settings = { litellmEnabled: true, autoRecord: false, notionalPaused: false, pauseOnBudget: false, budgetAck: null, gatewayBilling: null, gatewayBillingConfirmed: false };
/** Stored with the settings. Version 0.1 had no off switch for the price list, so its stored "false" is not a choice. */
const VERSION = 2;

export async function loadSettings(host: Host, company: string): Promise<Settings> {
  const saved: Partial<Settings> & { v?: number } = await getState(host.db, company, 'settings') ?? {};
  if (saved.v !== VERSION) delete saved.litellmEnabled;
  const { v: _v, ...settings } = saved;
  return { ...DEFAULT_SETTINGS, ...settings };
}
export async function patchSettings(host: Host, company: string, patch: Partial<Settings>): Promise<Settings> {
  const next = { ...await loadSettings(host, company), ...patch };
  await setState(host.db, company, 'settings', { ...next, v: VERSION }, new Date(host.now()).toISOString());
  return next;
}
