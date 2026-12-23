import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gatewayAddress, isPrivateIp } from '../src/net/address.ts';
import { listenersOf, parseProcNet, toListeners } from '../src/net/self-address.ts';
import { parseOrigin } from '../src/net/trusted-fetch.ts';
import { probeHealth, sameServer } from '../src/ledger/client.ts';

const HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
const row = (local: string, state: string, inode: string) => `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;

test('/proc socket tables: only listeners, IPv4, IPv6 and mapped addresses', () => {
  const sockets = parseProcNet(HEADER + row('0100007F:0C1C', '0A', '11') + row('00000000:1F90', '0A', '12') + row('0100007F:1F91', '01', '13')
    + row('00000000000000000000000001000000:0C1D', '0A', '14') + row('0000000000000000FFFF00000100007F:0C1E', '0A', '15'));
  assert.deepEqual(sockets.map((s) => [s.address, s.port]), [['127.0.0.1', 3100], ['0.0.0.0', 8080], ['::1', 3101], ['127.0.0.1', 3102]]);
});

test('wildcard becomes loopback; another address only if it belongs to this machine', () => {
  const own = new Set(['192.168.5.4']);
  const sock = (address: string, port = 3100) => ({ address, port, inode: '1' });
  assert.deepEqual(toListeners([sock('0.0.0.0')], own), [{ origin: 'http://127.0.0.1:3100', own: false }]);
  assert.deepEqual(toListeners([sock('::')], own).map((l) => l.origin), ['http://127.0.0.1:3100', 'http://[::1]:3100']);
  assert.deepEqual(toListeners([sock('192.168.5.4')], own), [{ origin: 'http://192.168.5.4:3100', own: true }]);
  assert.deepEqual(toListeners([sock('192.168.5.9')], own), []);
  assert.deepEqual(toListeners([sock('192.168.5.4'), sock('127.0.0.1', 9)], own).map((l) => l.own), [false, true], 'loopback first');
});

test('the listeners of a real process are found', { skip: process.platform !== 'linux' }, async () => {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  assert.ok(listenersOf(process.pid).some((l) => l.origin === `http://127.0.0.1:${port}`));
  assert.deepEqual(listenersOf(1), []);
  assert.deepEqual(listenersOf(process.pid, '/nowhere'), []);
  server.close();
});

test('plain http: private IP only for a gateway, own address only when read from the server', () => {
  assert.ok(isPrivateIp('10.1.2.3') && isPrivateIp('172.31.0.1') && isPrivateIp('192.168.1.1') && isPrivateIp('[fd12::1]'));
  assert.ok(!isPrivateIp('172.32.0.1') && !isPrivateIp('8.8.8.8') && !isPrivateIp('gateway.local'));
  assert.equal(parseOrigin('http://10.0.0.5:8080', { target: 'omniroute' }), 'http://10.0.0.5:8080');
  assert.throws(() => parseOrigin('http://10.0.0.5:8080', { target: 'paperclip' }), /bad_address/);
  assert.throws(() => parseOrigin('http://203.0.113.9', { target: 'paperclip', own: true }), /bad_address/);
  assert.throws(() => parseOrigin('http://gateway.example.com', { target: 'omniroute' }), /bad_address/);
});

test('a connection address: /v1 is removed, another path is refused', () => {
  assert.deepEqual(gatewayAddress('https://gateway.example.com/v1'), { ok: true, origin: 'https://gateway.example.com', plaintext: false });
  assert.deepEqual(gatewayAddress('gateway.example.com'), { ok: true, origin: 'https://gateway.example.com', plaintext: false });
  assert.deepEqual(gatewayAddress('http://192.168.1.20:20128/v1/'), { ok: true, origin: 'http://192.168.1.20:20128', plaintext: true });
  assert.deepEqual(gatewayAddress('https://example.com/api/v1'), { ok: false, problem: 'path' });
  assert.deepEqual(gatewayAddress('http://gateway.example.com'), { ok: false, problem: 'insecure' });
  assert.deepEqual(gatewayAddress('https://a:b@example.com'), { ok: false, problem: 'credentials' });
});

test('health: no token is sent, and only a Paperclip-shaped answer counts', async () => {
  let answer: [number, string] = [200, '{}'];
  const auth: (string | undefined)[] = [];
  const server = createServer((req, res) => { auth.push(req.headers.authorization); res.writeHead(answer[0]); res.end(answer[1]); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  for (const bad of [[200, '{}'], [200, '{"status":"ok"}'], [200, '<html>Sign in</html>'], [503, '{"status":"unhealthy","bootId":"x"}'], [302, '']] as [number, string][]) {
    answer = bad;
    assert.equal(await probeHealth(origin), null, bad[1]);
  }
  answer = [200, '{"status":"ok","deploymentMode":"authenticated","commit":"abc"}'];
  assert.deepEqual(await probeHealth(origin), { bootId: null, commit: 'abc' });
  assert.ok(auth.every((a) => a === undefined));
  server.close();
  assert.ok(sameServer({ bootId: 'b', commit: 'x' }, { bootId: 'b', commit: 'y' }));
  assert.ok(!sameServer({ bootId: 'b', commit: 'x' }, { bootId: 'c', commit: 'x' }));
  assert.ok(sameServer({ bootId: null, commit: 'x' }, { bootId: 'c', commit: 'x' }));
  assert.ok(!sameServer({ bootId: null, commit: null }, { commit: null }));
});
