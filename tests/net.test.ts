import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseOrigin, trustedFetch } from '../src/net/trusted-fetch.ts';
import { credentialProblem } from '../src/ledger/client.ts';
import { fetchOmniRoute } from '../src/sources/omniroute.ts';
import { fakeOmniRoute, TOKEN, type FakeOmni } from './fakes.ts';

let omni: FakeOmni;
before(async () => { omni = await fakeOmniRoute(); });
after(async () => { await omni.stop(); });

test('origins: https anywhere, http only for loopback, nothing but the origin', () => {
  assert.equal(parseOrigin('https://gateway.example.com/'), 'https://gateway.example.com');
  assert.equal(parseOrigin('http://127.0.0.1:3100'), 'http://127.0.0.1:3100');
  assert.equal(parseOrigin('http://[::1]:3100'), 'http://[::1]:3100');
  for (const bad of ['http://gateway.example.com', 'http://127.0.0.1.example.com', 'https://u:p@example.com', 'https://example.com/v1', 'https://example.com?x=1', 'https://example.com/#a', 'ftp://example.com', 'nonsense', '']) {
    assert.throws(() => parseOrigin(bad), /bad_address/, bad);
  }
});

test('a saved key is not used after its address changes', () => {
  const ref = { type: 'secret_ref' };
  assert.equal(credentialProblem('https://a.example', ref, 'https://a.example'), null);
  assert.equal(credentialProblem('https://b.example', ref, 'https://a.example'), 'address_changed');
  assert.equal(credentialProblem('https://b.example', ref, null), 'address_changed');
  assert.equal(credentialProblem(null, ref, null), 'not_configured');
});

test('only listed paths and methods are sent', async () => {
  for (const [m, p] of [['GET', '/v1/chat/completions'], ['POST', '/v1/models'], ['GET', '//evil.example/v1/models'], ['GET', '/v1/models?x=1']] as const) {
    await assert.rejects(trustedFetch('omniroute', omni.origin, m, p, 't'), /path_not_allowed/);
  }
  assert.equal(omni.hits, 0);
});

test('OmniRoute: models, rejected key, redirect, oversized body, timeout', async () => {
  omni.mode = 'ok';
  assert.equal((await fetchOmniRoute(omni.origin, TOKEN.omniroute)).length, 5);
  omni.mode = '401';
  await assert.rejects(fetchOmniRoute(omni.origin, TOKEN.omniroute), /omniroute_key_rejected/);
  omni.mode = 'redirect';
  await assert.rejects(fetchOmniRoute(omni.origin, TOKEN.omniroute), /unreachable/);
  omni.mode = 'huge';
  await assert.rejects(trustedFetch('omniroute', omni.origin, 'GET', '/v1/models', TOKEN.omniroute, undefined, { maxBytes: 100 }), /response_too_large/);
  omni.mode = 'slow';
  await assert.rejects(trustedFetch('omniroute', omni.origin, 'GET', '/v1/models', TOKEN.omniroute, undefined, { timeoutMs: 100 }), /timeout/);
});

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : [join(dir, d.name)]));

test('source scan: fetch is called only by the trusted module and the UI API module', () => {
  const src = new URL('../src', import.meta.url).pathname;
  const callers = files(src).filter((f) => /(?<![.\w])fetch\(/.test(readFileSync(f, 'utf8').replace(/fetch\(\): Promise/g, ''))).map((f) => f.slice(src.length + 1)).sort();
  assert.deepEqual(callers, ['net/trusted-fetch.ts', 'ui/api.ts']);
  assert.deepEqual(files(src).filter((f) => /\/ui\//.test(f) && /\bconsole\.|localStorage|sessionStorage/.test(readFileSync(f, 'utf8'))), []);
});
