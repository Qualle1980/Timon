/**
 * Egress proxy mode `allow` (Zaun-Bauplan S3): only hostnames on `allowHosts`
 * are dialled; everything else, and every IP literal (including private /
 * loopback / link-local, even when listed), answers 403 and is journaled.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createNetServer, connect as netConnect, type AddressInfo, type LookupFunction } from 'node:net';
import { once } from 'node:events';
import {
  createEgressProxy,
  egressAllowDecision,
  type EgressRecord,
} from './proxy.js';
import { EgressSchema, TimonConfigSchema } from '../config/schema.js';

const MISSION = 'allow-mission';
const TOKEN = 'tok-allow-0123456789abcdefSECRET';

function basic(missionId: string, token: string): string {
  return `Basic ${Buffer.from(`${missionId}:${token}`).toString('base64')}`;
}

async function connectThrough(
  proxyPort: number,
  authority: string,
  authorization?: string,
): Promise<{ statusLine: string; socket: import('node:net').Socket }> {
  const socket = netConnect({ host: '127.0.0.1', port: proxyPort });
  await once(socket, 'connect');
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authorization ? `Proxy-Authorization: ${authorization}\r\n` : ''}\r\n`);
  let buffered = '';
  while (!buffered.includes('\r\n\r\n')) {
    const [chunk] = await once(socket, 'data') as [Buffer];
    buffered += chunk.toString();
  }
  return { statusLine: buffered.split('\r\n')[0]!, socket };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !predicate(); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(predicate(), 'condition never met');
}

/** Resolves `allowed.test` to the loopback so a listed host can hit a local target without the internet. */
const localLookup: LookupFunction = ((hostname: string, opts: unknown, cb?: unknown) => {
  const options = typeof opts === 'object' && opts !== null ? opts as { all?: boolean } : {};
  const callback = (typeof opts === 'function' ? opts : cb) as (...args: unknown[]) => void;
  const fail = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
  if (hostname !== 'allowed.test') {
    if (options.all) callback(fail, []);
    else callback(fail, '', 4);
    return;
  }
  if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
  else callback(null, '127.0.0.1', 4);
}) as LookupFunction;

test('schema: mode allow accepts allowHosts; defaults stay off with an empty list', () => {
  assert.deepEqual(TimonConfigSchema.parse({}).host.isolation.egress, {
    mode: 'off',
    host: '127.0.0.1',
    port: 0,
    allowHosts: [],
  });
  const parsed = EgressSchema.parse({ mode: 'allow', allowHosts: ['api.example.com', 'Registry.NPMJS.org.'] });
  assert.equal(parsed.mode, 'allow');
  assert.deepEqual(parsed.allowHosts, ['api.example.com', 'Registry.NPMJS.org.']);
  assert.equal(EgressSchema.safeParse({ mode: 'allow' }).success, true);
  assert.equal(EgressSchema.safeParse({ mode: 'block' }).success, false);
});

test('egressAllowDecision: unlisted hostname, IP literals and private targets are denied even when listed', () => {
  assert.equal(egressAllowDecision('api.example.com', ['api.example.com']), null);
  assert.equal(egressAllowDecision('API.Example.COM.', ['api.example.com']), null);
  assert.equal(egressAllowDecision('evil.example', ['api.example.com']), 'not_allowed');
  assert.equal(egressAllowDecision('8.8.8.8', ['8.8.8.8']), 'ip_literal');
  assert.equal(egressAllowDecision('192.168.1.10', ['192.168.1.10']), 'private_target');
  assert.equal(egressAllowDecision('127.0.0.1', ['127.0.0.1']), 'private_target');
  assert.equal(egressAllowDecision('::1', ['::1']), 'private_target');
  assert.equal(egressAllowDecision('169.254.169.254', []), 'private_target');
  assert.equal(egressAllowDecision('localhost', ['localhost']), 'private_target');
});

test('allow mode: CONNECT to an unlisted host is 403 and journaled with the reason', async () => {
  const records: EgressRecord[] = [];
  const proxy = createEgressProxy({
    authenticate: (missionId, token) => missionId === MISSION && token === TOKEN,
    authorize: (target) => egressAllowDecision(target.host, ['allowed.test']),
    onRecord: (record) => records.push(record),
    lookup: localLookup,
  });
  const address = await proxy.listen('127.0.0.1', 0);
  after(() => proxy.close());

  const { statusLine, socket } = await connectThrough(address.port, 'evil.example:443', basic(MISSION, TOKEN));
  socket.destroy();
  assert.match(statusLine, /^HTTP\/1\.1 403 /);
  await waitFor(() => records.length === 1);
  assert.equal(records[0]!.method, 'CONNECT');
  assert.equal(records[0]!.host, 'evil.example');
  assert.equal(records[0]!.port, 443);
  assert.equal(records[0]!.status, 403);
  assert.equal(records[0]!.error, 'not_allowed');
});

test('allow mode: a listed hostname reaches a local target with 200', async () => {
  let echoHits = 0;
  const echo = createNetServer((socket) => {
    echoHits += 1;
    socket.pipe(socket);
  });
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  after(() => echo.close());
  const echoPort = (echo.address() as AddressInfo).port;

  const records: EgressRecord[] = [];
  const proxy = createEgressProxy({
    authenticate: (missionId, token) => missionId === MISSION && token === TOKEN,
    authorize: (target) => egressAllowDecision(target.host, ['allowed.test']),
    onRecord: (record) => records.push(record),
    lookup: localLookup,
  });
  const address = await proxy.listen('127.0.0.1', 0);
  after(() => proxy.close());

  const { statusLine, socket } = await connectThrough(address.port, `allowed.test:${echoPort}`, basic(MISSION, TOKEN));
  assert.match(statusLine, /^HTTP\/1\.1 200 /);
  socket.write('ping');
  const [chunk] = await once(socket, 'data') as [Buffer];
  assert.equal(chunk.toString(), 'ping');
  socket.end();
  await waitFor(() => records.length === 1);
  assert.equal(echoHits, 1);
  assert.equal(records[0]!.status, 200);
  assert.equal(records[0]!.host, 'allowed.test');
  assert.equal(records[0]!.error, undefined);
});

test('allow mode: IP literals and private targets are 403 even when listed', async () => {
  const echo = createNetServer((socket) => socket.pipe(socket));
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  after(() => echo.close());
  const echoPort = (echo.address() as AddressInfo).port;

  const records: EgressRecord[] = [];
  const proxy = createEgressProxy({
    authenticate: (missionId, token) => missionId === MISSION && token === TOKEN,
    authorize: (target) => egressAllowDecision(target.host, ['127.0.0.1', '8.8.8.8', '192.168.0.1', '::1']),
    onRecord: (record) => records.push(record),
  });
  const address = await proxy.listen('127.0.0.1', 0);
  after(() => proxy.close());

  for (const [host, reason] of [
    ['127.0.0.1', 'private_target'],
    ['192.168.0.1', 'private_target'],
    ['8.8.8.8', 'ip_literal'],
  ] as const) {
    records.length = 0;
    const { statusLine, socket } = await connectThrough(address.port, `${host}:${echoPort}`, basic(MISSION, TOKEN));
    socket.destroy();
    assert.match(statusLine, /^HTTP\/1\.1 403 /, host);
    await waitFor(() => records.length === 1);
    assert.equal(records[0]!.status, 403, host);
    assert.equal(records[0]!.error, reason, host);
  }
});

test('allow mode: absolute-form HTTP to an unlisted host is 403 and journaled', async () => {
  const site = createHttpServer((_req, res) => { res.end('no'); });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  after(() => site.close());
  const sitePort = (site.address() as AddressInfo).port;

  const records: EgressRecord[] = [];
  const proxy = createEgressProxy({
    authenticate: (missionId, token) => missionId === MISSION && token === TOKEN,
    authorize: (target) => egressAllowDecision(target.host, ['allowed.test']),
    onRecord: (record) => records.push(record),
    lookup: localLookup,
  });
  const address = await proxy.listen('127.0.0.1', 0);
  after(() => proxy.close());

  const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: address.port,
      path: `http://evil.example:${sitePort}/x`,
      headers: { 'Proxy-Authorization': basic(MISSION, TOKEN) },
      agent: false,
    }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => { text += chunk.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(answer.status, 403);
  await waitFor(() => records.length === 1);
  assert.equal(records[0]!.status, 403);
  assert.equal(records[0]!.error, 'not_allowed');
  assert.equal(records[0]!.host, 'evil.example');
});

test('without authorize (log behaviour): CONNECT to a loopback IP still gets through', async () => {
  const echo = createNetServer((socket) => socket.pipe(socket));
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  after(() => echo.close());
  const echoPort = (echo.address() as AddressInfo).port;

  const records: EgressRecord[] = [];
  const proxy = createEgressProxy({
    authenticate: (missionId, token) => missionId === MISSION && token === TOKEN,
    onRecord: (record) => records.push(record),
  });
  const address = await proxy.listen('127.0.0.1', 0);
  after(() => proxy.close());

  const { statusLine, socket } = await connectThrough(address.port, `127.0.0.1:${echoPort}`, basic(MISSION, TOKEN));
  assert.match(statusLine, /^HTTP\/1\.1 200 /);
  socket.destroy();
  await waitFor(() => records.length === 1);
  assert.equal(records[0]!.status, 200);
});
