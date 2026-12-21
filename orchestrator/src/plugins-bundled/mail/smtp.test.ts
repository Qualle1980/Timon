// french-ok-file: German mail text used as test samples (the sender must keep it as plain UTF-8)
/** Sending an answer against a stand-in SMTP server on this machine: the message, the failures that may be retried, and the unclear ones. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeSmtp, type FakeSmtpOptions } from './fake-smtp.js';
import { sendSmtp, type SmtpRequest } from './smtp.js';

const base = (port: number, over: Partial<SmtpRequest> = {}): SmtpRequest => ({
  host: '127.0.0.1', port, user: 'me@example.org', password: 'pw', tls: false, fromAddr: 'me@example.org', to: 'jo@example.org',
  subject: 'Re: Interview', text: 'Ja, Dienstag passt.\nGruss', inReplyTo: '<abc@example.org>', references: '<x@example.org> <abc@example.org>', ...over,
});
async function withServer<T>(options: FakeSmtpOptions, work: (server: Awaited<ReturnType<typeof startFakeSmtp>>) => Promise<T>): Promise<T> {
  const server = await startFakeSmtp(options);
  try { return await work(server); } finally { await server.close(); }
}

test('one plain UTF-8 message to one recipient, with the threading headers', async () => {
  // Long on purpose: EHLO names this machine, and a random host name can contain two letters like "pw".
  const password = 'secret-of-this-test';
  await withServer({ login: { user: 'me@example.org', password } }, async (server) => {
    assert.deepEqual(await sendSmtp(base(server.port, { subject: 'Re: Grüße', text: 'Straße', password }), { limitMs: 20_000 }), { kind: 'sent' });
    assert.deepEqual(server.recipients, [['jo@example.org']]);
    const raw = server.messages[0]!;
    assert.match(raw, /^From: me@example\.org\r?\n/m);
    assert.match(raw, /^In-Reply-To: <abc@example\.org>\r?$/m);
    assert.match(raw, /^References: <x@example\.org> <abc@example\.org>\r?$/m);
    assert.match(raw, /Content-Type: text\/plain; charset="utf-8"/);
    assert.ok(!server.commands.some((c) => c.includes(password)), 'the password is never a command line of the protocol except as AUTH');
  });
});

test('a header injection in the subject or an address never reaches a server', async () => {
  await withServer({}, async (server) => {
    for (const over of [{ subject: 'Hi\r\nBcc: evil@example.org' }, { to: 'jo@example.org\r\nBcc: evil@example.org' }, { to: 'a@example.org, b@example.org' }, { fromAddr: 'me@example.org>\r\nX: y' }, { subject: 'a\0b' }]) {
      assert.deepEqual(await sendSmtp(base(server.port, over), { limitMs: 20_000 }), { kind: 'failed', reason: 'bad_input' }, JSON.stringify(over));
    }
    assert.equal(server.messages.length, 0);
    assert.equal(server.commands.length, 0);
  });
});

test('a line break in the text cannot add a recipient or header', async () => {
  await withServer({}, async (server) => {
    assert.deepEqual(await sendSmtp(base(server.port, { text: 'Hi\r\n\r\nBcc: evil@example.org\r\n.\r\nRCPT TO:<evil@example.org>' }), { limitMs: 20_000 }), { kind: 'sent' });
    assert.deepEqual(server.recipients, [['jo@example.org']]);
    assert.equal(server.messages.length, 1);
  });
});

test('a refused login, a refused recipient and a refused message are clear failures', async () => {
  await withServer({ login: { user: 'me@example.org', password: 'right' } }, async (server) => {
    assert.deepEqual(await sendSmtp(base(server.port), { limitMs: 20_000 }), { kind: 'failed', reason: 'login_refused' });
  });
  await withServer({ rejectRcpt: true }, async (server) => {
    assert.deepEqual(await sendSmtp(base(server.port), { limitMs: 20_000 }), { kind: 'failed', reason: 'recipient_refused' });
  });
  await withServer({ refuseData: true }, async (server) => {
    assert.deepEqual(await sendSmtp(base(server.port), { limitMs: 20_000 }), { kind: 'failed', reason: 'refused' });
  });
});

test('an unreachable server is a clear failure', async () => {
  const server = await startFakeSmtp();
  const port = server.port;
  await server.close();
  assert.deepEqual(await sendSmtp(base(port), { limitMs: 20_000 }), { kind: 'failed', reason: 'connect_failed' });
});

test('a break or silence after the message was handed over is unclear, never a failure', async () => {
  await withServer({ dropAfterData: true }, async (server) => {
    assert.deepEqual(await sendSmtp(base(server.port), { limitMs: 20_000 }), { kind: 'unclear' });
    assert.equal(server.messages.length, 1);
  });
  await withServer({ hangAfterData: true }, async (server) => {
    const started = Date.now();
    assert.deepEqual(await sendSmtp(base(server.port), { limitMs: 1_500 }), { kind: 'unclear' });
    assert.ok(Date.now() - started < 10_000);
  });
});

test('plain text is refused for a server that is not on this machine; no Python is a state', async () => {
  assert.deepEqual(await sendSmtp(base(25, { host: 'mail.example.org' }), { limitMs: 20_000 }), { kind: 'failed', reason: 'bad_input' });
  assert.deepEqual(await sendSmtp(base(1), { python: 'definitely-not-a-python-program', limitMs: 5_000 }), { kind: 'failed', reason: 'python_missing' });
});
