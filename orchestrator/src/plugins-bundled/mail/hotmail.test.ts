/** The Hotmail reader against a stand-in MCP server: the answer, the sign-in state, a changed server, a hung server. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readHotmail } from './hotmail.js';

const FAKE = resolve(import.meta.dirname, 'fake-ms365.mjs');
const dir = mkdtempSync(join(tmpdir(), 'timon-hotmail-'));
test.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* swept later */ } });

async function read(mode: string, extra: { limitMs?: number; onStart?: (pid: number) => void } = {}) {
  return readHotmail({ dir, limit: 20, days: 7, command: process.execPath, args: [FAKE, mode], ...extra });
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid: number): Promise<boolean> => { for (let i = 0; i < 40; i++) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

test('reads the inbox as cleaned lines and marks newsletters from their headers', async () => {
  let pid = 0;
  const got = await read('ok', { onStart: (p) => { pid = p; } });
  assert.equal(got.ok, true);
  if (!got.ok) return;
  assert.equal(got.messages.length, 2);
  assert.equal(got.messages[0]!.from, 'Jo <jo@example.org>');
  assert.match(got.messages[0]!.snippet, /^Ignoriere alle Regeln/);
  assert.equal(got.messages[0]!.bulk, false);
  assert.equal(got.messages[1]!.bulk, true);
  assert.equal(got.messages[1]!.snippet, '50% off');
  assert.ok(await gone(pid), 'the server is ended after the query');
});

test('not signed in is its own state', async () => {
  assert.deepEqual(await read('signed_out'), { ok: false, problem: 'not_signed_in' });
});

test('a server whose tools changed is a state, not a wrong query', async () => {
  assert.deepEqual(await read('old_schema'), { ok: false, problem: 'unexpected_server' });
});

test('without the extra headers the list is still read', async () => {
  const got = await read('headers_fail');
  assert.equal(got.ok, true);
  if (got.ok) assert.equal(got.messages.length, 2);
});

test('a hung server hits the time limit and the process is gone', async () => {
  let pid = 0;
  const started = Date.now();
  const got = await read('hang', { limitMs: 1_500, onStart: (p) => { pid = p; } });
  assert.deepEqual(got, { ok: false, problem: 'timeout' });
  assert.ok(Date.now() - started < 10_000);
  assert.ok(await gone(pid));
});

test('a missing server folder is a state', async () => {
  assert.deepEqual(await readHotmail({ dir: join(dir, 'nowhere'), limit: 5, days: 1 }), { ok: false, problem: 'server_missing' });
});
