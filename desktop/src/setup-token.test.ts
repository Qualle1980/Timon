import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

test('setup token: only a Timon window showing this computer may ask (wrong: a page of another machine received the local daemon token)', async () => {
  const mod = await import('./setup-token.js') as { setupTokenCallerAllowed?: (w: boolean, p: { machineId: string | null } | null, l: string) => boolean };
  assert.equal(typeof mod.setupTokenCallerAllowed, 'function');
  const allowed = mod.setupTokenCallerAllowed!;
  assert.equal(allowed(true, { machineId: null }, 'local'), true);
  assert.equal(allowed(true, { machineId: 'local' }, 'local'), true);
  assert.equal(allowed(true, { machineId: 'm-remote' }, 'local'), false, 'a page showing another machine');
  assert.equal(allowed(true, null, 'local'), false, 'a sender the shell cannot place');
  assert.equal(allowed(false, { machineId: null }, 'local'), false, 'not a Timon window');
  // The IPC handler asks this guard, not the window check alone.
  const main = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'main.ts'), 'utf8');
  const handler = main.slice(main.indexOf('ipcMain.handle(SETUP_TOKEN_CHANNEL'), main.indexOf('readSetupToken(originOf('));
  assert.match(handler, /setupTokenCallerAllowed\(canReadAppInfo\(senderOf\(event\), senderOrigin\(event\)\), senderPage\(event\)\?\.page \?\? null, LOCAL_MACHINE_ID\)/);
});