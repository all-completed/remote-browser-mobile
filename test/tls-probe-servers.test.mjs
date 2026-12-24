// The TLS probe's own ruler: does it read the negotiated group correctly off the wire?
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import tls from 'node:tls';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, HYBRID } from '../scripts/tls-probe/servers.mjs';
import { makeCerts } from '../scripts/tls-probe/certs.mjs';

let dir, certs, ca, hybrid, classical;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tls-probe-'));
  certs = makeCerts(dir);
  ca = readFileSync(certs.caPem);
  hybrid = await startServer({ ...certs.trusted, groups: `${HYBRID}:X25519:P-256` });
  classical = await startServer({ ...certs.trusted, groups: 'X25519:P-256' });
});
after(() => { hybrid.close(); classical.close(); rmSync(dir, { recursive: true, force: true }); });

const get = (port, opts = {}) => new Promise((resolve, reject) => {
  let body = '';
  const s = tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca, ...opts }, () => s.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n'));
  s.on('data', (d) => { body += d; }).on('end', () => resolve(body)).on('error', reject);
});

test('hybrid client + hybrid server is recorded as X25519MLKEM768', async () => {
  assert.match(await get(hybrid.port, { ecdhCurve: `${HYBRID}:X25519` }), /200 OK/);
  assert.deepEqual(hybrid.records.at(-1), { sni: 'localhost', offered: [HYBRID, 'X25519'], group: HYBRID, tls: '1.3', retried: false });
});

test('classical client on the hybrid server is recorded as classical', async () => {
  await get(hybrid.port, { ecdhCurve: 'X25519' });
  assert.equal(hybrid.records.at(-1).group, 'X25519');
});

test('hybrid client falls back on the classical server', async () => {
  assert.match(await get(classical.port, { ecdhCurve: `${HYBRID}:X25519` }), /200 OK/);
  assert.equal(classical.records.at(-1).group, 'X25519');
});

test('the group is read through a HelloRetryRequest and from TLS 1.2', async () => {
  await get(classical.port, { ecdhCurve: 'P-521:P-256' });
  assert.equal(classical.records.at(-1).group, 'P-256');
  assert.equal(classical.records.at(-1).retried, true);
  await get(hybrid.port, { ecdhCurve: 'P-256', maxVersion: 'TLSv1.2' });
  assert.equal(hybrid.records.at(-1).group, 'P-256');
  assert.equal(hybrid.records.at(-1).tls, '1.2');
});
