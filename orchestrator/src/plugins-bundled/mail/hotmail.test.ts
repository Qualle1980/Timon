/** The Hotmail reader against a stand-in MCP server: the answer, the sign-in state, a changed server, a hung server. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hotmailArgs, readHotmail } from './hotmail.js';
import { readFileSync } from 'node:fs';
import { readHotmailMessage, sendHotmailReply } from './hotmail-actions.js';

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

test('one message is read on demand: text and who it is from, through the read-only server', async () => {
  const log = join(dir, 'calls.jsonl');
  const got = await readHotmailMessage({ dir, id: 'AAA1', maxChars: 20_000, command: process.execPath, args: [FAKE, 'ok', log] });
  assert.equal(got.ok, true);
  if (!got.ok) return;
  assert.match(got.text, /^Kannst du am Dienstag\?\nGruss Jo/);
  assert.equal(got.headers.from, 'jo@example.org');
  assert.deepEqual(got.headers.replyTo, []);
});

test('a message that is gone and a server that changed are states', async () => {
  assert.deepEqual(await readHotmailMessage({ dir, id: 'GONE', maxChars: 100, command: process.execPath, args: [FAKE, 'ok'] }), { ok: false, problem: 'message_gone' });
  assert.deepEqual(await readHotmailMessage({ dir, id: 'AAA1', maxChars: 100, command: process.execPath, args: [FAKE, 'old_schema'] }), { ok: false, problem: 'unexpected_server' });
  assert.deepEqual(await readHotmailMessage({ dir, id: 'AAA1', maxChars: 100, command: process.execPath, args: [FAKE, 'signed_out'] }), { ok: false, problem: 'not_signed_in' });
});

test('only the send starts the server without --read-only, and then with only two tools', () => {
  assert.ok(hotmailArgs('x', 'read').includes('--read-only'));
  const send = hotmailArgs('x', 'send');
  assert.ok(!send.includes('--read-only') && !send.includes('--preset'));
  assert.equal(send[send.indexOf('--enabled-tools') + 1], '^(verify-login|reply-mail-message)$');
});

const send = (mode: string, extra: { limitMs?: number; onStart?: (pid: number) => void; log?: string } = {}) =>
  sendHotmailReply({ dir, id: 'AAA1', to: 'jo@example.org', text: 'Ja, Dienstag.\nGruss', command: process.execPath, args: [FAKE, mode, ...(extra.log ? [extra.log] : [])], ...extra });

test('the answer goes with the recipient the person saw, as text, and calls only the reply tool', async () => {
  const log = join(dir, 'send-calls.jsonl');
  let pid = 0;
  assert.deepEqual(await send('ok', { log, onStart: (p) => { pid = p; } }), { kind: 'sent' });
  const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { name: string; arguments: any });
  assert.deepEqual(calls.map((c) => c.name), ['verify-login', 'reply-mail-message']);
  assert.equal(calls[1]!.arguments.messageId, 'AAA1');
  assert.deepEqual(calls[1]!.arguments.body.message.toRecipients, [{ emailAddress: { address: 'jo@example.org' } }]);
  assert.deepEqual(calls[1]!.arguments.body.message.body, { contentType: 'text', content: 'Ja, Dienstag.\nGruss' });
  assert.ok(await gone(pid));
});

test('a sign-in without the right to send is its own answer, before and after the call', async () => {
  assert.deepEqual(await send('no_send_right'), { kind: 'failed', reason: 'send_not_allowed' });
  assert.deepEqual(await send('signed_out'), { kind: 'failed', reason: 'send_not_allowed' });
});

test('a clear refusal may be tried again; a server error, a hang and a crash after the call are unclear', async () => {
  assert.deepEqual(await send('reply_refused'), { kind: 'failed', reason: 'refused' });
  assert.deepEqual(await send('reply_rpc_error'), { kind: 'failed', reason: 'refused' });
  assert.deepEqual(await send('reply_server_error'), { kind: 'unclear' });
  assert.deepEqual(await send('reply_crash'), { kind: 'unclear' });
  assert.deepEqual(await send('reply_unreadable'), { kind: 'unclear' });
  let pid = 0;
  assert.deepEqual(await send('reply_hang', { limitMs: 1_500, onStart: (p) => { pid = p; } }), { kind: 'unclear' });
  assert.ok(await gone(pid));
});

test('a server that hangs before the reply was written is a clear failure', async () => {
  assert.deepEqual(await send('hang', { limitMs: 1_500 }), { kind: 'failed', reason: 'timeout' });
  assert.deepEqual(await send('old_schema'), { kind: 'failed', reason: 'unexpected_server' });
});

test('the whole text for the page: the body as the mailbox holds it, quote included, only reading tools', async () => {
  const log = join(dir, 'whole-calls.jsonl');
  const got = await readHotmailMessage({ dir, id: 'AAA1', maxChars: 1_000_000, command: process.execPath, args: [FAKE, 'ok', log] });
  assert.ok(got.ok);
  assert.ok(got.text.length > 300_000 && got.text.endsWith('> altes Zitat'));
  assert.deepEqual([got.truncated, got.headers.to], [false, ['me@example.org']]);
  const names = readFileSync(log, 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { name: string }).name);
  assert.deepEqual(names, ['verify-login', 'get-mail-message']);
  const html = await readHotmailMessage({ dir, id: 'AAA1', maxChars: 1_000_000, command: process.execPath, args: [FAKE, 'html_body'] });
  assert.ok(html.ok);
  assert.equal(html.text, 'Hallo\ndu\n hier');
});
