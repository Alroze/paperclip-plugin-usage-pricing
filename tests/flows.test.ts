// The settings page's multi-step actions against an in-memory Paperclip: every failure leaves no key or secret behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, type Call } from '../src/ui/api.ts';
import { GATEWAY_SECRET, PAPERCLIP_SECRET, connectGateway, createAccess, disconnectGateway, offeredGateways, pageHint, paperclipFees, renewAccess, testAddress, turnOff, type Connection, type KeyContext } from '../src/ui/flows.ts';
import { errorText } from '../src/ui/format.ts';
import type { ConnectResult, KeyInfo } from '../src/actions.ts';

const COMPANY = 'company-1';
type Fail = 'me' | 'key' | 'secret' | 'config' | 'revoke' | 'deleteSecret' | 'rotate';

function world(o: { user?: string; instanceAdmin?: boolean; config?: Record<string, unknown> } = {}) {
  const w = {
    user: o.user ?? 'ann', instanceAdmin: o.instanceAdmin ?? true, n: 0,
    keys: new Map<string, { owner: string; token: string; name: string }>(),
    secrets: new Map<string, { name: string; value: string }>(),
    config: o.config ?? {} as Record<string, unknown>,
    fail: {} as Partial<Record<Fail, number>>,
    log: [] as string[],
    connects: [] as Record<string, unknown>[],
    result: { status: 'ok', address: 'http://127.0.0.1:3100' } as ConnectResult,
    call: (async <T,>(method: string, path: string, body?: any): Promise<T> => {
      w.log.push(`${method} ${path}`);
      const bang = (f: Fail) => { const status = w.fail[f]; if (status) throw new ApiError(status, `${f} failed`); };
      if (path === '/cli-auth/me') { bang('me'); return { isInstanceAdmin: w.instanceAdmin, source: 'session' } as T; }
      if (path === '/health') return { bootId: 'b1', commit: 'c1' } as T;
      if (method === 'POST' && path === '/board-api-keys') {
        bang('key');
        const id = `key-${++w.n}`;
        w.keys.set(id, { owner: w.user, token: `token-${w.n}-secret-value`, name: body.name });
        return { id, token: w.keys.get(id)!.token, expiresAt: body.expiresAt } as T;
      }
      if (method === 'DELETE' && path.startsWith('/board-api-keys/')) {
        bang('revoke');
        const id = path.split('/').pop()!;
        if (w.keys.get(id)?.owner !== w.user) throw new ApiError(404, 'User API key not found');
        w.keys.delete(id);
        return {} as T;
      }
      if (path === `/companies/${COMPANY}/secrets`) {
        if (method === 'GET') return [...w.secrets].map(([id, s]) => ({ id, name: s.name })) as T;
        bang('secret');
        if ([...w.secrets.values()].some((s) => s.name === body.name)) throw new ApiError(409, 'Secret with that name already exists');
        const id = `secret-${++w.n}`;
        w.secrets.set(id, { name: body.name, value: body.value });
        return { id, name: body.name } as T;
      }
      if (path.endsWith('/rotate')) { bang('rotate'); w.secrets.get(path.split('/')[2]!)!.value = body.value; return {} as T; }
      if (method === 'DELETE' && path.startsWith('/secrets/')) { bang('deleteSecret'); w.secrets.delete(path.split('/').pop()!); return {} as T; }
      if (path.startsWith('/plugins/')) {
        if (method === 'GET') return (Object.keys(w.config).length ? { configJson: w.config } : null) as T;
        bang('config');
        w.config = body.configJson;
        return {} as T;
      }
      throw new ApiError(404, path);
    }) as Call,
    ctx: (): KeyContext => ({
      call: w.call, companyId: COMPANY, userName: w.user, page: { candidates: ['http://127.0.0.1:3100'], bootId: 'b1' },
      connect: async (p) => { w.connects.push(p); return w.result; },
    }),
    nothingLeft: () => assert.deepEqual([w.keys.size, w.secrets.size, w.config], [0, 0, {}]),
  };
  return w;
}
const refOf = (v: unknown) => (v as { secretId: string }).secretId;
const rejects = async (p: Promise<unknown>, message: RegExp) => {
  await assert.rejects(p, (e: Error) => { assert.match(e.message, message); assert.doesNotMatch(e.message, /secret-value/); return true; });
};

test('create: key, secret, settings, test; the token goes only to the secret', async () => {
  const w = world({ config: { settleMinutes: 5 } });
  const steps: string[] = [];
  const result = await createAccess({ ...w.ctx(), onStep: (s) => steps.push(s) });
  assert.deepEqual(result, { status: 'ok', address: 'http://127.0.0.1:3100' });
  assert.deepEqual(steps, ['Creating key', 'Saving secret', 'Testing']);
  const [secretId, secret] = [...w.secrets][0]!;
  assert.deepEqual([secret.name, secret.value], [PAPERCLIP_SECRET, [...w.keys.values()][0]!.token]);
  assert.match([...w.keys.values()][0]!.name, /^Usage Pricing plugin [a-z0-9]{8}$/);
  assert.deepEqual(w.config, { settleMinutes: 5, paperclipKey: { type: 'secret_ref', secretId, version: 'latest' } });
  assert.doesNotMatch(JSON.stringify([result, w.connects, w.config]), /secret-value/);
});

test('create: a taken secret name gets a number; a saved loopback guess is dropped, a chosen address kept', async () => {
  const w = world({ config: { paperclipUrl: 'http://127.0.0.1:3100', paperclipKeyOrigin: 'http://127.0.0.1:3100' } });
  w.secrets.set('old', { name: PAPERCLIP_SECRET, value: 'x' });
  await createAccess(w.ctx());
  assert.deepEqual([...w.secrets.values()].map((s) => s.name), [PAPERCLIP_SECRET, `${PAPERCLIP_SECRET} 2`]);
  assert.equal(w.config.paperclipUrl, undefined);
  const kept = world({ config: { paperclipUrl: 'https://paperclip.example' } });
  await createAccess(kept.ctx());
  assert.deepEqual([kept.config.paperclipUrl, kept.config.paperclipKeyOrigin], ['https://paperclip.example', 'https://paperclip.example']);
});

test('create: every failure undoes what was done and says so', async () => {
  let w = world({ instanceAdmin: false });
  await rejects(createAccess(w.ctx()), /only an instance admin/);
  assert.deepEqual(w.log, ['GET /cli-auth/me'], 'a person who may not save settings creates nothing');

  w = world(); w.fail.me = 401;
  await rejects(createAccess(w.ctx()), /session has ended/); w.nothingLeft();
  w = world(); w.fail.key = 403;
  await rejects(createAccess(w.ctx()), /Paperclip did not create the key: key failed\. Nothing was changed/); w.nothingLeft();
  w = world(); w.fail.secret = 500;
  await rejects(createAccess(w.ctx()), /could not be saved as a secret, so it was revoked/); w.nothingLeft();
  w = world(); w.fail.config = 403;
  await rejects(createAccess(w.ctx()), /key and its secret were removed/); w.nothingLeft();
  w = world(); w.result = { status: 'rejected', address: 'http://127.0.0.1:3100' };
  await rejects(createAccess(w.ctx()), /did not accept the new key/); w.nothingLeft();
  w = world(); w.fail.secret = 500; w.fail.revoke = 500;
  await rejects(createAccess(w.ctx()), /could not be removed\. Revoke "Usage Pricing plugin [a-z0-9]{8}"/);
});

test('create: an address that does not answer keeps the key, and a typed address is saved only when it works', async () => {
  const w = world();
  w.result = { status: 'no_address', address: null };
  assert.deepEqual(await createAccess(w.ctx()), { status: 'no_address', address: null });
  assert.deepEqual([w.keys.size, w.secrets.size], [1, 1]);
  const connect = async () => w.result;
  await rejects(testAddress(w.call, connect, COMPANY, 'http://127.0.0.1:9'), /Nothing was changed/);
  assert.equal(w.config.paperclipUrl, undefined);
  w.result = { status: 'ok', address: 'http://127.0.0.1:4000' };
  await testAddress(w.call, connect, COMPANY, ' http://127.0.0.1:4000/ ');
  assert.equal(w.config.paperclipUrl, 'http://127.0.0.1:4000');
});

const info = (w: ReturnType<typeof world>): KeyInfo => { const [id, k] = [...w.keys][0]!; return { keyId: id, name: k.name, expiresAt: null, createdBy: k.owner, createdByName: k.owner }; };

test('renew: the secret is rotated, the settings stay, the old key is revoked', async () => {
  const w = world();
  await createAccess(w.ctx());
  const before = info(w), config = structuredClone(w.config);
  const result = await renewAccess(w.ctx(), before);
  assert.equal(result.warning, undefined);
  assert.deepEqual([w.keys.size, w.keys.has(before.keyId), w.secrets.size, w.config], [1, false, 1, config]);
  assert.equal([...w.secrets.values()][0]!.value, [...w.keys.values()][0]!.token);
});

test('renew: a second admin renews a key they did not create', async () => {
  const w = world();
  await createAccess(w.ctx());
  const before = info(w);
  w.user = 'ben';
  const result = await renewAccess(w.ctx(), before);
  assert.match(result.warning!, /The new key works\. The old key was created by ann, who can revoke it/);
  assert.equal(w.keys.size, 2);
});

test('renew: a secret somebody chose is never overwritten; a failed rotate changes nothing', async () => {
  const w = world({ config: { paperclipKey: { type: 'secret_ref', secretId: 'mine' } } });
  w.secrets.set('mine', { name: 'team board key', value: 'keep' });
  const result = await renewAccess(w.ctx(), null);
  assert.equal(w.secrets.get('mine')!.value, 'keep');
  assert.notEqual(refOf(w.config.paperclipKey), 'mine');
  assert.match(result.warning!, /Revoke "Usage Pricing plugin" in your Paperclip API keys/);

  const v = world();
  await createAccess(v.ctx());
  const old = [...v.secrets.values()][0]!.value;
  v.fail.rotate = 500;
  await rejects(renewAccess(v.ctx(), info(v)), /old key is unchanged/);
  assert.deepEqual([v.keys.size, [...v.secrets.values()][0]!.value], [1, old]);
});

test('turn off: revoked, unbound and deleted; another person’s key is only unbound', async () => {
  const w = world({ config: { settleMinutes: 9 } });
  await createAccess(w.ctx());
  const off: unknown[] = [];
  assert.deepEqual(await turnOff(w.call, async (p) => { off.push(p); }, COMPANY, info(w)), {});
  assert.deepEqual([w.keys.size, w.secrets.size, w.config, off.length], [0, 0, { settleMinutes: 9 }, 1]);

  const v = world();
  await createAccess(v.ctx());
  const before = info(v);
  v.user = 'ben';
  assert.match((await turnOff(v.call, async () => {}, COMPANY, before)).warning!, /created by ann/);
  assert.deepEqual([v.keys.size, v.secrets.size, v.config], [1, 0, {}]);
});

const okTest = async () => {};
const failTest = (code: string) => async () => { throw new Error(`[${code}] nope`); };

test('gateway: a shared key is reused; a pasted key is stored once and removed again on failure', async () => {
  const w = world();
  w.secrets.set('shared', { name: 'ai-grant-1', value: 'shared-secret-value' });
  await connectGateway(w.call, okTest, COMPANY, { origin: 'https://gw.example', secretId: 'shared' });
  assert.deepEqual([w.config.omnirouteUrl, w.config.omnirouteKeyOrigin, refOf(w.config.omnirouteKey)], ['https://gw.example', 'https://gw.example', 'shared']);
  await disconnectGateway(w.call, okTest, COMPANY);
  assert.deepEqual([w.config, w.secrets.has('shared')], [{}, true], 'a key the plugin did not create stays');

  const before = { settleMinutes: 3 };
  for (const [code, message] of [['omniroute_key_rejected', /did not accept this key\. Nothing was saved/], ['unreachable', /Could not reach gw\.example from the Paperclip server.*Nothing was saved/], ['bad_response', /answered, but not with a model list/], ['http_404', /not with a model list/]] as const) {
    const v = world({ config: { ...before } });
    await rejects(connectGateway(v.call, failTest(code), COMPANY, { origin: 'https://gw.example', pastedKey: 'pasted-secret-value' }), message);
    assert.deepEqual([v.secrets.size, v.config], [0, before]);
  }
  const v = world(); v.fail.config = 500;
  await rejects(connectGateway(v.call, okTest, COMPANY, { origin: 'https://gw.example', pastedKey: 'pasted-secret-value' }), /Nothing was changed/);
  assert.equal(v.secrets.size, 0);

  const u = world();
  await connectGateway(u.call, okTest, COMPANY, { origin: 'https://gw.example', pastedKey: ' pasted ' });
  assert.deepEqual([...u.secrets.values()], [{ name: GATEWAY_SECRET, value: 'pasted' }]);
  await connectGateway(u.call, okTest, COMPANY, { origin: 'https://gw.example', pastedKey: 'newer' });
  assert.deepEqual([...u.secrets.values()].map((s) => s.value), ['newer'], 'the replaced key is deleted');
  await disconnectGateway(u.call, okTest, COMPANY);
  assert.equal(u.secrets.size, 0);

  const x = world({ instanceAdmin: false });
  await rejects(connectGateway(x.call, okTest, COMPANY, { origin: 'https://gw.example', pastedKey: 'k' }), /instance admin/);
  x.nothingLeft();
});

test('gateway choice: the connection seen on recent runs, else every gateway connection', () => {
  const make = (id: string, kind: string, name = id): Connection => ({ id, grantId: `g-${id}`, name, ownership: 'shared', routing: { kind, baseUrl: 'https://gw.example/v1' } });
  const all = [make('a', 'gateway'), make('b', 'local'), make('c', 'openrouter'), { ...make('d', 'gateway'), status: 'revoked' }];
  assert.deepEqual(offeredGateways(all, ['b']).map((c) => c.id), ['b']);
  assert.deepEqual(offeredGateways(all, ['gone']).map((c) => c.id), ['a', 'b']);
});

test('what the page shows for a failed step is the message itself, not a generic one', async () => {
  const w = world();
  w.fail.secret = 500;
  const error = await createAccess(w.ctx()).catch((e) => e);
  assert.deepEqual(errorText(error), { code: '', message: 'The key could not be saved as a secret, so it was revoked. Nothing was changed.' });
  assert.match(errorText({ code: 'UNKNOWN', message: 'Viewer access is read-only' }).message, /role in this company is viewer/);
  assert.deepEqual(errorText(new Error('[unreachable] Could not reach it.')), { code: 'unreachable', message: 'Could not reach it.' });
});

test('page hint: loopback ports and only an https origin, with the health the page saw', async () => {
  const w = world();
  const plain = await pageHint(w.call, { protocol: 'http:', port: '8080', origin: 'http://host.example:8080' });
  assert.equal(plain.candidates[0], 'http://127.0.0.1:8080');
  assert.ok(plain.candidates.includes('http://127.0.0.1:3110') && !plain.candidates.includes('http://host.example:8080'));
  assert.deepEqual([plain.bootId, plain.commit], ['b1', 'c1']);
  assert.ok((await pageHint(w.call, { protocol: 'https:', port: '', origin: 'https://p.example' })).candidates.includes('https://p.example'));
});

test('subscription fees: active USD accounts, summed per provider', () => {
  const account = (provider: string, monthlyCents: string | number | null, currency = 'USD', status = 'active') => ({ provider, price: { monthlyCents, currency, status } });
  assert.deepEqual(paperclipFees({ accounts: [account('anthropic', '10000.0000000'), account('anthropic', 2000), account('openai', 500, 'EUR'), account('openai', 700, 'USD', 'cancelled'), account('x', null)] }), { anthropic: '12000.0000000' });
  assert.deepEqual(paperclipFees(null), {});
});
