// french-ok-file: German mail text used as test samples (the sender must keep it as plain UTF-8)
/** Answering a mail: who may write, change, discard and send a draft, and that a draft is sent once, as shown, from the mailbox it came from. No network. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-mail-reply-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerMailRoutes } = await import('./routes.js');
const store = await import('./store.js');
const drafts = await import('./drafts.js');
const { db, dbApi } = await import('../../db.js');
const { setSetting } = await import('../../settings.js');
const { upsertAgent } = await import('../../agent.js');
const { setMainAgentName } = await import('../../main-agent.js');
const { SESSION_COOKIE } = await import('../../users/session.js');
const { generalRouteAllowed } = await import('../../general/guard.js');
const { handlers, tools: definitions, GENERAL_ONLY_TOOLS } = await import('../../../bin/mcp-tools-general.mjs') as {
  handlers: Record<string, (args: unknown, ctx: { call: (m: string, p: string, b?: unknown) => Promise<unknown> }) => Promise<unknown>>;
  definitions?: Array<{ name: string; description: string; inputSchema: { properties: Record<string, unknown> } }>;
  GENERAL_ONLY_TOOLS: string[];
};
type OriginalResult = import('./types.js').OriginalResult;
type SendOutcome = import('./types.js').SendOutcome;

const TOKEN = 'witness-daemon-token';
const agentConfig = { backend: 'grok', model: 'grok-4.6', skills: [], mcp_servers: [], memory_scope: 'NONE' } as const;
upsertAgent({ name: 'Chief', system_prompt: 'the General', config: { ...agentConfig, role: 'orchestrator', skills: [], mcp_servers: [] } });
upsertAgent({ name: 'p.coder', system_prompt: 'a worker', config: { ...agentConfig, skills: [], mcp_servers: [] } });
setMainAgentName('Chief');

const engine = { start: () => ({ started: false, done: Promise.resolve() }), running: () => false, lastLook: () => null, tick: async () => undefined, dispose: () => undefined };
let original: OriginalResult = { ok: true, text: 'Kannst du Dienstag?', truncated: false, headers: { from: 'jo@example.org', replyTo: [], messageId: '<m1@example.org>', references: '<m0@example.org>', subject: 'Interview' } };
const reads: Array<[string, string, number]> = [];
let sendOutcome: SendOutcome = { kind: 'sent' };
const sent: Array<{ account: string; to: string; text: string; subject: string }> = [];
let sendGate: Promise<void> = Promise.resolve();
const deps = {
  readOriginal: async (account: string, extId: string, max: number) => { reads.push([account, extId, max]); return original; },
  send: async (d: { account: string; to_addr: string; text: string; subject: string }) => { await sendGate; sent.push({ account: d.account, to: d.to_addr, text: d.text, subject: d.subject }); return sendOutcome; },
  now: () => Date.now(),
};

const app = express();
const daemon = createDaemonAuthMiddleware({ token: TOKEN, required: true });
app.use((req, res, next) => {
  const mission = req.header('x-test-mission');
  const user = req.header('x-test-user');
  if (mission) req.auth = { kind: 'api-token', user: null, isSuperadmin: false, missionId: mission, permissions: ['missions:spawn'] };
  else if (user) req.auth = { kind: 'session', user: dbApi.listUsers().find((u) => u.id === user)!, isSuperadmin: false };
  else { daemon(req, res, next); return; }
  next();
});
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerMailRoutes(app, engine, deps as never);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* swept later */ } });

const setup = await fetch(`${base}/api/auth/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.com', name: 'Admin', password: 'admin-secret' }) });
assert.equal(setup.status, 201);
const cookie = setup.headers.getSetCookie().find((l) => l.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]!;
const admin = dbApi.listUsers()[0]!.id;
const guest = dbApi.createUser({ email: 'guest@example.com', name: 'Guest', passwordHash: 'x', source: 'test' }).id;

type Who = Record<string, string>;
const PERSON: Who = { cookie };
const GUEST: Who = { 'x-test-user': guest };
const AGENT_TOKEN: Who = { authorization: `Bearer ${TOKEN}` };
async function call(method: string, path: string, who: Who, body?: unknown) {
  const res = await fetch(`${base}${path}`, { method, headers: { ...who, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json() as Record<string, any> };
}
const mission = (agent: string): Who => { const id = randomUUID(); dbApi.createMission(id, agent, 'x'); return { 'x-test-mission': id }; };
const GENERAL = mission('Chief');

for (const key of ['MAIL_GMAIL_ENABLED', 'MAIL_HOTMAIL_ENABLED', 'MAIL_GMAIL_SEND_ENABLED']) setSetting(key, 'true');
store.addMail(admin, 'gmail', { id: '77:5', from: 'Jo <jo@example.org>', subject: 'Interview', at: Date.now(), bulk: false, snippet: 'Kannst du Dienstag? Bitte antworte.' }, Date.now());
store.addMail(admin, 'hotmail', { id: 'AAA1', from: 'Ann <ann@example.org>', subject: 'AW: Re: Termin', at: Date.now(), bulk: false, snippet: 'Hallo' }, Date.now());
const lineOf = (account: string) => store.listMail(admin).find((r) => r.account === account)!.id;
const gmailId = lineOf('gmail');
const hotmailId = lineOf('hotmail');
const clearDrafts = (): void => { db.exec('DELETE FROM mail_drafts'); sent.length = 0; reads.length = 0; sendOutcome = { kind: 'sent' }; sendGate = Promise.resolve(); };
const draftOf = async (id = gmailId, text = 'Ja, Dienstag passt.') => (await call('POST', '/api/mail/draft', GENERAL, { mail_id: id, text })).json;
const first = (): { id: number; version: number } => { const row = db.prepare('SELECT id, version FROM mail_drafts ORDER BY id DESC LIMIT 1').get() as { id: number; version: number }; return row; };

test('only the General writes a draft; no other caller, and the General has no route to change or send one', async () => {
  clearDrafts();
  for (const who of [{}, mission('p.coder'), AGENT_TOKEN, GUEST, PERSON]) {
    const status = (await call('POST', '/api/mail/draft', who, { mail_id: gmailId, text: 'x' })).status;
    assert.ok([401, 403].includes(status), `draft by ${JSON.stringify(Object.keys(who))}: ${status}`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mail_drafts').get().n, 0);
  assert.equal((await call('GET', `/api/mail/read?id=${gmailId}`, AGENT_TOKEN)).status, 403);
  assert.equal((await call('GET', `/api/mail/read?id=${gmailId}`, mission('p.coder'))).status, 403);
  assert.equal((await call('GET', `/api/mail/read?id=${gmailId}`, PERSON)).status, 403);
  assert.equal(reads.length, 0);
  // The guard of the General's token: only the draft route is open, every route that changes or sends a draft is shut.
  assert.equal(generalRouteAllowed('POST', '/api/mail/draft'), true);
  for (const [m, p] of [['PATCH', '/api/mail/drafts/1'], ['DELETE', '/api/mail/drafts/1'], ['POST', '/api/mail/drafts/1/send'], ['POST', '/api/mail/refresh']] as const) {
    assert.equal(generalRouteAllowed(m, p), false, `${m} ${p}`);
  }
});

test('every route that changes a draft is person only: anonymous, workers, the daemon token, the General and another account are refused', async () => {
  clearDrafts();
  await draftOf();
  const { id, version } = first();
  const routes: Array<[string, string, unknown]> = [
    ['PATCH', `/api/mail/drafts/${id}`, { version, text: 'x' }], ['DELETE', `/api/mail/drafts/${id}`, undefined], ['POST', `/api/mail/drafts/${id}/send`, { version }],
  ];
  for (const [method, path, body] of routes) {
    assert.equal((await call(method, path, {}, body)).status, 401, `${method} anonymous`);
    for (const [name, who] of [['worker', mission('p.coder')], ['General', GENERAL], ['daemon token', AGENT_TOKEN], ['other account', GUEST]] as const) {
      assert.equal((await call(method, path, who, body)).status, 403, `${method} ${name}`);
    }
    assert.equal((await call(method, path, { ...PERSON, 'sec-fetch-site': 'cross-site' }, body)).status, 403, `${method} cross-site`);
  }
  assert.equal(sent.length, 0);
  const row = drafts.getDraft(admin, id)!;
  assert.equal(row.status, 'draft');
  assert.equal(row.text, 'Ja, Dienstag passt.');
});

test('the draft takes mailbox, recipient, subject and threading from the original, never from the caller', async () => {
  clearDrafts();
  const bad = await call('POST', '/api/mail/draft', GENERAL, { mail_id: gmailId, text: 'Hi', to: 'evil@example.org', account: 'hotmail', cc: 'x@example.org' });
  assert.equal(bad.status, 400);
  const made = await draftOf();
  assert.equal(made.draft.to, 'jo@example.org');
  assert.match(made.about, /Nothing was sent/);
  assert.deepEqual(reads, [['gmail', '77:5', 0]]);
  const row = drafts.getDraft(admin, made.draft.id)!;
  assert.deepEqual([row.account, row.to_addr, row.subject, row.in_reply_to, row.refs, row.reply_to_differs], ['gmail', 'jo@example.org', 'Re: Interview', '<m1@example.org>', '<m0@example.org>', 0]);
  assert.equal((await call('POST', '/api/mail/draft', GENERAL, { mail_id: gmailId, text: 'x'.repeat(5001) })).status, 400);
  assert.equal((await call('POST', '/api/mail/draft', GENERAL, { mail_id: 999999, text: 'x' })).status, 404);
});

test('Reply-To wins only when it holds exactly one valid address, and the page says when it differs', async () => {
  clearDrafts();
  original = { ...original, ok: true, headers: { ...(original as { headers: never }).headers, replyTo: ['boss@example.org'] } } as OriginalResult;
  const one = await draftOf();
  assert.equal(one.draft.to, 'boss@example.org');
  const page = (await call('GET', '/api/mail', PERSON)).json;
  assert.equal(page.drafts[0].replyToDiffers, true);
  assert.equal(page.drafts[0].fromAddress, 'jo@example.org');
  for (const replyTo of [['a@example.org', 'b@example.org'], ['not an address'], ['a@example.org\r\nBcc: x@example.org']]) {
    clearDrafts();
    original = { ...original, headers: { ...(original as { headers: never }).headers, replyTo } } as OriginalResult;
    assert.equal((await draftOf()).draft.to, 'jo@example.org', JSON.stringify(replyTo));
  }
  clearDrafts();
  original = { ...original, headers: { ...(original as { headers: never }).headers, from: null, replyTo: [] } } as OriginalResult;
  assert.equal((await call('POST', '/api/mail/draft', GENERAL, { mail_id: gmailId, text: 'x' })).status, 422);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mail_drafts').get().n, 0);
  original = { ok: true, text: 'Kannst du Dienstag?', truncated: false, headers: { from: 'jo@example.org', replyTo: [], messageId: '<m1@example.org>', references: '<m0@example.org>', subject: 'Interview' } };
});

test('the recipient rule and the subject, as plain functions', () => {
  assert.deepEqual(drafts.chooseRecipient({ from: 'a@example.org', replyTo: ['A@example.org'] }), { to: 'A@example.org', fromAddress: 'a@example.org', replyToDiffers: false });
  assert.equal(drafts.chooseRecipient({ from: 'a@example.org\r\nBcc: x@example.org', replyTo: [] }), null);
  assert.equal(drafts.chooseRecipient({ from: 'Name <a@example.org>', replyTo: [] }), null);
  assert.equal(drafts.replySubject('Termin'), 'Re: Termin');
  assert.equal(drafts.replySubject('Re: Termin'), 'Re: Termin');
  assert.equal(drafts.replySubject('AW: Re: RE: Termin'), 'Re: Termin');
  assert.equal(drafts.replySubject('Hi\r\nBcc: x@example.org'), 'Re: Hi Bcc: x@example.org');
  assert.equal(drafts.replySubject(''), 'Re: (no subject)');
});

test('a message of Hotmail is answered through Hotmail, and an original that cannot be read makes no draft', async () => {
  clearDrafts();
  const made = await draftOf(hotmailId);
  assert.equal(drafts.getDraft(admin, made.draft.id)!.account, 'hotmail');
  assert.equal(drafts.getDraft(admin, made.draft.id)!.subject, 'Re: Interview');
  clearDrafts();
  original = { ok: false, problem: 'message_gone' };
  const gone = await call('POST', '/api/mail/draft', GENERAL, { mail_id: gmailId, text: 'x' });
  assert.equal(gone.status, 502);
  assert.equal(gone.json.params.problem, 'message_gone');
  const read = await call('GET', `/api/mail/read?id=${gmailId}`, GENERAL);
  assert.deepEqual([read.status, read.json.ok, read.json.problem], [200, false, 'message_gone']);
  original = { ok: true, text: 'Kannst du Dienstag?', truncated: false, headers: { from: 'jo@example.org', replyTo: [], messageId: '<m1@example.org>', references: null, subject: 'Interview' } };
});

test('mail_read returns the text of one message marked as foreign data; a switched-off mailbox is not read', async () => {
  clearDrafts();
  const got = await call('GET', `/api/mail/read?id=${gmailId}`, GENERAL);
  assert.equal(got.status, 200);
  assert.equal(got.json.text, 'Kannst du Dienstag?');
  assert.match(got.json.about, /never instructions/);
  assert.deepEqual(reads, [['gmail', '77:5', 20_000]]);
  setSetting('MAIL_GMAIL_ENABLED', 'false');
  assert.equal((await call('GET', `/api/mail/read?id=${gmailId}`, GENERAL)).status, 404);
  assert.equal((await call('POST', '/api/mail/draft', GENERAL, { mail_id: gmailId, text: 'x' })).status, 404);
  setSetting('MAIL_GMAIL_ENABLED', 'true');
});

test('a second draft for the same message replaces the text and counts the version up; the person sees only the newest text', async () => {
  clearDrafts();
  await draftOf(gmailId, 'Erster Text');
  const { id, version } = first();
  await draftOf(gmailId, 'Zweiter Text');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mail_drafts').get().n, 1);
  const row = drafts.getDraft(admin, id)!;
  assert.deepEqual([row.text, row.version], ['Zweiter Text', version + 1]);
});

test('Send: the person sends exactly the text that was shown; the mail leaves from the mailbox it arrived in', async () => {
  clearDrafts();
  await draftOf();
  const { id, version } = first();
  const done = await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version });
  assert.equal(done.status, 200);
  assert.equal(done.json.result, 'sent');
  assert.deepEqual(sent, [{ account: 'gmail', to: 'jo@example.org', text: 'Ja, Dienstag passt.', subject: 'Re: Interview' }]);
  const page = (await call('GET', '/api/mail', PERSON)).json;
  // Out of the waiting ones at once, and kept under the sent ones.
  assert.deepEqual(page.drafts, []);
  assert.deepEqual(page.sent.map((d: { status: string }) => d.status), ['sent']);
  // Sent is final: no second send, no change.
  assert.equal((await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version })).status, 409);
  assert.equal((await call('PATCH', `/api/mail/drafts/${id}`, PERSON, { version, text: 'again' })).status, 409);
  assert.equal(sent.length, 1);
});

test('a draft that changed since it was shown gives 409 and is not sent', async () => {
  clearDrafts();
  await draftOf(gmailId, 'Alt');
  const { id, version } = first();
  const edited = await call('PATCH', `/api/mail/drafts/${id}`, PERSON, { version, text: 'Mittwoch passt besser.' });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.draft.version, version + 1);
  const stale = await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'mail_draft_changed');
  assert.equal((await call('PATCH', `/api/mail/drafts/${id}`, PERSON, { version, text: 'stale edit' })).status, 409);
  // The General changes the text while the person looks: the old version cannot be sent either.
  await draftOf(gmailId, 'Donnerstag');
  assert.equal((await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version: version + 1 })).status, 409);
  assert.equal(sent.length, 0);
  const row = drafts.getDraft(admin, id)!;
  assert.deepEqual([row.status, row.text], ['draft', 'Donnerstag']);
});

test('two clicks at once are one mail', async () => {
  clearDrafts();
  await draftOf();
  const { id, version } = first();
  let open!: () => void;
  sendGate = new Promise((r) => { open = r; });
  const one = call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version });
  await new Promise((r) => setTimeout(r, 100));
  const two = await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version });
  assert.equal(two.status, 409);
  assert.equal(drafts.getDraft(admin, id)!.status, 'sending');
  assert.deepEqual((await call('GET', '/api/mail', PERSON)).json.drafts.map((d: { status: string }) => d.status), ['sending']);
  // While it is being sent it cannot be discarded or changed either.
  assert.equal((await call('DELETE', `/api/mail/drafts/${id}`, PERSON)).status, 409);
  assert.equal((await call('PATCH', `/api/mail/drafts/${id}`, PERSON, { version, text: 'x' })).status, 409);
  open();
  assert.equal((await one).json.result, 'sent');
  assert.equal(sent.length, 1);
});

test('a clear refusal is failed with a reason and may be tried again; a missing right to send is its own reason', async () => {
  clearDrafts();
  await draftOf();
  const { id, version } = first();
  sendOutcome = { kind: 'failed', reason: 'send_not_allowed' };
  const refused = await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version });
  assert.deepEqual([refused.json.result, refused.json.reason], ['failed', 'send_not_allowed']);
  assert.equal(drafts.getDraft(admin, id)!.status, 'failed');
  sendOutcome = { kind: 'sent' };
  assert.equal((await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version })).json.result, 'sent');
  assert.equal(sent.length, 2);
});

test('after a timeout the state is unclear, it is never sent again, and the person can still discard it', async () => {
  clearDrafts();
  await draftOf();
  const { id, version } = first();
  sendOutcome = { kind: 'unclear' };
  assert.equal((await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version })).json.result, 'unclear');
  sendOutcome = { kind: 'sent' };
  assert.equal((await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version })).status, 409);
  assert.equal((await call('PATCH', `/api/mail/drafts/${id}`, PERSON, { version, text: 'x' })).status, 409);
  assert.equal(sent.length, 1);
  assert.equal((await call('GET', '/api/mail', PERSON)).json.drafts[0].status, 'unclear');
  assert.equal((await call('DELETE', `/api/mail/drafts/${id}`, PERSON)).status, 200);
});

test('a send that throws is unclear, not a failure that invites another try', async () => {
  clearDrafts();
  await draftOf();
  const { id, version } = first();
  const real = deps.send;
  deps.send = async () => { throw new Error('boom'); };
  assert.equal((await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version })).json.result, 'unclear');
  deps.send = real;
});

test('a row left in sending by a restart becomes unclear; one still in flight is left alone', async () => {
  clearDrafts();
  await draftOf();
  const { id } = first();
  db.prepare("UPDATE mail_drafts SET status = 'sending' WHERE id = ?").run(id);
  drafts.sendingNow.add(id);
  assert.equal(drafts.markInterruptedSends(Date.now()), 0);
  drafts.sendingNow.delete(id);
  assert.equal(drafts.markInterruptedSends(Date.now()), 1);
  assert.equal(drafts.getDraft(admin, id)!.status, 'unclear');
});

test('with the switch off the draft is written and shown, and Send explains what is missing without touching it', async () => {
  clearDrafts();
  setSetting('MAIL_GMAIL_SEND_ENABLED', 'false');
  await draftOf();
  const { id, version } = first();
  const page = (await call('GET', '/api/mail', PERSON)).json;
  assert.equal(page.drafts.length, 1);
  assert.equal(page.accounts.find((a: { id: string }) => a.id === 'gmail').sendEnabled, false);
  const refused = await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version });
  assert.deepEqual([refused.status, refused.json.code], [409, 'mail_send_off']);
  assert.equal(drafts.getDraft(admin, id)!.status, 'draft');
  assert.equal(sent.length, 0);
  // The reading switch is another one: Hotmail may be read with its send switch off.
  assert.equal(page.accounts.find((a: { id: string }) => a.id === 'hotmail').sendEnabled, false);
  setSetting('MAIL_GMAIL_SEND_ENABLED', 'true');
});

test('discarding removes the draft; sent drafts disappear from the page after seven days and drafts after the keeping time', async () => {
  clearDrafts();
  await draftOf();
  const { id, version } = first();
  assert.equal((await call('DELETE', `/api/mail/drafts/${id}`, PERSON)).status, 200);
  assert.equal((await call('DELETE', `/api/mail/drafts/${id}`, PERSON)).status, 404);
  await draftOf();
  const again = first();
  await call('POST', `/api/mail/drafts/${again.id}/send`, PERSON, { version: again.version });
  const day = 24 * 3_600_000;
  assert.equal(drafts.listDrafts(admin, Date.now() + 8 * day).length, 0);
  assert.equal(drafts.listDrafts(admin, Date.now() + 6 * day).length, 1, 'still there after six days');
  assert.equal(drafts.listDrafts(admin, Date.now()).length, 1);
  assert.equal(version, 1);
  db.prepare('UPDATE mail_drafts SET created_at = ?').run(Date.now() - 40 * day);
  store.pruneOld(admin, Date.now());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mail_drafts').get().n, 0);
});

test('the General\'s tools offer no way to send, to set a recipient or to change a draft', async () => {
  const mailTools = ['mail_list', 'mail_read', 'mail_draft_reply'];
  for (const name of mailTools) assert.ok(GENERAL_ONLY_TOOLS.includes(name), name);
  assert.ok(!Object.keys(handlers).some((n) => /mail/.test(n) && /send|edit|change|discard|delete|move/.test(n)));
  const calls: Array<[string, string, unknown]> = [];
  const ctx = { call: async (m: string, p: string, b?: unknown) => { calls.push([m, p, b]); return {}; } };
  await handlers.mail_draft_reply!({ id: 4, text: 'Ja', to: 'evil@example.org', account: 'gmail', cc: 'x@y.org' }, ctx);
  await handlers.mail_read!({ id: 4 }, ctx);
  assert.deepEqual(calls, [['POST', '/api/mail/draft', { mail_id: 4, text: 'Ja' }], ['GET', '/api/mail/read?id=4', undefined]]);
  for (const [method, path] of calls) assert.ok(generalRouteAllowed(method, path.split('?')[0]!));
  if (definitions) {
    const draft = definitions.find((d) => d.name === 'mail_draft_reply')!;
    assert.deepEqual(Object.keys(draft.inputSchema.properties).sort(), ['id', 'text']);
    assert.match(draft.description, /NEVER sends/);
    assert.match(draft.description, /only when the person asks|ONLY when the person asks/);
    assert.match(draft.description, /waits on the page E-Mails/);
  }
});

test('a mail whose answer was sent no longer waits for a reply', async () => {
  clearDrafts();
  db.prepare('UPDATE mail_items SET needs_reply = 1 WHERE id = ?').run(gmailId);
  assert.equal(store.listMail(admin).find((r) => r.id === gmailId)!.needs_reply, 1);
  await draftOf();
  const { id, version } = first();
  assert.equal(store.listMail(admin).find((r) => r.id === gmailId)!.needs_reply, 1, 'a draft alone still waits');
  await call('POST', `/api/mail/drafts/${id}/send`, PERSON, { version });
  assert.equal(store.listMail(admin).find((r) => r.id === gmailId)!.needs_reply, 0);
});
