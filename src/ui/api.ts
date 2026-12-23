// Setup calls to Paperclip's own API with the signed-in person's browser session. Nothing here goes through the plugin worker.
export const PLUGIN_KEY = 'mzaferyahsi.usage-pricing';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, { method, credentials: 'include', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) {
    let message = `Paperclip answered with status ${res.status}.`;
    if (res.status === 403) message = 'Your account is not allowed to do this. Saving plugin settings and secrets needs an instance admin.';
    else try { const j = await res.json() as { error?: string }; if (j.error) message = j.error.slice(0, 300); } catch { /* keep the status */ }
    throw new Error(`[http_${res.status}] ${message}`);
  }
  return res.status === 204 ? (undefined as T) : await res.json() as T;
}

export interface SecretLite { id: string; name: string }
export const listSecrets = (companyId: string) => call<SecretLite[]>('GET', `/companies/${encodeURIComponent(companyId)}/secrets`);
export const createSecret = (companyId: string, name: string, value: string, description: string) =>
  call<SecretLite>('POST', `/companies/${encodeURIComponent(companyId)}/secrets`, { name, value, description });

const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
export const secretName = (what: 'omniroute' | 'paperclip') => `usage-pricing-${what}-key-${stamp()}`;

/** Creates a company-scoped board key and stores it as a secret without showing it. The key is revoked if storing fails. */
export async function createPaperclipKey(companyId: string): Promise<string> {
  const expiresAt = new Date(Date.now() + 365 * 86_400_000).toISOString();
  const key = await call<{ id: string; token: string }>('POST', '/board-api-keys', { name: 'Usage Pricing plugin', companyId, expiresAt });
  try {
    return (await createSecret(companyId, secretName('paperclip'), key.token, 'Board API key for the Usage Pricing plugin.')).id;
  } catch (e) {
    await call('DELETE', `/board-api-keys/${encodeURIComponent(key.id)}`).catch(() => {});
    throw e;
  }
}

export interface ConfigInput {
  omnirouteUrl: string | null; omnirouteKeyId: string | null; omnirouteKeyOrigin: string | null;
  paperclipUrl: string | null; paperclipKeyId: string | null; paperclipKeyOrigin: string | null; settleMinutes: number;
}
export function saveConfig(companyId: string, c: ConfigInput): Promise<unknown> {
  const ref = (secretId: string | null) => (secretId ? { type: 'secret_ref', secretId, version: 'latest' } : undefined);
  const configJson = {
    omnirouteUrl: c.omnirouteUrl ?? undefined, omnirouteKey: ref(c.omnirouteKeyId), omnirouteKeyOrigin: c.omnirouteKeyOrigin ?? undefined,
    paperclipUrl: c.paperclipUrl ?? undefined, paperclipKey: ref(c.paperclipKeyId), paperclipKeyOrigin: c.paperclipKeyOrigin ?? undefined,
    settleMinutes: c.settleMinutes,
  };
  return call('POST', `/plugins/${PLUGIN_KEY}/config`, { companyId, configJson });
}
