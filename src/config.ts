export interface SecretRef { type: 'secret_ref'; secretId: string; version?: number | 'latest' }
export interface Config {
  omnirouteUrl: string | null; omnirouteKey: SecretRef | null; omnirouteKeyOrigin: string | null;
  paperclipUrl: string | null; paperclipKey: SecretRef | null; paperclipKeyOrigin: string | null;
  settleMinutes: number;
}
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
function ref(v: unknown): SecretRef | null {
  const r = v as SecretRef | undefined;
  return r && typeof r === 'object' && r.type === 'secret_ref' && typeof r.secretId === 'string' ? r : null;
}
export function parseConfig(raw: unknown): Config {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const settle = Number(c.settleMinutes);
  return {
    omnirouteUrl: str(c.omnirouteUrl), omnirouteKey: ref(c.omnirouteKey), omnirouteKeyOrigin: str(c.omnirouteKeyOrigin),
    paperclipUrl: str(c.paperclipUrl), paperclipKey: ref(c.paperclipKey), paperclipKeyOrigin: str(c.paperclipKeyOrigin),
    settleMinutes: c.settleMinutes !== undefined && Number.isInteger(settle) && settle >= 0 ? settle : 60,
  };
}
