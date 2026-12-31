// The Paperclip accounting API: where the server is, and the board key from plugin config.
import type { Host } from '../host.ts';
import type { Config } from '../config.ts';
import { PluginError } from '../errors.ts';
import { isLoopbackUrl } from '../net/address.ts';
import { parseOrigin, trustedFetch, type TrustedResponse } from '../net/trusted-fetch.ts';
import { getState, setState } from '../store/db.ts';

export interface Address { origin: string; own: boolean; how: 'detected' | 'override' | 'page' }
/** What the settings page knows from its own signed-in session: where it might be, and which server answered it. */
export interface PageHint { candidates: string[]; bootId?: string | null; commit?: string | null }
export interface Health { bootId: string | null; commit: string | null }

// A busy server can take seconds to answer; an address nothing listens on fails at once.
const PROBE_MS = 10_000;

/** Asks without a token. Only an answer that looks like Paperclip's health report counts. */
export async function probeHealth(origin: string, own = false): Promise<Health | null> {
  try {
    const res = await trustedFetch('paperclip', origin, 'GET', '/api/health', null, undefined, { own, timeoutMs: PROBE_MS, maxBytes: 100_000 });
    const h = res.json as Record<string, unknown> | null;
    const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
    if (res.status !== 200 || !h || typeof h.status !== 'string' || (!text(h.deploymentMode) && !text(h.bootId))) return null;
    return { bootId: text(h.bootId), commit: text(h.commit) };
  } catch {
    return null;
  }
}

/** The same server: its boot id when both sides see one, otherwise the same build commit. */
export function sameServer(health: Health, expected: { bootId?: string | null; commit?: string | null }): boolean {
  if (health.bootId && expected.bootId) return health.bootId === expected.bootId;
  return !!health.commit && health.commit === expected.commit;
}

// In memory only: the server can move to another port when it restarts, and the worker restarts with it.
const detected = new WeakMap<Host, Address>();
export const forgetAddress = (host: Host) => { detected.delete(host); };

async function detect(host: Host): Promise<Address | null> {
  const known = detected.get(host);
  if (known) return known;
  for (const listener of await host.listeners()) {
    if (!await probeHealth(listener.origin, listener.own)) continue;
    const address: Address = { ...listener, how: 'detected' };
    detected.set(host, address);
    return address;
  }
  return null;
}

interface PageAddress { origin: string; bootId: string | null; commit: string | null }

/**
 * Order: a chosen address that is not loopback; the server's own sockets; a saved loopback address; an address the
 * settings page offered and that answered as the same server.
 */
export async function paperclipAddress(host: Host, company: string, config: Config, page?: PageHint): Promise<Address | null> {
  const override = config.paperclipUrl;
  if (override && !isLoopbackUrl(override)) return { origin: override, own: false, how: 'override' };
  const found = await detect(host);
  if (found) return found;
  if (override) return { origin: override, own: false, how: 'override' };
  const saved = await getState<PageAddress>(host.db, company, 'paperclipAddress');
  if (saved) {
    const health = await probeHealth(saved.origin);
    // the boot id changes at every restart, so a remembered address is checked against the build
    if (health && sameServer(health, { commit: saved.commit, bootId: health.bootId === saved.bootId ? saved.bootId : null })) return { origin: saved.origin, own: false, how: 'page' };
  }
  for (const candidate of page?.candidates.slice(0, 20) ?? []) {
    const health = await probeHealth(candidate);
    if (!health || !sameServer(health, page!)) continue;
    await setState(host.db, company, 'paperclipAddress', { origin: candidate, ...health }, new Date(host.now()).toISOString());
    return { origin: candidate, own: false, how: 'page' };
  }
  return null;
}

/** A key is only sent to an address it was saved for. Without a chosen address the plugin finds the server itself. */
export function credentialProblem(url: string | null, keyRef: unknown, keyOrigin: string | null): 'not_configured' | 'bad_address' | 'address_changed' | null {
  if (!url || !keyRef) return 'not_configured';
  try { return parseOrigin(url, { target: 'omniroute' }) === keyOrigin ? null : 'address_changed'; } catch { return 'bad_address'; }
}
export function paperclipProblem(config: Config): 'not_configured' | 'bad_address' | 'address_changed' | null {
  if (!config.paperclipKey) return 'not_configured';
  // A loopback address saved by hand never leaves this machine; detection replaces it.
  if (!config.paperclipUrl || isLoopbackUrl(config.paperclipUrl)) return null;
  return credentialProblem(config.paperclipUrl, config.paperclipKey, config.paperclipKeyOrigin);
}

export interface PaperclipAuth { address: Address; token: string; secretId: string }

export async function paperclipToken(host: Host, company: string, config: Config): Promise<string> {
  try { return await host.resolveSecret(company, config.paperclipKey!, 'paperclipKey'); } catch { throw new PluginError('secret_unavailable', 'The Paperclip key could not be read.'); }
}

export async function paperclipAuth(host: Host, company: string): Promise<PaperclipAuth | null> {
  const config = await host.config(company);
  const problem = paperclipProblem(config);
  if (problem === 'not_configured') return null;
  if (problem) throw new PluginError(problem, problem === 'address_changed' ? 'The Paperclip address changed. Create a new key.' : 'The Paperclip address is not valid.');
  const address = await paperclipAddress(host, company, config);
  if (!address) throw new PluginError('paperclip_unreachable', 'The plugin cannot reach Paperclip from the server.');
  return { address, token: await paperclipToken(host, company, config), secretId: config.paperclipKey!.secretId };
}

/** One request. After a connection failure the address is detected once more, because the server may have moved. */
export async function paperclipRequest(host: Host, company: string, auth: PaperclipAuth, method: 'GET' | 'POST', path: string, body?: string, options: { timeoutMs?: number } = {}): Promise<TrustedResponse> {
  const send = (a: Address) => trustedFetch('paperclip', a.origin, method, path, auth.token, body, { own: a.own, ...options });
  try {
    return await send(auth.address);
  } catch (e) {
    if (!(e instanceof PluginError) || e.code !== 'unreachable' || auth.address.how !== 'detected') throw e;
    forgetAddress(host);
    const next = await paperclipAddress(host, company, await host.config(company));
    if (!next || next.origin === auth.address.origin) throw e;
    auth.address = next;
    return send(next);
  }
}
