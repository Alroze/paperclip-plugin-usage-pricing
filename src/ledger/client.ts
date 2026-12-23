// The Paperclip accounting API, with the board key from plugin config.
import type { Host } from '../host.ts';
import type { Config } from '../config.ts';
import { PluginError } from '../errors.ts';
import { parseOrigin } from '../net/trusted-fetch.ts';

/** A saved key is only used for the address it was chosen for, so changing an address never sends a token to a new host. */
export function credentialProblem(url: string | null, keyRef: unknown, keyOrigin: string | null): 'not_configured' | 'bad_address' | 'address_changed' | null {
  if (!url || !keyRef) return 'not_configured';
  try { return parseOrigin(url) === keyOrigin ? null : 'address_changed'; } catch { return 'bad_address'; }
}

export async function paperclipAuth(host: Host, company: string, config?: Config): Promise<{ origin: string; token: string; secretId: string } | null> {
  const c = config ?? await host.config(company);
  const problem = credentialProblem(c.paperclipUrl, c.paperclipKey, c.paperclipKeyOrigin);
  if (problem === 'not_configured') return null;
  if (problem) throw new PluginError(problem, problem === 'address_changed' ? 'The Paperclip address changed. Choose the key again.' : 'The Paperclip address is not valid.');
  let token: string;
  try { token = await host.resolveSecret(company, c.paperclipKey!, 'paperclipKey'); } catch { throw new PluginError('secret_unavailable', 'The Paperclip key could not be read.'); }
  return { origin: parseOrigin(c.paperclipUrl), token, secretId: c.paperclipKey!.secretId };
}
