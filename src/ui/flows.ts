// The multi-step setup actions of the settings page. Each one undoes what it did when a later step fails, and says so.
// The board key exists only in a local variable between "create" and "store": it is never rendered, returned,
// put in an error, or sent to the plugin worker.
import { ApiError, type Call } from './api.ts';
import type { ConnectResult, KeyInfo } from '../actions.ts';
import { gatewayAddress } from '../net/address.ts';

export const PLUGIN_KEY = 'mzaferyahsi.usage-pricing';
export const PAPERCLIP_SECRET = 'Usage Pricing: Paperclip access';
export const GATEWAY_SECRET = 'Usage Pricing: gateway key';
const KEY_DAYS = 365;

export class SetupError extends Error {
  /** Whether trying the same thing again can help. */
  retry: boolean;
  constructor(message: string, retry = true) { super(message); this.name = 'SetupError'; this.retry = retry; }
}
export const SESSION_ENDED = 'Your session has ended. Sign in again, then try once more.';
const signedOut = (e: unknown) => e instanceof ApiError && e.status === 401;
const why = (e: unknown) => (e instanceof Error ? e.message.replace(/^\[[a-z_0-9]+\] /, '').replace(/\.$/, '') : 'unknown error');

const c = encodeURIComponent;
type Json = Record<string, unknown>;
export interface Secret { id: string; name: string }

export const listSecrets = (call: Call, companyId: string) => call<Secret[]>('GET', `/companies/${c(companyId)}/secrets`);

/** A secret this plugin made itself, and may therefore overwrite or delete. */
export const isOwnSecret = (name: string) => name.startsWith('Usage Pricing: ') || /^usage-pricing-(paperclip|omniroute)-key-\d+$/.test(name);

async function createSecret(call: Call, companyId: string, name: string, value: string, description: string): Promise<Secret> {
  for (let n = 1; ; n++) {
    try {
      return await call<Secret>('POST', `/companies/${c(companyId)}/secrets`, { name: n === 1 ? name : `${name} ${n}`, value, description });
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409 || n >= 9) throw e;
    }
  }
}
const deleteSecret = (call: Call, id: string) => call('DELETE', `/secrets/${c(id)}`);
const revoke = (call: Call, keyId: string) => call('DELETE', `/board-api-keys/${c(keyId)}`);

/** The saved plugin settings for this company, always read fresh before a change. */
export async function readConfig(call: Call, companyId: string): Promise<Json> {
  const saved = await call<{ configJson?: Json } | null>('GET', `/plugins/${PLUGIN_KEY}/config?companyId=${c(companyId)}`);
  return saved?.configJson ?? {};
}
const writeConfig = (call: Call, companyId: string, configJson: Json) => call('POST', `/plugins/${PLUGIN_KEY}/config`, { companyId, configJson });
/** Changes only the given fields; undefined removes one. Returns the settings as they were. */
export async function mergeConfig(call: Call, companyId: string, patch: Json): Promise<Json> {
  const previous = await readConfig(call, companyId);
  const next = Object.fromEntries(Object.entries({ ...previous, ...patch }).filter(([, v]) => v !== undefined && v !== null));
  await writeConfig(call, companyId, next);
  return previous;
}
const ref = (secretId: string) => ({ type: 'secret_ref', secretId, version: 'latest' });
export const refId = (v: unknown): string | null => (v && typeof v === 'object' && typeof (v as Json).secretId === 'string' ? (v as Json).secretId as string : null);

// ---- Paperclip access key ----

export interface PageHint { candidates: string[]; bootId?: string; commit?: string }
export type Connect = (params: Json) => Promise<ConnectResult>;

/** Where the server might be, for systems on which the worker cannot find it itself. */
export async function pageHint(call: Call, location: { protocol: string; port: string; origin: string }): Promise<PageHint> {
  const ports = [...new Set([location.port, ...Array.from({ length: 11 }, (_, i) => String(3100 + i))].filter(Boolean))];
  const candidates = [...ports.map((p) => `http://127.0.0.1:${p}`), ...(location.protocol === 'https:' ? [location.origin] : [])];
  try {
    const health = await call<{ bootId?: string; commit?: string | null }>('GET', '/health');
    return { candidates, ...(health.bootId ? { bootId: health.bootId } : {}), ...(health.commit ? { commit: health.commit } : {}) };
  } catch {
    return { candidates };
  }
}

export const keyName = (random: () => number = Math.random) => `Usage Pricing plugin ${Array.from({ length: 8 }, () => Math.floor(random() * 36).toString(36)).join('')}`;

export interface KeyContext {
  call: Call; connect: Connect; companyId: string; page: PageHint; userName: string | null;
  onStep?: (step: 'Creating key' | 'Saving secret' | 'Testing') => void;
  now?: () => number; random?: () => number;
}
export interface KeyResult { status: 'ok' | 'no_address' | 'untested'; address: string | null; detail?: string; warning?: string }
interface NewKey { id: string; token: string; name: string; expiresAt: string | null }

/** Saving plugin settings needs an instance admin, so that is checked before anything is created. */
export async function requireInstanceAdmin(call: Call): Promise<void> {
  let me: { isInstanceAdmin?: boolean; source?: string };
  try {
    me = await call('GET', '/cli-auth/me');
  } catch (e) {
    throw new SetupError(signedOut(e) ? SESSION_ENDED : 'Could not check your rights. Nothing was changed.', !signedOut(e));
  }
  if (!me.isInstanceAdmin && me.source !== 'local_implicit') throw new SetupError('Paperclip lets only an instance admin save plugin keys. Nothing was changed.', false);
}

async function mint(x: KeyContext): Promise<NewKey> {
  await requireInstanceAdmin(x.call);
  const name = keyName(x.random);
  const expiresAt = new Date((x.now?.() ?? Date.now()) + KEY_DAYS * 86_400_000).toISOString();
  x.onStep?.('Creating key');
  try {
    const key = await x.call<NewKey>('POST', '/board-api-keys', { name, companyId: x.companyId, expiresAt });
    return { id: key.id, token: key.token, name, expiresAt: key.expiresAt ?? expiresAt };
  } catch (e) {
    throw new SetupError(signedOut(e) ? SESSION_ENDED : `Paperclip did not create the key: ${why(e)}. Nothing was changed.`, !signedOut(e));
  }
}

/** Runs the undo steps in order; false when any of them failed. */
async function undo(...steps: (() => Promise<unknown>)[]): Promise<boolean> {
  let clean = true;
  for (const step of steps) await step().catch(() => { clean = false; });
  return clean;
}
const leftover = (name: string) => new SetupError(`Setup failed and the new key could not be removed. Revoke "${name}" in your Paperclip API keys.`, false);

async function test(x: KeyContext, key: NewKey, secretId: string): Promise<ConnectResult | null> {
  x.onStep?.('Testing');
  return x.connect({ companyId: x.companyId, keyId: key.id, keyName: key.name, secretId, expiresAt: key.expiresAt, createdByName: x.userName, ...x.page }).catch(() => null);
}
function outcome(result: ConnectResult | null): KeyResult {
  if (result?.status === 'ok') return { status: 'ok', address: result.address };
  if (result?.status === 'no_address') return { status: 'no_address', address: null };
  return { status: 'untested', address: result?.address ?? null, detail: result?.code };
}

/** Creates the key, stores it as a company secret, binds it in the plugin settings and tests it. */
export async function createAccess(x: KeyContext): Promise<KeyResult> {
  const { call, companyId } = x;
  const key = await mint(x);
  const dropKey = () => revoke(call, key.id);

  x.onStep?.('Saving secret');
  let secret: Secret;
  try {
    secret = await createSecret(call, companyId, PAPERCLIP_SECRET, key.token, "Lets the Usage Pricing plugin add costs. Created by the plugin's settings page.");
  } catch (e) {
    if (!await undo(dropKey)) throw leftover(key.name);
    throw new SetupError(signedOut(e) ? SESSION_ENDED : 'The key could not be saved as a secret, so it was revoked. Nothing was changed.');
  }
  const dropSecret = () => deleteSecret(call, secret.id);

  let previous: Json;
  try {
    const saved = await readConfig(call, companyId);
    const url = typeof saved.paperclipUrl === 'string' ? saved.paperclipUrl : null;
    // A saved loopback address was usually a guess; detection replaces it. Any other address was chosen and is kept.
    const keep = url && gatewayAddress(url).ok && !/^https?:\/\/(127\.|localhost|\[::1\])/.test(url) ? url : undefined;
    previous = await mergeConfig(call, companyId, { paperclipKey: ref(secret.id), paperclipUrl: keep, paperclipKeyOrigin: keep });
  } catch (e) {
    if (!await undo(dropSecret, dropKey)) throw leftover(key.name);
    throw new SetupError(signedOut(e) ? SESSION_ENDED : 'The plugin settings could not be saved, so the key and its secret were removed.');
  }

  const result = await test(x, key, secret.id);
  if (result?.status === 'rejected') {
    if (!await undo(() => writeConfig(call, companyId, previous), dropSecret, dropKey)) throw leftover(key.name);
    throw new SetupError('Paperclip did not accept the new key, so the key and its secret were removed. Check that you are an owner or admin of this company.');
  }
  return outcome(result);
}

const oldKeyNote = (info: KeyInfo | null) => (info
  ? `The old key was created by ${info.createdByName ?? 'someone else'}, who can revoke it.`
  : 'The old key is not known to the plugin. Revoke "Usage Pricing plugin" in your Paperclip API keys.');

/** A new key behind the same secret, so the plugin settings do not change. The old key is revoked last. */
export async function renewAccess(x: KeyContext, info: KeyInfo | null): Promise<KeyResult> {
  const { call, companyId } = x;
  const secretId = refId((await readConfig(call, companyId)).paperclipKey);
  const secret = secretId ? (await listSecrets(call, companyId)).find((s) => s.id === secretId) : undefined;
  let result: KeyResult;
  // A secret somebody chose by hand may be used elsewhere, so it is never overwritten.
  if (!secret || !isOwnSecret(secret.name)) {
    result = await createAccess(x);
  } else {
    const key = await mint(x);
    x.onStep?.('Saving secret');
    try {
      await call('POST', `/secrets/${c(secret.id)}/rotate`, { value: key.token });
    } catch (e) {
      if (!await undo(() => revoke(call, key.id))) throw leftover(key.name);
      throw new SetupError(signedOut(e) ? SESSION_ENDED : 'The new key could not be saved, so it was revoked. The old key is unchanged.');
    }
    const tested = await test(x, key, secret.id);
    if (tested?.status === 'rejected') throw new SetupError('Paperclip did not accept the new key. Check that you are an owner or admin of this company, then try again.');
    result = outcome(tested);
  }
  if (!info || !await undo(() => revoke(call, info.keyId))) result.warning = `The new key works. ${oldKeyNote(info)}`;
  return result;
}

/** Stops adding costs, revokes the key and removes it from the settings and secrets. */
export async function turnOff(call: Call, disconnect: (params: Json) => Promise<unknown>, companyId: string, info: KeyInfo | null): Promise<{ warning?: string }> {
  await disconnect({ companyId });
  const revoked = !!info && await undo(() => revoke(call, info.keyId));
  const previous = await mergeConfig(call, companyId, { paperclipKey: undefined, paperclipKeyOrigin: undefined, paperclipUrl: undefined }).catch((e) => {
    throw new SetupError(signedOut(e) ? SESSION_ENDED : `Adding costs is off${revoked ? ' and the key is revoked' : ''}, but the plugin settings could not be changed: ${why(e)}.`);
  });
  const secretId = refId(previous.paperclipKey);
  const secret = secretId ? (await listSecrets(call, companyId).catch(() => [])).find((s) => s.id === secretId) : undefined;
  const kept = secret && isOwnSecret(secret.name) && !await undo(() => deleteSecret(call, secret.id));
  const notes = [
    ...(revoked ? [] : [info ? `The key was created by ${info.createdByName ?? 'someone else'}, who can revoke it.` : 'The key is not known to the plugin. Revoke "Usage Pricing plugin" in your Paperclip API keys.']),
    ...(kept ? [`The secret "${secret!.name}" could not be deleted. Delete it in your company secrets.`] : []),
  ];
  return notes.length ? { warning: notes.join(' ') } : {};
}

/** Saves an address a person typed, but only after it answered as Paperclip and accepted the key. */
export async function testAddress(call: Call, connect: Connect, companyId: string, raw: string): Promise<KeyResult> {
  const url = raw.trim().replace(/\/+$/, '');
  const result = await connect({ companyId, url });
  if (result.status === 'no_address') throw new SetupError('No Paperclip server answered at that address from the server itself. Check the port. Nothing was changed.');
  if (result.status === 'rejected') throw new SetupError('That server did not accept the key. Nothing was changed.');
  if (result.status !== 'ok') throw new SetupError('The address could not be tested. Nothing was changed.');
  await mergeConfig(call, companyId, { paperclipUrl: result.address!, paperclipKeyOrigin: result.address! });
  return { status: 'ok', address: result.address };
}

// ---- gateway ----

export interface Connection {
  id: string; grantId: string; name: string; ownership: 'personal' | 'shared'; status?: string;
  routing?: { kind: string; baseUrl?: string };
}
export const gatewayConnections = (all: Connection[]) => all.filter((x) => (x.routing?.kind === 'gateway' || x.routing?.kind === 'local') && !!x.routing.baseUrl && x.status !== 'revoked');
/** The connections to offer, the one seen on recent runs first. Without a match, every gateway connection. */
export function offeredGateways(all: Connection[], seen: string[]): Connection[] {
  const list = gatewayConnections(all);
  const rank = (x: Connection) => { const i = seen.indexOf(x.id); return i < 0 ? seen.length : i; };
  const matched = list.filter((x) => seen.includes(x.id));
  const own = (x: Connection) => (x.ownership === 'shared' ? 0 : 1);
  // What the agents used comes first, then a shared key, which connects without pasting anything.
  return (matched.length ? matched : list).sort((a, b) => rank(a) - rank(b) || own(a) - own(b) || a.name.localeCompare(b.name));
}

export const hostOf = (url: string | null) => { try { return new URL(url!).host; } catch { return url ?? 'the gateway'; } };

export function gatewayError(code: string, host: string): string {
  if (code === 'omniroute_key_rejected') return 'The gateway did not accept this key.';
  if (code === 'unreachable' || code === 'timeout') return `Could not reach ${host} from the Paperclip server. Check that the server can open this address, not only your browser.`;
  if (code === 'bad_response' || code.startsWith('http_')) return `${host} answered, but not with a model list. Check that this is the OmniRoute address.`;
  if (code === 'secret_unavailable') return 'The plugin could not read the saved key.';
  return 'The gateway could not be tested.';
}
export class GatewayError extends SetupError {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export interface GatewayInput { origin: string; secretId?: string; pastedKey?: string }
/** Saves address and key, tests them, and restores what was there if the test fails. */
export async function connectGateway(call: Call, testGateway: (params: Json) => Promise<unknown>, companyId: string, input: GatewayInput): Promise<void> {
  await requireInstanceAdmin(call);
  let secretId = input.secretId ?? null, created: string | null = null;
  if (input.pastedKey) {
    try {
      secretId = created = (await createSecret(call, companyId, GATEWAY_SECRET, input.pastedKey.trim(), 'Gateway API key used by the Usage Pricing plugin to read the model price list.')).id;
    } catch (e) {
      throw new SetupError(signedOut(e) ? SESSION_ENDED : `The key could not be saved as a secret: ${why(e)}. Nothing was changed.`);
    }
  }
  if (!secretId) throw new SetupError('Enter a gateway key.', false);
  const drop = async () => { if (created) await deleteSecret(call, created); };

  let previous: Json;
  try {
    previous = await mergeConfig(call, companyId, { omnirouteUrl: input.origin, omnirouteKey: ref(secretId), omnirouteKeyOrigin: input.origin });
  } catch (e) {
    const clean = await undo(drop);
    throw new SetupError(signedOut(e) ? SESSION_ENDED : `The plugin settings could not be saved. ${clean ? 'Nothing was changed.' : `Delete the secret "${GATEWAY_SECRET}" in your company secrets.`}`);
  }
  try {
    await testGateway({ companyId });
  } catch (e) {
    const code = /\[([a-z_0-9]+)\]/.exec(e instanceof Error ? e.message : String((e as { message?: unknown })?.message))?.[1] ?? 'unexpected';
    const clean = await undo(() => writeConfig(call, companyId, previous), drop);
    throw new GatewayError(code, `${gatewayError(code, hostOf(input.origin))} ${clean ? 'Nothing was saved.' : 'The previous settings could not be restored. Check Advanced, Connections.'}`);
  }
  // A key this plugin stored earlier and no longer uses.
  const old = refId(previous.omnirouteKey);
  if (old && old !== secretId) await removeOwnSecret(call, companyId, old).catch(() => {});
}

async function removeOwnSecret(call: Call, companyId: string, secretId: string): Promise<void> {
  const secret = (await listSecrets(call, companyId)).find((s) => s.id === secretId);
  if (secret && isOwnSecret(secret.name)) await deleteSecret(call, secret.id);
}

/** Removes the address and key. A key the plugin did not create stays where it is. */
export async function disconnectGateway(call: Call, forget: (params: Json) => Promise<unknown>, companyId: string): Promise<void> {
  const previous = await mergeConfig(call, companyId, { omnirouteUrl: undefined, omnirouteKey: undefined, omnirouteKeyOrigin: undefined });
  await forget({ companyId });
  const old = refId(previous.omnirouteKey);
  if (old) await removeOwnSecret(call, companyId, old).catch(() => {});
}

// ---- OmniRoute management key (optional, for combo cost reconciliation) ----

/** Saves a reference to an existing company secret. The key's value never passes through this page. */
export async function saveManagementKey(call: Call, companyId: string, origin: string, secretId: string): Promise<void> {
  await requireInstanceAdmin(call);
  await mergeConfig(call, companyId, { omnirouteManagementKey: ref(secretId), omnirouteManagementKeyOrigin: origin }).catch((e) => {
    throw new SetupError(signedOut(e) ? SESSION_ENDED : `The plugin settings could not be saved: ${why(e)}.`);
  });
}
export async function clearManagementKey(call: Call, forget: (params: Json) => Promise<unknown>, companyId: string): Promise<void> {
  await mergeConfig(call, companyId, { omnirouteManagementKey: undefined, omnirouteManagementKeyOrigin: undefined });
  await forget({ companyId });
}

// ---- subscription fees ----

export interface SubscriptionReport { accounts?: { provider: string; price?: { status?: string; monthlyCents?: string | number | null; currency?: string | null } }[] }
/** Monthly USD fees Paperclip knows about, per provider, as cents strings. */
export function paperclipFees(report: SubscriptionReport | null): Record<string, string> {
  const units: Record<string, bigint> = {};
  for (const a of report?.accounts ?? []) {
    const p = a.price;
    if (p?.status !== 'active' || (p.currency ?? '').toUpperCase() !== 'USD' || p.monthlyCents === null || p.monthlyCents === undefined) continue;
    const m = /^(\d+)(?:\.(\d{0,7}))?/.exec(String(p.monthlyCents));
    if (m) units[a.provider] = (units[a.provider] ?? 0n) + BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? '').padEnd(7, '0'));
  }
  return Object.fromEntries(Object.entries(units).map(([k, v]) => [k, `${v / 10_000_000n}.${String(v % 10_000_000n).padStart(7, '0')}`]));
}
