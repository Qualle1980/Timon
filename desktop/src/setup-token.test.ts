import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readSetupToken } from './setup-token.js';

function homeWith(token: string | null): string {
  const home = mkdtempSync(join(tmpdir(), 'timon-desktop-setup-token-'));
  if (token !== null) writeFileSync(join(home, 'daemon-token'), `${token}\n`);
  return home;
}

function recorder(status: number, body: unknown): { fetcher: typeof fetch; calls: { url: string; auth: string | null }[] } {
  const calls: { url: string; auth: string | null }[] = [];
  const fetcher = (async (input: URL | string, init?: RequestInit) => {
    calls.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetcher, calls };
}

test('setup token: asks the own loopback daemon with the daemon token and returns the token', async () => {
  const { fetcher, calls } = recorder(200, { token: 'one-time-token', required: true });
  assert.equal(await readSetupToken('http://127.0.0.1:3100', homeWith('daemon-secret'), fetcher), 'one-time-token');
  assert.deepEqual(calls, [{ url: 'http://127.0.0.1:3100/api/auth/setup-token', auth: 'Bearer daemon-secret' }]);
});

test('setup token: never sends the daemon token off the loopback', async () => {
  for (const origin of ['http://192.168.1.4:3100', 'https://127.0.0.1:3100', 'http://user:pw@127.0.0.1:3100', 'http://example.com']) {
    const { fetcher, calls } = recorder(200, { token: 'x' });
    assert.equal(await readSetupToken(origin, homeWith('daemon-secret'), fetcher), null, origin);
    assert.equal(calls.length, 0, origin);
  }
});

test('setup token: null once an account exists, without a daemon token, or on a bad answer', async () => {
  assert.equal(await readSetupToken('http://127.0.0.1:3100', homeWith('daemon-secret'), recorder(409, { error: 'already_set_up' }).fetcher), null);
  assert.equal(await readSetupToken('http://127.0.0.1:3100', homeWith(null), recorder(200, { token: 'x' }).fetcher), null);
  assert.equal(await readSetupToken('http://127.0.0.1:3100', homeWith(''), recorder(200, { token: 'x' }).fetcher), null);
  assert.equal(await readSetupToken('http://127.0.0.1:3100', homeWith('daemon-secret'), recorder(200, { token: 42 }).fetcher), null);
  const failing = (async () => { throw new Error('connection refused'); }) as typeof fetch;
  assert.equal(await readSetupToken('http://127.0.0.1:3100', homeWith('daemon-secret'), failing), null);
});
