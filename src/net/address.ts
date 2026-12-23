// Rules for the addresses the plugin will talk to. Pure, so the settings page uses the same rules as the worker.
export const isLoopbackHost = (hostname: string): boolean => hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);

/** A literal private address: 10/8, 172.16/12, 192.168/16 or IPv6 unique local. A name is never private here. */
export function isPrivateIp(hostname: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return /^\[f[cd][0-9a-f]{2}:[0-9a-f:]+\]$/i.test(hostname);
}

export const isLoopbackUrl = (raw: string): boolean => { try { return isLoopbackHost(new URL(raw).hostname); } catch { return false; } };

export type GatewayAddress = { ok: true; origin: string; plaintext: boolean } | { ok: false; problem: 'empty' | 'invalid' | 'path' | 'credentials' | 'insecure' };
/** An AI connection stores ".../v1"; the plugin needs the origin. Any other path is not supported. */
export function gatewayAddress(raw: string): GatewayAddress {
  const text = raw.trim();
  if (!text) return { ok: false, problem: 'empty' };
  let url: URL;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`); } catch { return { ok: false, problem: 'invalid' }; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, problem: 'invalid' };
  if (url.username || url.password) return { ok: false, problem: 'credentials' };
  if (url.search || url.hash) return { ok: false, problem: 'invalid' };
  if (!['', '/', '/v1', '/v1/'].includes(url.pathname)) return { ok: false, problem: 'path' };
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol === 'http:' && !loopback && !isPrivateIp(url.hostname)) return { ok: false, problem: 'insecure' };
  return { ok: true, origin: url.origin, plaintext: url.protocol === 'http:' && !loopback };
}
