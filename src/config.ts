export interface SecretRef { type: 'secret_ref'; secretId: string; version?: number | 'latest' }
export interface Config {
  omnirouteUrl: string | null; omnirouteKey: SecretRef | null; omnirouteKeyOrigin: string | null;
  paperclipUrl: string | null; paperclipKey: SecretRef | null; paperclipKeyOrigin: string | null;
  settleMinutes: number;
  /** OmniRoute management token, used only to read the request log and usage analytics for combo reconciliation. */
  omnirouteManagementKey: SecretRef | null; omnirouteManagementKeyOrigin: string | null;
  /** Combo models whose recorded cost is reconciled with what OmniRoute charged. */
  reconcileCombos: string[];
  /** The OmniRoute key name Paperclip's agents use; only its requests are reconciled. */
  reconcileApiKey: string;
}
export const DEFAULT_COMBOS = ['paperclip-agents-secure', 'paperclip-agents-unsecure'];
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
function ref(v: unknown): SecretRef | null {
  const r = v as SecretRef | undefined;
  return r && typeof r === 'object' && r.type === 'secret_ref' && typeof r.secretId === 'string' ? r : null;
}
function combos(v: unknown): string[] {
  if (!Array.isArray(v)) return DEFAULT_COMBOS;
  return [...new Set(v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter((x) => x && x.length <= 200))].slice(0, 20);
}
export function parseConfig(raw: unknown): Config {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const settle = Number(c.settleMinutes);
  return {
    omnirouteUrl: str(c.omnirouteUrl), omnirouteKey: ref(c.omnirouteKey), omnirouteKeyOrigin: str(c.omnirouteKeyOrigin),
    paperclipUrl: str(c.paperclipUrl), paperclipKey: ref(c.paperclipKey), paperclipKeyOrigin: str(c.paperclipKeyOrigin),
    omnirouteManagementKey: ref(c.omnirouteManagementKey), omnirouteManagementKeyOrigin: str(c.omnirouteManagementKeyOrigin),
    reconcileCombos: combos(c.reconcileCombos), reconcileApiKey: str(c.reconcileApiKey) ?? 'paperclip-app',
    settleMinutes: c.settleMinutes !== undefined && Number.isInteger(settle) && settle >= 0 ? settle : 60,
  };
}
