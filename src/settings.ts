import type { Host } from './host.ts';
import { getState, setState } from './store/db.ts';

export interface Settings { litellmEnabled: boolean; autoRecord: boolean; notionalPaused: boolean; pauseOnBudget: boolean; budgetAck: string | null }
export const DEFAULT_SETTINGS: Settings = { litellmEnabled: false, autoRecord: false, notionalPaused: false, pauseOnBudget: false, budgetAck: null };

export async function loadSettings(host: Host, company: string): Promise<Settings> {
  return { ...DEFAULT_SETTINGS, ...(await getState<Partial<Settings>>(host.db, company, 'settings') ?? {}) };
}
export async function patchSettings(host: Host, company: string, patch: Partial<Settings>): Promise<Settings> {
  const next = { ...await loadSettings(host, company), ...patch };
  await setState(host.db, company, 'settings', next, new Date(host.now()).toISOString());
  return next;
}
