/** The Google client against a stand-in server: tokens, one renewal after 401, one repeat of a read, never of a write. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import type { GoogleDeps } from './client.js';
import { createFakeGoogle, FAKE_CLIENT_ID, FAKE_REFRESH, FAKE_SECRET } from './fake-google.js';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-google-client-'));
process.env.TIMON_HOME = join(ROOT, 'home');
const { createGoogleClient, GOOGLE_HOSTS } = await import('./client.js');
const { loadCredentials } = await import('./config.js');
const { GoogleError } = await import('./errors.js');
test.after(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* swept later */ } });

const ANY = z.object({}).passthrough();
const creds = { clientId: FAKE_CLIENT_ID, clientSecret: FAKE_SECRET, refreshToken: FAKE_REFRESH };

function setup(over: Partial<GoogleDeps> = {}) {
  const fake = createFakeGoogle();
  fake.addCalendar({ id: 'primary', summary: 'Main', primary: true, accessRole: 'owner', timeZone: 'Europe/Berlin' });
  let clock = 1_000_000;
  const sleeps: number[] = [];
  const deps: GoogleDeps = {
    fetch: fake.fetch, credentials: () => creds, now: () => clock, sleep: async (ms) => { sleeps.push(ms); },
    timeoutMs: 5000, maxBytes: 1024 * 1024, ...over,
  };
  return { fake, client: createGoogleClient(deps), sleeps, advance: (ms: number) => { clock += ms; } };
}
const calendars = { method: 'GET', host: 'www.googleapis.com', path: '/calendar/v3/users/me/calendarList' } as const;

test('a token is fetched once, kept in memory and renewed shortly before it ends', async () => {
  const { fake, client, advance } = setup();
  await client.json(calendars, ANY);
  await client.json(calendars, ANY);
  assert.equal(fake.state.tokenCalls, 1);
  advance(3600 * 1000 - 30_000);
  await client.json(calendars, ANY);
  assert.equal(fake.state.tokenCalls, 2, 'renewed inside the last minute');
});

test('after a 401 the token is renewed once and the request repeated, a write too (nothing had been done)', async () => {
  const { fake, client } = setup();
  await client.json(calendars, ANY);
  fake.expireToken();
  assert.ok(await client.json(calendars, ANY));
  assert.equal(fake.state.tokenCalls, 2);
  fake.expireToken();
  const made = await client.json({ method: 'POST', host: 'www.googleapis.com', path: '/calendar/v3/calendars/primary/events', body: { summary: 'x', start: { date: '2027-04-01' }, end: { date: '2027-04-02' } }, write: true }, ANY);
  assert.equal(made.summary, 'x');
  assert.equal(fake.writes().filter((w) => w.url.pathname.endsWith('/events')).length, 2, 'the first try (401) and the second');
  assert.equal(fake.state.events.get('primary')!.length, 1, 'entered once');
});

test('a 401 that stays is reported, not repeated again', async () => {
  const { fake, client } = setup();
  fake.intercept((r) => r.url.pathname.includes('calendarList'), () => fake.err(401, 'UNAUTHENTICATED'), 5);
  await assert.rejects(client.json(calendars, ANY), (e: GoogleError) => e.code === 'google_denied');
  assert.equal(fake.log.filter((r) => r.url.pathname.includes('calendarList')).length, 2);
});

test('invalid_grant is its own clear error: sign in again', async () => {
  const { fake, client } = setup();
  fake.state.revoked = true;
  await assert.rejects(client.json(calendars, ANY), (e: GoogleError) => e.code === 'google_relogin' && /sign in to Google again/.test(e.message));
});

test('missing or unreadable sign-in files are one clear error that names no value', async () => {
  const { client } = setup({ credentials: () => loadCredentials('') });
  await assert.rejects(client.json(calendars, ANY), (e: GoogleError) => e.code === 'google_not_configured' && /GOOGLE_DIR/.test(e.message));
  const dir = mkdtempSync(join(tmpdir(), 'timon-google-creds-'));
  try {
    writeFileSync(join(dir, 'client.json'), JSON.stringify({ installed: { client_id: 'a' } }));
    writeFileSync(join(dir, 'zugang.json'), JSON.stringify({ refresh_token: 'super-secret-token-value' }));
    const second = setup({ credentials: () => loadCredentials(dir) });
    await assert.rejects(second.client.json(calendars, ANY), (e: GoogleError) => e.code === 'google_not_configured' && !/super-secret/.test(e.message));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a read is repeated once after a network error, a 429 or a 5xx, and then reported', async () => {
  const { fake, client, sleeps } = setup();
  fake.intercept((r) => r.url.pathname.includes('calendarList'), () => 'network', 1);
  assert.ok(await client.json(calendars, ANY));
  assert.equal(sleeps.length, 1);
  fake.intercept((r) => r.url.pathname.includes('calendarList'), () => fake.err(503, 'UNAVAILABLE'), 2);
  await assert.rejects(client.json(calendars, ANY), (e: GoogleError) => e.code === 'google_unavailable');
  assert.equal(fake.log.filter((r) => r.url.pathname.includes('calendarList')).length, 1 + 1 + 2, 'one dropped, one good, then two 503');
  fake.intercept((r) => r.url.pathname.includes('calendarList'), () => fake.err(429, 'RESOURCE_EXHAUSTED'), 2);
  await assert.rejects(client.json(calendars, ANY), (e: GoogleError) => e.code === 'google_rate_limited');
});

test('a write is never repeated when it is unclear whether it arrived', async () => {
  const { fake, client } = setup();
  const write = { method: 'POST', host: 'www.googleapis.com', path: '/calendar/v3/calendars/primary/events', body: { summary: 'x', start: { date: '2027-04-01' }, end: { date: '2027-04-02' } }, write: true } as const;
  fake.intercept((r) => r.method === 'POST' && r.url.pathname.endsWith('/events'), () => 'network', 1);
  await assert.rejects(client.json(write, ANY), (e: GoogleError) => e.code === 'google_unknown_outcome');
  fake.intercept((r) => r.method === 'POST' && r.url.pathname.endsWith('/events'), () => fake.err(500, 'INTERNAL'), 1);
  await assert.rejects(client.json(write, ANY), (e: GoogleError) => e.code === 'google_unknown_outcome');
  fake.intercept((r) => r.method === 'POST' && r.url.pathname.endsWith('/events'), () => fake.err(429, 'RESOURCE_EXHAUSTED'), 1);
  await assert.rejects(client.json(write, ANY), (e: GoogleError) => e.code === 'google_rate_limited' && /nothing was changed/.test(e.message));
  assert.equal(fake.log.filter((r) => r.method === 'POST' && r.url.pathname.endsWith('/events')).length, 3, 'each write was sent exactly once');
});

test('409 and 412 are a conflict, 404 is not found; no redirect is followed; the size is limited', async () => {
  const { fake, client } = setup({ maxBytes: 500 });
  fake.intercept((r) => r.url.pathname.includes('calendarList'), () => fake.err(412, 'CONDITION_NOT_MET'));
  await assert.rejects(client.json(calendars, ANY), (e: GoogleError) => e.code === 'google_conflict');
  fake.intercept((r) => r.url.pathname.includes('calendarList'), () => fake.err(404, 'NOT_FOUND'));
  await assert.rejects(client.json(calendars, ANY), (e: GoogleError) => e.code === 'google_not_found');
  fake.intercept((r) => r.url.pathname.includes('calendarList'), () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }));
  await assert.rejects(client.json(calendars, ANY), (e: GoogleError) => /redirect/.test(e.message));
  assert.ok(fake.log.every((r) => r.redirect === 'manual'), 'every call says: do not follow');
  fake.intercept((r) => r.url.pathname.includes('calendarList'), () => new Response('x'.repeat(2000), { status: 200 }));
  await assert.rejects(client.json(calendars, ANY), (e: GoogleError) => e.code === 'google_too_large');
});

test('only the three hosts and plain paths are reached; the answer is checked with its schema', async () => {
  const { fake, client } = setup();
  await assert.rejects(client.json({ ...calendars, host: 'evil.example' as never }, ANY), (e: GoogleError) => e.code === 'google_bad_request');
  await assert.rejects(client.json({ ...calendars, path: '/calendar/../x' }, ANY), (e: GoogleError) => e.code === 'google_bad_request');
  assert.deepEqual([...GOOGLE_HOSTS], ['oauth2.googleapis.com', 'www.googleapis.com', 'docs.googleapis.com']);
  assert.ok(fake.log.every((r) => GOOGLE_HOSTS.includes(r.url.hostname as never)));
  await assert.rejects(client.json(calendars, z.object({ nothing: z.string() })), (e: GoogleError) => e.code === 'google_invalid_response');
});

test('no token, secret or Google message leaves in an error text', async () => {
  const { fake, client } = setup();
  fake.intercept((r) => r.url.pathname.includes('calendarList'), () => fake.err(400, 'INVALID_ARGUMENT', 'private text: my diary entry'));
  const error = await client.json(calendars, ANY).catch((e: Error) => e);
  assert.ok(error instanceof GoogleError);
  const all = `${error.message} ${JSON.stringify(error)}`;
  for (const secret of [FAKE_REFRESH, FAKE_SECRET, 'at-1', 'private text', 'diary']) assert.equal(all.includes(secret), false, secret);
});
