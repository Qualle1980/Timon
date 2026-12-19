import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import {
  httpsTransport, upstreamCheck, upstreamReleases, upstreamSearch, UPSTREAM_NOTES_MAX_CHARS, UPSTREAM_RELEASES_MAX_BYTES, validRepo,
  type UpstreamCheckBlocked, type UpstreamCheckOk, type UpstreamDeps, type UpstreamTransport, type UpstreamTransportRequest,
} from './general-upstream.js';
import type { AddressLookup } from './plugins/net-guard.js';

// Self-signed test-only certificate for api.github.com (EC P-256, valid until 2126). It is
// trusted only through the `ca` option of the test transport, never by the system.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgyVUPWRuYH1OfLcir
08GpBzpLSUKG5kQ7eMHVERuhN3ihRANCAAQe7fQqHW4BcdV0rnlOh6V1JpudsvDo
UpWJlHQLJEhwnzAhqUCFUTIwQ2AjPcFbicPPwG/u1Pepuos0GnSGG0EE
-----END PRIVATE KEY-----`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBpTCCAUqgAwIBAgIUHEAXU0aVlxa8envNs9KpJW5/3m0wCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOYXBpLmdpdGh1Yi5jb20wIBcNMjYxMTI3MjMwNzIzWhgPMjEy
NjExMDMyMzA3MjNaMBkxFzAVBgNVBAMMDmFwaS5naXRodWIuY29tMFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAEHu30Kh1uAXHVdK55ToeldSabnbLw6FKViZR0CyRI
cJ8wIalAhVEyMENgIz3BW4nDz8Bv7tT3qbqLNBp0hhtBBKNuMGwwHQYDVR0OBBYE
FMP7RIyxzHE5lGhadUCne7BkNmAKMB8GA1UdIwQYMBaAFMP7RIyxzHE5lGhadUCn
e7BkNmAKMA8GA1UdEwEB/wQFMAMBAf8wGQYDVR0RBBIwEIIOYXBpLmdpdGh1Yi5j
b20wCgYIKoZIzj0EAwIDSQAwRgIhAKNG2auRfMU9RXDGMdH+Sx0OMe+I0Xmc5W7H
9RYyurKjAiEA0YwsFoexrakHXwPAwsgkujRLsSpoWBodDYqKCvJKIAc=
-----END CERTIFICATE-----`;

const PUBLIC_IP = '140.82.112.6';

/** Lookup from a fixed table; records every name asked. */
function fixedLookup(table: Record<string, string[]>): AddressLookup & { asked: string[] } {
  const asked: string[] = [];
  const fn = (async (hostname: string) => {
    asked.push(hostname);
    const answers = table[hostname];
    if (!answers) throw new Error('ENOTFOUND');
    return answers.map((address) => ({ address, family: address.includes(':') ? 6 as const : 4 as const }));
  }) as AddressLookup & { asked: string[] };
  fn.asked = asked;
  return fn;
}

const publicLookup = () => fixedLookup({
  'api.github.com': [PUBLIC_IP],
  'github.com': [PUBLIC_IP],
  'raw.githubusercontent.com': ['185.199.108.133'],
  'registry.npmjs.org': ['104.16.0.35'],
});

type Reply = { status?: number; headers?: IncomingHttpHeaders; body?: string | Buffer | Readable };

/** Fake transport: answers by `host + path`, records every request it was handed. */
function fakeTransport(route: (url: URL, req: UpstreamTransportRequest) => Reply | Promise<Reply>): UpstreamTransport & { calls: UpstreamTransportRequest[] } {
  const calls: UpstreamTransportRequest[] = [];
  const fn = (async (req: UpstreamTransportRequest) => {
    calls.push(req);
    const reply = await route(req.url, req);
    const body = reply.body instanceof Readable ? reply.body : Readable.from(reply.body === undefined ? [] : [Buffer.from(reply.body)]);
    return { status: reply.status ?? 200, headers: { 'content-type': 'application/json', ...reply.headers }, body };
  }) as UpstreamTransport & { calls: UpstreamTransportRequest[] };
  fn.calls = calls;
  return fn;
}

const neverCalled = () => fakeTransport(() => { throw new Error('transport must not be called'); });

function assertBlocked(result: unknown, pattern?: RegExp): asserts result is UpstreamCheckBlocked {
  const r = result as UpstreamCheckBlocked;
  assert.equal(r.blocked, true, `expected blocked, got ${JSON.stringify(result)}`);
  if (pattern) assert.match(r.detail, pattern);
}

// --- upstreamCheck: destination rules ---

test('http URL is blocked without DNS or connection', async () => {
  const lookup = publicLookup();
  const transport = neverCalled();
  assertBlocked(await upstreamCheck('http://api.github.com/', { lookup, transport }), /protocol/);
  assert.deepEqual(lookup.asked, []);
  assert.equal(transport.calls.length, 0);
});

test('host not on the allowlist is blocked without DNS; allowHosts overrides the list', async () => {
  const lookup = fixedLookup({ 'example.com': ['93.184.216.34'], 'api.github.com': [PUBLIC_IP] });
  const transport = fakeTransport(() => ({ headers: { 'content-type': 'text/plain' }, body: 'hi' }));
  assertBlocked(await upstreamCheck('https://example.com/', { lookup, transport }), /allowlist/);
  assertBlocked(await upstreamCheck('https://api.github.com.evil.example/', { lookup, transport }), /allowlist/);
  assertBlocked(await upstreamCheck('https://user:pw@api.github.com/', { lookup, transport }), /credentials/);
  assertBlocked(await upstreamCheck('https://api.github.com:8443/', { lookup, transport }), /port/);
  assert.deepEqual(lookup.asked, []);
  assert.equal(transport.calls.length, 0);
  const ok = await upstreamCheck('https://example.com/', { lookup, transport, allowHosts: ['example.com'] });
  assert.equal((ok as UpstreamCheckOk).status, 200);
  assertBlocked(await upstreamCheck('https://api.github.com/', { lookup, transport, allowHosts: ['example.com'] }), /allowlist/);
});

test('host resolving to loopback, private, metadata, CGNAT or ::1 is blocked without connection', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fd00::1']) {
    const lookup = fixedLookup({ 'api.github.com': [ip] });
    const transport = neverCalled();
    assertBlocked(await upstreamCheck('https://api.github.com/x', { lookup, transport }), /blocked/);
    assert.equal(transport.calls.length, 0, ip);
  }
  // One bad answer among good ones blocks the whole hop.
  const mixed = fixedLookup({ 'api.github.com': [PUBLIC_IP, '10.0.0.1'] });
  const transport = neverCalled();
  assertBlocked(await upstreamCheck('https://api.github.com/', { lookup: mixed, transport }), /10\.0\.0\.1/);
  assert.equal(transport.calls.length, 0);
  // A name that does not resolve is blocked as well.
  assertBlocked(await upstreamCheck('https://github.com/', { lookup: fixedLookup({}), transport }), /resolve/);
});

test('the transport only gets the judged addresses', async () => {
  const transport = fakeTransport(() => ({ headers: { 'content-type': 'text/plain' }, body: 'ok' }));
  await upstreamCheck('https://github.com/a/b', { lookup: publicLookup(), transport });
  assert.deepEqual(transport.calls[0]!.addresses.map((entry) => entry.address), [PUBLIC_IP]);
});

// --- redirects ---

test('redirect to a host off the list is blocked before DNS for it', async () => {
  const lookup = fixedLookup({ 'github.com': [PUBLIC_IP], 'evil.example': ['93.184.216.34'] });
  const transport = fakeTransport((url) =>
    url.hostname === 'github.com' ? { status: 302, headers: { location: 'https://evil.example/steal' } } : { body: '{}' });
  assertBlocked(await upstreamCheck('https://github.com/x', { lookup, transport }), /evil\.example not on allowlist/);
  assert.deepEqual(lookup.asked, ['github.com']);
  assert.equal(transport.calls.length, 1);
});

test('redirect to an allowed host that resolves privately is blocked without connecting', async () => {
  const lookup = fixedLookup({ 'github.com': [PUBLIC_IP], 'raw.githubusercontent.com': ['192.168.1.10'] });
  const transport = fakeTransport(() => ({ status: 301, headers: { location: 'https://raw.githubusercontent.com/a' } }));
  assertBlocked(await upstreamCheck('https://github.com/x', { lookup, transport }), /192\.168\.1\.10/);
  assert.equal(transport.calls.length, 1);
  // Redirect to a downgrade (http) or straight to an IP literal is blocked too.
  const toHttp = fakeTransport(() => ({ status: 307, headers: { location: 'http://github.com/a' } }));
  assertBlocked(await upstreamCheck('https://github.com/x', { lookup, transport: toHttp }), /protocol/);
  const toIp = fakeTransport(() => ({ status: 308, headers: { location: 'https://169.254.169.254/latest' } }));
  assertBlocked(await upstreamCheck('https://github.com/x', { lookup, transport: toIp }), /allowlist/);
});

test('three redirects pass, four are blocked', async () => {
  const chain = (hops: number) => fakeTransport((url) => {
    const n = Number(url.searchParams.get('n') ?? '0');
    return n < hops ? { status: 302, headers: { location: `/r?n=${n + 1}` } } : { headers: { 'content-type': 'text/plain' }, body: `end ${n}` };
  });
  const three = chain(3);
  const ok = await upstreamCheck('https://github.com/r', { lookup: publicLookup(), transport: three });
  assert.equal((ok as UpstreamCheckOk).excerpt, 'end 3');
  assert.equal((ok as UpstreamCheckOk).finalUrl, 'https://github.com/r?n=3');
  assert.equal(three.calls.length, 4);
  const four = chain(4);
  assertBlocked(await upstreamCheck('https://github.com/r', { lookup: publicLookup(), transport: four }), /redirects/);
  assert.equal(four.calls.length, 4);
});

// --- limits ---

test('a body over 1 MB is aborted while reading', async () => {
  let produced = 0;
  const chunk = Buffer.alloc(64 * 1024, 0x61);
  const endless = new Readable({
    read() {
      produced += chunk.byteLength;
      this.push(produced > 8 * 1024 * 1024 ? null : chunk);
    },
  });
  const transport = fakeTransport(() => ({ headers: { 'content-type': 'text/plain' }, body: endless }));
  assertBlocked(await upstreamCheck('https://github.com/big', { lookup: publicLookup(), transport }), /larger than 1048576/);
  assert.ok(produced < 2 * 1024 * 1024, `read stopped early (${produced} bytes produced)`);
  assert.ok(endless.destroyed);
  // A declared length over the limit is refused before reading.
  const declared = fakeTransport(() => ({ headers: { 'content-type': 'text/plain', 'content-length': String(2 * 1024 * 1024) }, body: 'x' }));
  assertBlocked(await upstreamCheck('https://github.com/big', { lookup: publicLookup(), transport: declared }), /larger/);
  // Exactly 1 MB is fine.
  const exact = fakeTransport(() => ({ headers: { 'content-type': 'text/plain' }, body: Buffer.alloc(1024 * 1024, 0x62) }));
  const ok = await upstreamCheck('https://github.com/exact', { lookup: publicLookup(), transport: exact });
  assert.equal((ok as UpstreamCheckOk).bytes, 1024 * 1024);
  assert.equal((ok as UpstreamCheckOk).excerpt.length, 2000);
});

test('a wrong content type is refused; text/* and application/json pass', async () => {
  for (const type of ['application/octet-stream', 'image/png', 'application/zip', '']) {
    const transport = fakeTransport(() => ({ headers: { 'content-type': type }, body: 'x' }));
    assertBlocked(await upstreamCheck('https://github.com/f', { lookup: publicLookup(), transport }), /content-type/);
  }
  for (const type of ['text/html; charset=utf-8', 'TEXT/PLAIN', 'application/json; charset=utf-8']) {
    const transport = fakeTransport(() => ({ headers: { 'content-type': type }, body: 'x' }));
    assert.equal(((await upstreamCheck('https://github.com/f', { lookup: publicLookup(), transport })) as UpstreamCheckOk).status, 200, type);
  }
  const gzip = fakeTransport(() => ({ headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' }, body: 'x' }));
  assertBlocked(await upstreamCheck('https://github.com/f', { lookup: publicLookup(), transport: gzip }), /content-encoding/);
});

test('the deadline covers a hanging connection and a stalled body', async () => {
  const hanging: UpstreamTransport = () => new Promise(() => undefined);
  const started = Date.now();
  assertBlocked(await upstreamCheck('https://github.com/slow', { lookup: publicLookup(), transport: hanging, timeoutMs: 80 }), /timeout/);
  assert.ok(Date.now() - started < 2000);
  const stalled = new Readable({ read() { /* never pushes */ } });
  stalled.push('partial');
  const transport = fakeTransport(() => ({ headers: { 'content-type': 'text/plain' }, body: stalled }));
  assertBlocked(await upstreamCheck('https://github.com/slow', { lookup: publicLookup(), transport, timeoutMs: 80 }), /timeout/);
  assert.ok(stalled.destroyed);
  // The signal handed to the transport is aborted at the deadline.
  let seen: AbortSignal | undefined;
  const watching: UpstreamTransport = ({ signal }) => { seen = signal; return new Promise(() => undefined); };
  await upstreamCheck('https://github.com/slow', { lookup: publicLookup(), transport: watching, timeoutMs: 50 });
  assert.equal(seen?.aborted, true);
});

test('no cookie or authorization header goes out; fixed user agent, GET only', async () => {
  const transport = fakeTransport(() => ({ status: 302, headers: { location: 'https://raw.githubusercontent.com/a', 'set-cookie': 'sid=1' } }));
  await upstreamCheck('https://github.com/x', { lookup: publicLookup(), transport });
  assert.ok(transport.calls.length >= 2, 'followed the redirect');
  for (const call of transport.calls) {
    const names = Object.keys(call.headers).map((name) => name.toLowerCase());
    assert.ok(!names.includes('cookie'));
    assert.ok(!names.includes('authorization'));
    assert.ok(!names.includes('proxy-authorization'));
    assert.equal(call.headers['user-agent'], 'timon-general');
  }
});

test('a network failure is reported, not thrown', async () => {
  const failing: UpstreamTransport = async () => { throw new Error('ECONNRESET'); };
  const result = await upstreamCheck('https://github.com/x', { lookup: publicLookup(), transport: failing });
  assert.deepEqual(result, { url: 'https://github.com/x', blocked: false, error: 'network_error', detail: 'ECONNRESET' });
});

test('check result carries status, type, size, time and a 2000-character excerpt', async () => {
  const transport = fakeTransport(() => ({ status: 404, headers: { 'content-type': 'text/html' }, body: 'not found' }));
  const result = await upstreamCheck('https://github.com/missing', { lookup: publicLookup(), transport, now: () => new Date('2026-11-28T10:00:00Z') });
  assert.deepEqual(result, {
    url: 'https://github.com/missing', finalUrl: 'https://github.com/missing', status: 404, contentType: 'text/html',
    bytes: 9, fetchedAt: '2026-11-28T10:00:00.000Z', excerpt: 'not found',
  });
});

// --- the real https transport against a local server ---

let server: Server;
let port = 0;
let lastHeaders: IncomingHttpHeaders = {};
let lastMethod = '';
before(async () => {
  server = createServer({ key: TEST_KEY, cert: TEST_CERT }, (req, res) => {
    lastHeaders = req.headers;
    lastMethod = req.method ?? '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ host: req.headers.host, path: req.url }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

test('https transport connects to the pinned address only, with SNI and clean headers', async () => {
  const transport = httpsTransport({ ca: TEST_CERT, port });
  const response = await transport({
    url: new URL('https://api.github.com/search/repositories?q=x'),
    addresses: [{ address: '127.0.0.1', family: 4 }],
    headers: { 'user-agent': 'timon-general', accept: 'application/json', 'accept-encoding': 'identity' },
    signal: new AbortController().signal,
  });
  const chunks: Buffer[] = [];
  for await (const chunk of response.body) chunks.push(chunk as Buffer);
  const echoed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { host: string; path: string };
  assert.equal(response.status, 200);
  assert.match(echoed.host, /^api\.github\.com/);
  assert.equal(echoed.path, '/search/repositories?q=x');
  assert.equal(lastMethod, 'GET');
  assert.equal(lastHeaders['user-agent'], 'timon-general');
  assert.equal(lastHeaders.cookie, undefined);
  assert.equal(lastHeaders.authorization, undefined);
});

test('https transport rejects a certificate it does not trust', async () => {
  const transport = httpsTransport({ port });
  await assert.rejects(transport({
    url: new URL('https://api.github.com/'),
    addresses: [{ address: '127.0.0.1', family: 4 }],
    headers: { 'user-agent': 'timon-general' },
    signal: new AbortController().signal,
  }));
});

// --- upstreamSearch ---

function searchTransport(overrides: Partial<Record<'repos' | 'code' | 'npm', Reply>> = {}) {
  return fakeTransport((url) => {
    if (url.pathname === '/search/repositories') {
      return overrides.repos ?? { body: JSON.stringify({
        total_count: 42,
        items: Array.from({ length: 7 }, (_, i) => ({ full_name: `o/r${i}`, html_url: `https://github.com/o/r${i}`, updated_at: '2026-11-01T00:00:00Z' })),
      }) };
    }
    if (url.pathname === '/search/code') {
      return overrides.code ?? { body: JSON.stringify({
        total_count: 3, items: [{ name: 'a.ts', path: 'src/a.ts', html_url: 'https://github.com/o/r/blob/main/src/a.ts', repository: { full_name: 'o/r' } }],
      }) };
    }
    return overrides.npm ?? { body: JSON.stringify({
      total: 2, objects: [{ package: { name: 'left-pad', version: '1.3.0', date: '2018-04-09T00:00:00Z', links: { npm: 'https://www.npmjs.com/package/left-pad' } } }],
    }) };
  });
}

const fixedNow = () => new Date('2026-11-28T12:00:00Z');

test('search validates the query list', async () => {
  const deps: UpstreamDeps = { lookup: publicLookup(), transport: neverCalled() };
  await assert.rejects(upstreamSearch([], deps), /non-empty/);
  await assert.rejects(upstreamSearch(['ab'], deps), /shorter/);
  await assert.rejects(upstreamSearch(['  ab  '], deps), /shorter/);
  await assert.rejects(upstreamSearch(['x'.repeat(201)], deps), /longer/);
  await assert.rejects(upstreamSearch(['aaa', 'bbb', 'ccc', 'ddd', 'eee', 'fff'], deps), /at most 5/);
  await assert.rejects(upstreamSearch([42 as unknown as string], deps), /not a string/);
});

test('search returns count and top 5 per source with the stand of each hit', async () => {
  const transport = searchTransport();
  const result = await upstreamSearch(['retry queue'], { lookup: publicLookup(), transport, now: fixedNow });
  assert.equal(result.length, 3);
  const [repos, code, npm] = result;
  assert.equal(repos!.source, 'github-repos');
  assert.equal(repos!.count, 42);
  assert.equal(repos!.top.length, 5);
  assert.deepEqual(repos!.top[0], { name: 'o/r0', url: 'https://github.com/o/r0', updatedAt: '2026-11-01T00:00:00Z' });
  assert.equal(code!.source, 'github-code');
  assert.deepEqual(code!.top, [{ name: 'o/r/src/a.ts', url: 'https://github.com/o/r/blob/main/src/a.ts' }]);
  assert.equal(npm!.source, 'npm');
  assert.deepEqual(npm!.top, [{ name: 'left-pad', url: 'https://www.npmjs.com/package/left-pad', version: '1.3.0', updatedAt: '2018-04-09T00:00:00Z' }]);
  for (const entry of result) {
    assert.equal(entry.query, 'retry queue');
    assert.equal(entry.error, undefined);
    assert.equal(entry.fetchedAt, '2026-11-28T12:00:00.000Z');
  }
  const urls = transport.calls.map((call) => call.url.href).sort();
  assert.deepEqual(urls, [
    'https://api.github.com/search/code?q=retry%20queue&per_page=5',
    'https://api.github.com/search/repositories?q=retry%20queue&per_page=5',
    'https://registry.npmjs.org/-/v1/search?text=retry%20queue&size=5',
  ]);
  for (const call of transport.calls) {
    assert.equal(call.headers['user-agent'], 'timon-general');
    assert.equal(call.headers.authorization, undefined);
  }
});

test('search: code search 401 is recorded as unauthenticated without aborting the rest', async () => {
  const transport = searchTransport({ code: { status: 401, body: JSON.stringify({ message: 'Requires authentication' }) } });
  const [repos, code, npm] = await upstreamSearch(['retry queue', 'backoff jitter'], { lookup: publicLookup(), transport });
  assert.deepEqual({ source: code!.source, count: code!.count, top: code!.top, error: code!.error },
    { source: 'github-code', count: 0, top: [], error: 'unauthenticated' });
  assert.equal(repos!.count, 42);
  assert.equal(npm!.count, 2);
  assert.equal(transport.calls.length, 6, 'both queries ran against all three sources');
});

test('search: rate limit maps to rate_limited', async () => {
  const limited: Reply = { status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: JSON.stringify({ message: 'API rate limit exceeded' }) };
  const transport = searchTransport({ repos: limited, code: limited, npm: { status: 429, body: '{}' } });
  const result = await upstreamSearch(['retry queue'], { lookup: publicLookup(), transport });
  assert.deepEqual(result.map((entry) => entry.error), ['rate_limited', 'rate_limited', 'rate_limited']);
  // 403 without an exhausted limit on repo search is a plain http error, on code search unauthenticated.
  const other = searchTransport({ repos: { status: 403, body: '{}' }, code: { status: 403, body: '{}' }, npm: { status: 500, body: '{}' } });
  const plain = await upstreamSearch(['retry queue'], { lookup: publicLookup(), transport: other });
  assert.deepEqual(plain.map((entry) => entry.error), ['http_403', 'unauthenticated', 'http_500']);
});

test('search: blocked destination and broken answers are recorded per source', async () => {
  const lookup = fixedLookup({ 'api.github.com': ['10.0.0.5'], 'registry.npmjs.org': ['104.16.0.35'] });
  const transport = searchTransport({ npm: { body: 'not json' } });
  const result = await upstreamSearch(['retry queue'], { lookup, transport });
  assert.deepEqual(result.map((entry) => entry.error), ['blocked_destination', 'blocked_destination', 'invalid_response']);
  assert.equal(transport.calls.length, 1, 'only npm was contacted');
  const offList = await upstreamSearch(['retry queue'], { lookup: publicLookup(), transport: neverCalled(), allowHosts: ['github.com'] });
  assert.deepEqual(offList.map((entry) => entry.error), ['blocked_destination', 'blocked_destination', 'blocked_destination']);
});

// --- upstreamReleases ---

test('releases: published ones only, newest first, through the guarded GET', async () => {
  const transport = fakeTransport((url) => {
    assert.equal(url.href, 'https://api.github.com/repos/ai-timon/timon/releases?per_page=5');
    return { body: JSON.stringify([
      { tag_name: 'v0.1.12', name: 'v0.1.12', published_at: '2026-11-28T21:14:47Z', html_url: 'https://github.com/ai-timon/timon/releases/tag/v0.1.12' },
      { tag_name: 'v0.1.14-rc', published_at: '2026-12-02T10:00:00Z', html_url: 'https://github.com/x', prerelease: true },
      { tag_name: 'v0.1.15', published_at: '2026-12-03T10:00:00Z', html_url: 'https://github.com/y', draft: true },
      { tag_name: 'v0.1.13', name: '', published_at: '2026-12-01T16:18:35Z', html_url: 'https://github.com/ai-timon/timon/releases/tag/v0.1.13' },
      { name: 'no tag' },
    ]) };
  });
  const read = await upstreamReleases('ai-timon/timon', { lookup: publicLookup(), transport });
  assert.ok(!('error' in read));
  assert.deepEqual(read.releases.map((r) => [r.tag, r.name]), [['v0.1.13', 'v0.1.13'], ['v0.1.12', 'v0.1.12']]);
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0]!.headers.authorization, undefined, 'no credentials are sent');
});

test('releases: the notes come with each release, cut to a bound; a missing or odd body is empty text', async () => {
  const transport = fakeTransport(() => ({ body: JSON.stringify([
    { tag_name: 'v2', published_at: '2026-12-02T10:00:00Z', html_url: 'https://github.com/o/r/releases/tag/v2', body: 'x'.repeat(UPSTREAM_NOTES_MAX_CHARS + 500) },
    { tag_name: 'v1', published_at: '2026-12-01T10:00:00Z', html_url: 'https://github.com/o/r/releases/tag/v1', body: 'Adds a thing.' },
    { tag_name: 'v0', published_at: '2026-11-01T10:00:00Z', html_url: 'https://github.com/o/r/releases/tag/v0', body: { not: 'text' } },
    { tag_name: 'vm', published_at: '2026-10-01T10:00:00Z', html_url: 'https://github.com/o/r/releases/tag/vm' },
  ]) }));
  const read = await upstreamReleases('o/r', { lookup: publicLookup(), transport });
  assert.ok(!('error' in read));
  assert.deepEqual(read.releases.map((r) => r.notes.length), [UPSTREAM_NOTES_MAX_CHARS, 13, 0, 0]);
  // An answer past the byte limit of the guarded GET is still an error, not a cut list.
  const big = (n: number) => fakeTransport(() => ({ body: JSON.stringify([{ tag_name: 'v', published_at: '2026-12-02T10:00:00Z', html_url: 'https://github.com/o/r', body: 'y'.repeat(n) }]) }));
  assert.deepEqual(await upstreamReleases('o/r', { lookup: publicLookup(), transport: big(UPSTREAM_RELEASES_MAX_BYTES) }), { repo: 'o/r', error: 'limit_exceeded' });
});

test('releases: five releases with long notes (openai/codex sends about 1.7 MB) are read, not refused at 1 MiB', async () => {
  const notes = 'z'.repeat(330 * 1024);
  const transport = fakeTransport(() => ({ body: JSON.stringify(Array.from({ length: 5 }, (_, i) => (
    { tag_name: `v${5 - i}`, published_at: `2026-12-0${5 - i}T10:00:00Z`, html_url: 'https://github.com/o/r', body: notes }))) }));
  const read = await upstreamReleases('o/r', { lookup: publicLookup(), transport });
  assert.ok(!('error' in read));
  assert.equal(read.releases.length, 5);
  assert.equal(transport.calls.length, 1);
  assert.ok(read.releases.every((r) => r.notes.length === UPSTREAM_NOTES_MAX_CHARS));
});

test('releases: a list past the larger limit is asked again for the newest release only', async () => {
  const transport = fakeTransport((url) => {
    if (url.search.includes('per_page=1')) {
      return { body: JSON.stringify([{ tag_name: 'v9', published_at: '2026-12-09T10:00:00Z', html_url: 'https://github.com/o/r', body: 'n' }]) };
    }
    return { body: JSON.stringify([{ tag_name: 'v8', published_at: '2026-12-08T10:00:00Z', html_url: 'https://github.com/o/r', body: 'y'.repeat(UPSTREAM_RELEASES_MAX_BYTES) }]) };
  });
  const read = await upstreamReleases('o/r', { lookup: publicLookup(), transport });
  assert.ok(!('error' in read));
  assert.deepEqual(read.releases.map((r) => r.tag), ['v9']);
  assert.equal(transport.calls.length, 2);
});

test('releases: a repository name that could change the path is refused before any request', async () => {
  for (const bad of ['../etc', 'a/b/c', 'a/..', 'a', 'a b/c', 'a/b?x=1', 'evil.example/x/y']) {
    assert.equal(validRepo(bad), false, bad);
    const read = await upstreamReleases(bad, { lookup: publicLookup(), transport: neverCalled() });
    assert.deepEqual(read, { repo: bad, error: 'blocked_destination' });
  }
  assert.equal(validRepo('anthropics/claude-code'), true);
});

test('releases: an HTTP error or a body that is not a list is an error, never an empty list', async () => {
  const limited = fakeTransport(() => ({ status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: '{}' }));
  const a = await upstreamReleases('ai-timon/timon', { lookup: publicLookup(), transport: limited });
  assert.ok('error' in a);
  const notList = fakeTransport(() => ({ body: '{"message":"Not Found"}' }));
  const b = await upstreamReleases('ai-timon/timon', { lookup: publicLookup(), transport: notList });
  assert.deepEqual(b, { repo: 'ai-timon/timon', error: 'invalid_response' });
});

test('releases: a caller can ask for whole notes (the evening news step), the default cut stays', async () => {
  const body = 'w'.repeat(45_293);
  const mk = () => fakeTransport(() => ({ body: JSON.stringify([{ tag_name: 'v0.1.17', published_at: '2026-12-02T10:00:00Z', html_url: 'https://github.com/o/r', body }]) }));
  const whole = await upstreamReleases('o/r', { lookup: publicLookup(), transport: mk() }, { notesMaxChars: 80_000 });
  assert.ok(!('error' in whole));
  assert.equal(whole.releases[0]!.notes.length, 45_293);
  const cut = await upstreamReleases('o/r', { lookup: publicLookup(), transport: mk() });
  assert.ok(!('error' in cut));
  assert.equal(cut.releases[0]!.notes.length, UPSTREAM_NOTES_MAX_CHARS);
});
