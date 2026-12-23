// The only module that calls fetch. It bypasses the host's SSRF guard on purpose (Paperclip and OmniRoute are often
// on private or loopback addresses), so it is narrow: two configured origins, a fixed list of paths, no redirects,
// a timeout, a size cap, and nothing is logged.
import { PluginError } from '../errors.ts';

export const TIMEOUT_MS = 15_000;
export const MAX_BYTES = 20 * 1024 * 1024;

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

export type Target = 'omniroute' | 'paperclip';
const ALLOWED: Record<Target, [string, RegExp][]> = {
  omniroute: [['GET', /^\/v1\/models$/]],
  paperclip: [
    ['POST', new RegExp(`^/api/companies/${UUID}/accounting/events/${UUID}/adjustments$`, 'i')],
    ['GET', new RegExp(`^/api/companies/${UUID}/budgets/overview$`, 'i')],
  ],
};

/** Returns the canonical origin, or throws. Accepts https, or http only for a loopback literal; no path, query or credentials. */
export function parseOrigin(raw: unknown): string {
  const bad = (why: string) => new PluginError('bad_address', why);
  if (typeof raw !== 'string' || !raw.trim()) throw bad('Enter an address.');
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw bad('That is not a web address.'); }
  if (url.username || url.password) throw bad('The address must not contain a user name or password.');
  if (url.pathname !== '/' || url.search || url.hash || /[?#]/.test(raw)) throw bad('Use the address only, without a path, query or fragment.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) throw bad('Use https. Plain http is allowed only for 127.0.0.1, [::1] or localhost.');
  return url.origin;
}

export interface TrustedResponse { status: number; retryAfterSeconds: number | null; json: unknown }

export async function trustedFetch(
  target: Target, origin: string, method: 'GET' | 'POST', path: string, token: string, body?: string,
  limits: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<TrustedResponse> {
  const base = parseOrigin(origin);
  if (!ALLOWED[target].some(([m, re]) => m === method && re.test(path))) throw new PluginError('path_not_allowed', 'Request is not on the allowed list.');
  const url = new URL(path, base);
  if (url.origin !== base) throw new PluginError('path_not_allowed', 'Request is not on the allowed list.');
  const maxBytes = limits.maxBytes ?? MAX_BYTES;
  try {
    const res = await fetch(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(limits.timeoutMs ?? TIMEOUT_MS),
      headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body,
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new PluginError('response_too_large', 'The response was too large.');
      chunks.push(chunk);
    }
    let json: unknown = null;
    if (res.ok) {
      try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new PluginError('bad_response', 'The response was not JSON.'); }
    }
    const retry = Number(res.headers.get('retry-after'));
    return { status: res.status, retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? retry : null, json };
  } catch (e) {
    if (e instanceof PluginError) throw e;
    if (e instanceof Error && e.name === 'TimeoutError') throw new PluginError('timeout', 'The request timed out.');
    throw new PluginError('unreachable', 'Could not reach the server, or it redirected.');
  }
}
