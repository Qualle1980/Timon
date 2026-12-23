import { createTestAccount } from '../../../tests/helpers/accounts.js';
import '../../test-home.js';
import '../../../tests/helpers/paid-license.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { runInNewContext } from 'node:vm';
import express from 'express';
import { db, dbApi } from '../../db.js';
import { createBrowserProfile } from '../../browser-profiles.js';
import { upsertAgent } from '../../agent.js';
import { setMainAgentName } from '../../main-agent.js';
import { NativeBrowserError } from '../../native-browser-provider.js';
import { projectNotices } from '../../project-notices.js';
import { issueMissionApiToken } from '../../users/api-tokens.js';
import { hashSessionToken, SESSION_COOKIE } from '../../users/session.js';
import { createDaemonAuthMiddleware } from '../http/auth.js';
import { ensureBrowserHandoffSchema, MAX_HOLD_MS } from '../../browser-handoffs.js';
import { CLEAR_SECRETS_SCRIPT } from './handoff-page.js';
import { NATIVE_COMMAND_SETS, registerNativeBrowserRoutes } from './native-routes.js';

const alice = createTestAccount(dbApi, { email: 'handoff-alice@example.test', name: 'Alice', passwordHash: 'unused' });
const bob = createTestAccount(dbApi, { email: 'handoff-bob@example.test', name: 'Bob', passwordHash: 'unused' });
const session = (userId: string): string => {
  const cookie = randomUUID();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId, expiresAt: Date.now() + 600_000 });
  return cookie;
};
const cookies = { alice: session(alice.id), bob: session(bob.id) };
const profile = createBrowserProfile({ name: 'General browser', owner_user_id: alice.id });
const flow = createBrowserProfile({ name: 'Flow browser', owner_user_id: alice.id });
const GENERAL = 'handoff-general';
for (const name of [GENERAL, 'some-worker']) upsertAgent({ name, system_prompt: 'Test agent.',
  config: { cwd: process.env.TIMON_HOME!, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName(GENERAL);

const newMission = (profileId = profile.id, agent = GENERAL) => {
  const id = randomUUID();
  dbApi.createMission(id, agent, 'test', undefined, alice.id);
  dbApi.setMissionBrowserProfile(id, profileId);
  return { id, token: issueMissionApiToken(id) };
};

/** A desktop with tabs whose documents live and die like real ones. */
type FakeTab = { id: string; url: string; marks: Set<string>; stubborn?: boolean; typed?: boolean; hung?: boolean };
let tabs: FakeTab[] = [];
let active = '';
let log: { profileId: string; action: string; command: Record<string, unknown> }[] = [];
let entries: { reqid: number; timestamp: number; postData?: string }[] = [];
let gate: { action: string; reached: () => void; open: Promise<void> } | null = null;
let offline = false;
const addTab = (url: string, more: Partial<FakeTab> = {}): FakeTab => { const tab = { id: randomUUID(), url, marks: new Set<string>(), ...more }; tabs.push(tab); active = tab.id; return tab; };
const actions = (): string[] => log.map((entry) => entry.action);

const desktop = async (profileId: string, command: Record<string, unknown>): Promise<unknown> => {
  const action = String(command.action);
  log.push({ profileId, action, command });
  if (offline) throw new NativeBrowserError('desktop away', 503);
  if (gate?.action === action && command.commandActor === 'agent') { gate.reached(); await gate.open; }
  const tab = tabs.find((t) => t.id === active)!;
  if (action === 'activateTab') active = String(command.tabId);
  if (action === 'newTab') addTab(String(command.url));
  if (action === 'closeTab') { tabs = tabs.filter((t) => t.id !== command.tabId); if (active === command.tabId) active = tabs[0]!.id; }
  if (action === 'reload' && !tab.stubborn) tab.marks.clear();
  if (action === 'screenshot') return { data: 'secret-picture', mimeType: 'image/jpeg' };
  if (action === 'evaluate') {
    const expression = String(command.expression);
    if (tab.hung) throw new NativeBrowserError('timed out', 504);
    const mark = /'(__h[0-9a-f]+)'/.exec(expression)?.[1];
    if (mark && expression.includes('defineProperty')) { tab.marks.add(mark); return { result: true }; }
    if (mark) return { result: tab.marks.has(mark) };
    if (expression === CLEAR_SECRETS_SCRIPT) { tab.typed = false; return { result: true }; }
    return { result: tab.typed ? 'typed-password' : 'nothing' };
  }
  if (action === 'networkList') return { total: entries.length, requests: entries.map(({ reqid }) => ({ reqid, url: 'https://accounts.example/x' })) };
  if (action === 'networkGet') return entries.find((e) => e.reqid === command.reqid) ?? Promise.reject(new NativeBrowserError('none', 404));
  return { running: true, profileId, tabs: tabs.map(({ id, url }) => ({ id, url, title: '' })), activeTabId: active, width: 1366, height: 768 };
};

const woken: { to: string; title: string; body: string; mission?: string | null; reason?: string }[] = [];
const app = express();
app.use(createDaemonAuthMiddleware({ required: true, token: 'handoff-test-daemon' }));
app.use(express.json());
registerNativeBrowserRoutes(app, { capabilities: async () => ({ available: true, chrome: { available: false, reason: 'none', message: '' } }),
  call: desktop, handoff: { timing: { reloadMs: 60, pollMs: 5 },
  wake: (to, title, body, opts) => { woken.push({ to, title, body, mission: opts?.toMission, reason: opts?.fields?.wake_reason }); } } });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
test.after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

async function send(path: string, body: object | undefined, auth: { token?: string; cookie?: string }) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth.token) headers.authorization = `Bearer ${auth.token}`;
  if (auth.cookie) headers.cookie = `${SESSION_COOKIE}=${auth.cookie}`;
  const res = await fetch(`${base}${path}`, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json() as any };
}
const asAlice = { cookie: cookies.alice };
const ask = (m: { token: string }, body: object = { reason: 'Please sign in again', url: SIGN_IN }) => send('/general/browser-handoff', body, m);
const open = (id: string, auth: { token?: string; cookie?: string } = asAlice) => send(`/native-browser/handoffs/${id}/open`, {}, auth);
const done = (id: string, auth: { token?: string; cookie?: string } = asAlice) => send(`/native-browser/handoffs/${id}/done`, {}, auth);
const agent = (m: { token: string }, action: string, data: object = {}) => send('/native-browser/mission/command', { action, ...data }, m);
const human = (action: string) => send(`/native-browser/${profile.id}/command`, { action, clientId: 'window-00000001' }, asAlice);
const row = (id: string) => db.prepare('SELECT * FROM browser_handoffs WHERE id = ?').get(id) as Record<string, any>;
const events = (missionId: string, type: string) => (db.prepare('SELECT payload FROM events WHERE mission_id = ? AND type = ?').all(missionId, type) as { payload: string }[]).map((e) => JSON.parse(e.payload));
const wakes = (missionId: string) => woken.filter((w) => w.mission === missionId && w.reason === 'browser_handoff');

const SIGN_IN = 'https://accounts.example/signin?token=private';
ensureBrowserHandoffSchema();
beforeEach(() => {
  db.prepare(`DELETE FROM browser_handoffs`).run();
  tabs = []; log = []; entries = []; gate = null; offline = false;
  addTab(SIGN_IN);
});

test('only the General asks, and only the signed-in owner answers', async () => {
  const general = newMission();
  const worker = newMission(profile.id, 'some-worker');
  assert.equal((await ask(worker)).status, 403);
  assert.equal((await send('/general/browser-handoff', { reason: 'x' }, { token: 'handoff-test-daemon' })).status, 403);
  assert.equal((await send('/general/browser-handoff', { reason: 'x' }, {})).status, 401);
  assert.equal((await ask(general, {})).json.code, 'browser_handoff_invalid');
  assert.equal((await ask(general, { reason: 'x', url: 'file:///etc/passwd' })).json.code, 'browser_handoff_invalid');

  const card = await ask(general);
  assert.equal(card.json.status, 'waiting_for_person');
  for (const answer of [open, done]) {
    assert.equal((await answer(card.json.id, {})).status, 401);
    assert.equal((await answer(card.json.id, { token: general.token })).status, 403, 'an agent does not answer its own card');
    assert.equal((await answer(card.json.id, { token: 'handoff-test-daemon' })).status, 403);
    assert.equal((await answer(card.json.id, { cookie: cookies.bob })).status, 404);
  }
  const [event] = events(general.id, 'browser_handoff');
  assert.equal(event.site, 'accounts.example');
  assert.ok(!JSON.stringify(event).includes('private'), 'the address, which may carry a token, stays out of the chat');
});

test('a sign-in card never takes whatever tab is in front: without url it is refused, and the refusal says what to send (Wrong: a card about TikTok shows a salon\'s website)', async () => {
  const general = newMission();
  tabs = [];
  addTab('https://salon.example/');
  for (const body of [{ reason: 'Please sign in to TikTok' }, { reason: 'Please sign in to TikTok', kind: 'sign_in' }, { reason: 'x', url: '  ' }]) {
    const refused = await ask(general, body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(refused.json.code, 'browser_handoff_url_required');
    assert.match(refused.json.error, /"url": "https:\/\/.+"kind": "sign_in"/);
  }
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM browser_handoffs').get() as { n: number }).n, 0);
});

test('a url written differently from the tab\'s finds that tab: trailing slash, query, the address a redirect carries', async () => {
  const general = newMission();
  const cases: [string, string][] = [
    ['https://www.tiktok.example/login/', 'https://www.tiktok.example/login'],
    ['https://www.tiktok.example/login?lang=de#top', 'https://www.tiktok.example/login'],
    ['https://www.tiktok.example/login?redirect_url=https%3A%2F%2Fwww.tiktok.example%2Fupload%3Ffrom%3Dweb', 'https://www.tiktok.example/upload'],
  ];
  for (const [open_, asked] of cases) {
    tabs = [];
    const wanted = addTab(open_);
    addTab('https://salon.example/');
    const card = (await ask(general, { reason: 'Please sign in', url: asked })).json;
    assert.deepEqual([row(card.id).tab_id, row(card.id).url], [wanted.id, wanted.url], open_);
  }
});

test('where more than one tab could be meant, or only another site claims to lead there, the named page is opened instead', async () => {
  const general = newMission();
  for (const open_ of [
    ['https://shop.example/login?account=1', 'https://shop.example/login?account=2'],
    ['https://evil.example/login?continue=https%3A%2F%2Fshop.example%2Flogin'],
    ['https://shop.example/other'],
  ]) {
    tabs = [];
    for (const url of open_) addTab(url);
    const card = (await ask(general, { reason: 'Please sign in', url: 'https://shop.example/login' })).json;
    assert.deepEqual([row(card.id).tab_id, row(card.id).url], [null, 'https://shop.example/login'], open_.join(' '));
  }
});

test('while the person is on the page every command of every agent is refused, on that profile only', async () => {
  const general = newMission();
  const colleague = newMission();
  const music = newMission(flow.id);
  const { json: card } = await ask(general);
  assert.equal((await agent(colleague, 'status')).status, 200, 'a waiting card holds nobody else back');
  assert.equal((await open(card.id)).status, 200);
  log = [];
  for (const action of NATIVE_COMMAND_SETS.commands) {
    for (const mission of [general, colleague]) {
      const answer = await agent(mission, action, { expression: 'document.body.innerText', dialogId: 'd', accept: true, mediaId: 'm' });
      assert.equal(answer.status, 409, action);
      assert.equal(answer.json.code, 'browser_handed_over', action);
      assert.match(answer.json.error, /click Done/);
    }
    // The daemon token with a client id of its own is no person either.
    const daemon = await send(`/native-browser/${profile.id}/command`, { action, clientId: 'window-00000002' }, { token: 'handoff-test-daemon' });
    assert.equal(daemon.json.code, 'browser_handed_over', action);
  }
  assert.deepEqual(log, [], 'not one of them reached the browser');
  assert.equal((await human('status')).status, 200);
  assert.equal((await agent(music, 'evaluate', { expression: '1' })).status, 200);
});

test('a read that was under way when the person opened the page is thrown away, a queued command never runs', async () => {
  const general = newMission();
  const colleague = newMission();
  const { json: card } = await ask(general);
  let reached!: () => void; let release!: () => void;
  const arrived = new Promise<void>((resolve) => { reached = resolve; });
  gate = { action: 'screenshot', reached, open: new Promise<void>((resolve) => { release = resolve; }) };
  const shot = agent(colleague, 'screenshot');
  await arrived;
  assert.equal((await open(card.id)).status, 200);
  release();
  const answer = await shot;
  assert.equal(answer.status, 409);
  assert.ok(!JSON.stringify(answer.json).includes('secret-picture'));

  await done(card.id);
  const second = (await ask(general)).json;
  const arrivedAgain = new Promise<void>((resolve) => { reached = resolve; });
  gate = { action: 'evaluate', reached, open: new Promise<void>((resolve) => { release = resolve; }) };
  const running = agent(colleague, 'evaluate', { expression: 'first' });
  await arrivedAgain;
  const queued = agent(colleague, 'evaluate', { expression: 'second' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const opening = open(second.id);
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  assert.equal((await opening).status, 200);
  assert.equal((await running).status, 409);
  assert.equal((await queued).status, 409);
  assert.ok(!log.some((entry) => entry.command.expression === 'second'));
});

test('a sign-in gets a new document, a confirmation keeps the page', async () => {
  const general = newMission();
  const [tab] = tabs;
  addTab('https://elsewhere.example/');
  active = tab!.id;
  const sign = (await ask(general)).json;
  active = tabs[1]!.id;
  await open(sign.id);
  assert.equal(active, tab!.id, 'the tab the General was on comes to the front');
  assert.ok(actions().includes('reload'));
  await done(sign.id);

  log = [];
  const confirm = (await ask(general, { reason: 'Press the button', kind: 'confirm' })).json;
  await open(confirm.id);
  assert.ok(!actions().includes('reload') && !actions().includes('newTab'));
  await done(confirm.id);
});

test('a page that refuses to reload is replaced by a fresh tab', async () => {
  const general = newMission();
  tabs[0]!.stubborn = true;
  const old = tabs[0]!.id;
  const card = (await ask(general)).json;
  assert.equal((await open(card.id)).status, 200);
  assert.equal(tabs.length, 1);
  assert.notEqual(tabs[0]!.id, old);
  assert.equal(tabs[0]!.url, SIGN_IN);
});

test('closing the window leaves the card usable and what is on the page untouched; Done wakes the same chat once', async () => {
  const general = newMission();
  const { json: card } = await ask(general);
  await open(card.id);
  assert.equal((await send(`/native-browser/handoffs/open?mission=${general.id}`, undefined, asAlice)).json.handoff.id, card.id);
  assert.equal((await send(`/native-browser/handoffs/open?mission=${general.id}`, undefined, { cookie: cookies.bob })).json.handoff, null);
  await human('claimControl');
  await human('releaseControl');
  log = [];
  assert.equal((await open(card.id)).status, 200, 'the card opens it again');
  assert.ok(!actions().includes('reload'), 'nobody else was in: no second reload');

  tabs[0]!.typed = true;
  const before = tabs[0]!.id;
  assert.equal((await done(card.id)).json.handoff.status, 'done');
  assert.equal(tabs[0]!.id, before, 'the page stays open');
  assert.equal((await agent(general, 'evaluate', { expression: 'read' })).json.result.result, 'nothing', 'no password is left in a field');
  assert.equal(wakes(general.id).length, 1);
  assert.match(wakes(general.id)[0].title, /^HANDOFF-DONE/);
  assert.equal(dbApi.currentMainConversation(alice.id), general.id);
  assert.equal((await done(card.id)).status, 409);
  assert.equal(wakes(general.id).length, 1);
  assert.deepEqual(events(general.id, 'browser_handoff_resolved').map((e) => e.status), ['done']);
});

test('a forgotten sign-in frees the profile, after its pages were cleared', async () => {
  const general = newMission();
  const colleague = newMission();
  const { json: card } = await ask(general);
  await open(card.id);
  tabs[0]!.typed = true;
  // What a restart of the daemon leaves: the row, nothing in memory.
  db.prepare('UPDATE browser_handoffs SET held_until = ?').run(Date.now() - 1);
  const read = await agent(colleague, 'evaluate', { expression: 'read' });
  assert.equal(read.json.result.result, 'nothing');
  assert.equal((await agent(general, 'status')).json.code, 'browser_handoff_waiting', 'the chat that asked still waits');
  assert.equal((await open(card.id)).status, 200, 'and its card still works');
});

test('a page that cannot be cleared never comes back to an agent as it was', async () => {
  const general = newMission();
  const { json: card } = await ask(general);
  await open(card.id);
  Object.assign(tabs[0]!, { typed: true, hung: true });
  const old = tabs[0]!.id;
  await done(card.id);
  assert.ok(!tabs.some((tab) => tab.id === old));
  assert.equal(tabs[0]!.url, SIGN_IN);

  const again = (await ask(general)).json;
  await open(again.id);
  tabs[0]!.typed = true;
  offline = true;
  assert.equal((await done(again.id)).status, 200, 'an absent desktop does not keep the person waiting');
  offline = false;
  assert.equal((await agent(general, 'evaluate', { expression: 'read' })).json.result.result, 'nothing');
});

test('the window keeps the profile while it is open, but not for ever', async () => {
  const general = newMission();
  const { json: card } = await ask(general);
  await open(card.id);
  db.prepare('UPDATE browser_handoffs SET held_until = ?').run(Date.now() + 60_000);
  await human('status');
  assert.ok(row(card.id).held_until > Date.now() + 5 * 60_000);
  db.prepare('UPDATE browser_handoffs SET opened_at = ?, held_until = ?').run(Date.now() - MAX_HOLD_MS, Date.now() + 500);
  await human('status');
  assert.ok(row(card.id).held_until <= Date.now() + 500);
});

test('a new request replaces the card of the same chat, another chat keeps its own', async () => {
  const general = newMission();
  const other = newMission();
  const first = (await ask(general)).json;
  const theirs = (await ask(other)).json;
  const second = (await ask(general, { reason: 'Please confirm', url: 'https://pay.example/confirm', kind: 'confirm' })).json;
  assert.equal(row(first.id).status, 'replaced');
  assert.equal(row(theirs.id).status, 'pending');
  assert.equal((await open(first.id)).status, 409);
  await open(second.id);
  assert.ok(tabs.some((tab) => tab.url === 'https://pay.example/confirm'), 'a page that was not open is opened');
  assert.equal((await ask(other)).status, 409, 'nobody puts a new card over the page in use');
  await open(theirs.id);
  assert.equal(row(second.id).held_until, null, 'one card at a time has the profile');
  await done(theirs.id);
  assert.equal((await agent(other, 'status')).status, 200);
  assert.equal((await agent(general, 'status')).json.code, 'browser_handoff_waiting');
  assert.equal((await ask(general, { withdraw: true })).json.status, 'withdrawn');
  assert.equal((await agent(general, 'status')).status, 200);
});

test('a deleted or archived chat and an old card leave no lock behind', async () => {
  const colleague = newMission();
  for (const end of ['delete', 'archive', 'expire'] as const) {
    const general = newMission();
    const { json: card } = await ask(general);
    await open(card.id);
    assert.equal((await ask(general, { withdraw: true })).status, 409, 'the General does not pull the page away from the person');
    if (end === 'delete') {
      db.pragma('foreign_keys = OFF');
      db.prepare('DELETE FROM missions WHERE id = ?').run(general.id);
      db.pragma('foreign_keys = ON');
    }
    if (end === 'archive') dbApi.setMissionArchived(alice.id, general.id, true);
    if (end === 'expire') db.prepare('UPDATE browser_handoffs SET expires_at = 1 WHERE id = ?').run(card.id);
    assert.equal((await agent(colleague, 'status')).status, 409, `${end}: the person may still be typing`);
    db.prepare('UPDATE browser_handoffs SET held_until = 1 WHERE id = ?').run(card.id);
    assert.equal((await agent(colleague, 'status')).status, 200, end);
    assert.equal(row(card.id).status, 'expired', end);
  }
});

test('what the browser logged during the sign-in stays private', async () => {
  const general = newMission();
  const { json: card } = await ask(general);
  await open(card.id);
  entries = [1, 2, 3].map((reqid) => ({ reqid, timestamp: Date.now(), postData: 'password=typed' }));
  await done(card.id);
  assert.deepEqual((await agent(general, 'networkList')).json.result.requests, []);
  const refused = await agent(general, 'networkGet', { reqid: 2 });
  assert.equal(refused.status, 403);
  assert.ok(!JSON.stringify(refused.json).includes('typed'));
  entries.push({ reqid: 4, timestamp: Date.now() + 1_000 }, { reqid: 5, timestamp: Date.now() + 2_000 });
  assert.deepEqual((await agent(general, 'networkList')).json.result.requests.map((r: { reqid: number }) => r.reqid), [4, 5]);
  assert.equal((await agent(general, 'networkGet', { reqid: 4 })).status, 200);
});

test('a waiting card puts the mark on the project of its chat', async () => {
  const general = newMission();
  dbApi.linkProjectConversation('handoff-project', general.id);
  const { json: card } = await ask(general);
  assert.equal(projectNotices(alice.id).find((n) => n.project === 'handoff-project')?.waiting, true);
  await done(card.id);
  assert.notEqual(projectNotices(alice.id).find((n) => n.project === 'handoff-project')?.waiting, true);
});

test('the clearing script empties secrets and leaves the rest of a form alone', () => {
  const input = (type: string, name: string, value: string) => ({ tagName: 'INPUT', type, name, id: '', autocomplete: '', value });
  const fields = [input('password', 'a', 'x'), input('text', 'password', 'shown'), input('tel', 'otp', '123456'), input('text', 'email', 'me'),
    input('text', 'postcode', '1010'), input('hidden', 'password_token', 'csrf')];
  const inner = input('password', 'b', 'x');
  const host = { tagName: 'DIV', shadowRoot: { querySelectorAll: () => [inner] } };
  assert.equal(runInNewContext(CLEAR_SECRETS_SCRIPT, { document: { querySelectorAll: () => [...fields, host] } }), true);
  assert.deepEqual([...fields, inner].map((f) => f.value), ['', '', '', 'me', '1010', 'csrf', '']);
});
