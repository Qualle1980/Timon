/**
 * Permission requests go to the General first (the maintainer, 04/12/2026, after Kreislauf test 2):
 * the General gives its workers what they need for their task, as the main session does;
 * only person-only actions reach the person, and the person is alerted only when the
 * General lets its window pass. Each test names the wrong variant it guards against.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import express from 'express';

const { dbApi } = await import('./db.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const {
  requestPermission, listPending, generalDeciderFor, decideAsGeneral, setGeneralDecideMsForTest, resolvePermission, noticeToGeneral,
  setGeneralPermissionWake,
} = await import('./permissions.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
const { callsForTurn } = await import('./wake.js');

const GENERAL = 'Jarvis';
upsertAgent({ name: GENERAL, system_prompt: 'the General', config: { backend: 'claude', model: 'opus', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
upsertAgent({ name: 'p.coder', system_prompt: 'a worker', config: { backend: 'claude', model: 'opus', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName(GENERAL);

/** A General mission and a worker mission on a code task the General drives. */
function delegated(): { general: string; worker: string; taskId: string } {
  const general = randomUUID();
  dbApi.createMission(general, GENERAL, 'the General');
  const worker = randomUUID();
  dbApi.createMission(worker, 'p.coder', 'a worker');
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'pizza: keep the cart total', 'p.coder', { type: 'code', creatorMissionId: general });
  dbApi.assignTaskMission(taskId, worker);
  return { general, worker, taskId };
}

const bash = (missionId: string, command: string) => ({
  mission_id: missionId, agent: 'p.coder', tool_name: 'Bash', input: { command }, tool_use_id: randomUUID(),
});

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

function inboxOf(general: string): string[] {
  return dbApi.listMessagesForMission(general, 50).filter((m) => m.to_mission === general).map((m) => m.payload);
}

function alertsFor(worker: string): number {
  return dbApi.listNotifications({ limit: 200 }).filter((n) => n.mission_id === worker && n.type === 'action_required').length;
}

test('a worker request goes to its General, not to the person (Wrong: every Bash alerts the maintainer)', async () => {
  const { general, worker } = delegated();
  const pending = requestPermission(bash(worker, 'node scripts/seed.js'));
  await tick();
  const [card] = listPending(worker);
  assert.ok(card, 'the request waits');
  const inbox = inboxOf(general);
  assert.equal(inbox.length, 1, 'one message in the General\'s inbox');
  assert.match(inbox[0]!, /PERMISSION-REQUEST: p\.coder asks for Bash/, 'the title carries the wake word');
  assert.match(inbox[0]!, /node scripts\/seed\.js/);
  assert.ok(inbox[0]!.includes(card.id), 'the message names the request id');
  // Fable 09/12 #3e: the footer after the command stays short and still names the decision.
  const body = String((JSON.parse(inbox[0]!) as { body: string }).body);
  const footer = body.slice(body.indexOf('node scripts/seed.js') + 'node scripts/seed.js'.length);
  assert.ok(footer.length <= 700, `footer of ${footer.length} chars`);
  for (const word of ['permission_decide', 'allow', 'deny', 'ask_person', 'the worker waits']) assert.ok(footer.includes(word), word);
  // Kreislauf test 3: the message sat unread because the wake loop does not give an
  // informational message a turn. It must be one that wakes the General.
  const row = dbApi.listMessagesForMission(general, 50).find((m) => m.to_mission === general)!;
  assert.equal(callsForTurn(row), true, 'the message wakes the General');
  assert.equal(alertsFor(worker), 0, 'no alert for the person');
  // Kreislauf test 3b: the app rang for each request the General answered alone.
  const request = dbApi.listEvents(worker).find((e) => e.type === 'permission_request');
  assert.match(String(request?.payload), /"decider":"general"/, 'the card says the General decides, so the app stays silent');

  assert.deepEqual(decideAsGeneral(card.id, general, 'allow', 'the task seeds its test data'), { ok: true });
  const decision = await pending;
  assert.equal(decision.behavior, 'allow');
  const event = dbApi.listEvents(worker).find((e) => e.type === 'permission_general_decided');
  assert.ok(event, 'the decision is audited on the worker');
  assert.match(String(event.payload), /the task seeds its test data/);
});

test('a General deny reaches the worker with the reason', async () => {
  const { general, worker } = delegated();
  const pending = requestPermission(bash(worker, 'curl https://example.com'));
  await tick();
  const [card] = listPending(worker);
  assert.deepEqual(decideAsGeneral(card!.id, general, 'deny', 'the task needs no network'), { ok: true });
  const decision = await pending;
  assert.equal(decision.behavior, 'deny');
  assert.match((decision as { message: string }).message, /the task needs no network/);
});

test('a person-only request goes to the General too; it cannot allow it, only hand it on (the maintainer: no worker alerts me directly)', async () => {
  const { general, worker } = delegated();
  assert.deepEqual(generalDeciderFor(bash(worker, 'rm -rf src')), { agent: GENERAL, missionId: general });
  const pending = requestPermission(bash(worker, 'git push origin HEAD'));
  await tick();
  const [card] = listPending(worker);
  const inbox = inboxOf(general);
  assert.equal(inbox.length, 1, 'the General hears of it');
  assert.match(inbox[0]!, /ask_person/);
  assert.equal(alertsFor(worker), 0, 'not the person, not yet');
  const refused = decideAsGeneral(card!.id, general, 'allow', 'looks fine');
  assert.equal(refused.ok, false, 'the General never allows a person-only action');
  const { bus } = await import('./bus.js');
  const rang: unknown[] = [];
  const listener = (ev: { kind: string; sound?: string }) => { if (ev.kind === 'notifications_changed' && ev.sound) rang.push(ev.sound); };
  bus.on('event', listener as never);
  try {
    assert.deepEqual(decideAsGeneral(card!.id, general, 'ask_person', 'the task ends with a push'), { ok: true });
  } finally {
    bus.off('event', listener as never);
  }
  assert.deepEqual(rang, ['approval'], 'the forwarded card rings for the person, once');
  assert.equal(alertsFor(worker), 1, 'the person is asked through the General');
  assert.ok(dbApi.listEvents(worker).some((e) => e.type === 'permission_general_forwarded'));
  assert.equal(listPending(worker).length, 1, 'still the person\'s to answer');
  resolvePermission(card!.id, { behavior: 'deny', message: 'test' });
  await pending;
});

test('only the General of the same owner answers, never the worker or another mission (Wrong: a worker approves itself)', async () => {
  const { general, worker } = delegated();
  const pending = requestPermission(bash(worker, 'node build.js'));
  await tick();
  const [card] = listPending(worker);
  const self = decideAsGeneral(card!.id, worker, 'allow', 'I need it');
  assert.equal(self.ok, false);
  const sibling = randomUUID();
  dbApi.createMission(sibling, 'p.coder', 'another worker');
  assert.equal(decideAsGeneral(card!.id, sibling, 'allow', 'sure').ok, false);
  assert.equal(listPending(worker).length, 1, 'still waiting');
  assert.deepEqual(decideAsGeneral(card!.id, general, 'deny', 'not needed'), { ok: true });
  await pending;
});

test('a worker on a task nobody leads goes to the General agent too; the General\'s own chat stays with the person', async () => {
  const lone = randomUUID();
  dbApi.createMission(lone, 'p.coder', 'a worker');
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'no lead', 'p.coder', { type: 'code' });
  dbApi.assignTaskMission(taskId, lone);
  assert.deepEqual(generalDeciderFor(bash(lone, 'node x.js')), { agent: GENERAL, missionId: null });
  const pending = requestPermission(bash(lone, 'node x.js'));
  await tick();
  const [card] = listPending(lone);
  assert.equal(alertsFor(lone), 0, 'no alert for the person');
  const queued = dbApi.listAllInbox({ status: 'pending', limit: 500 }).find((m) => m.payload.includes(card!.id));
  assert.ok(queued, 'queued for the General agent');
  assert.equal(queued.to_agent, GENERAL);
  assert.equal(callsForTurn(queued), true, 'and it wakes it');
  resolvePermission(card!.id, { behavior: 'deny', message: 'test' });
  await pending;
  const chat = randomUUID();
  dbApi.createMission(chat, GENERAL, 'the person talks to the General');
  assert.equal(generalDeciderFor({ mission_id: chat, tool_name: 'Bash', input: { command: 'node x.js' } }), null);
});

test('a worker\'s question goes to the General, which answers it or hands it on (the maintainer: the General checks first)', async () => {
  const { general, worker } = delegated();
  const questions = [{ question: 'Which coupon code gives 10 % off?' }];
  const pending = requestPermission({ mission_id: worker, agent: 'p.coder', tool_name: 'ask_user', input: { questions }, tool_use_id: randomUUID() });
  await tick();
  const [card] = listPending(worker);
  assert.ok(card, 'the question waits');
  assert.match(inboxOf(general).at(-1)!, /PERMISSION-REQUEST/);
  assert.match(inboxOf(general).at(-1)!, /online too/, 'the General is told to look it up first');
  assert.equal(alertsFor(worker), 0, 'the person is not asked');
  assert.equal(decideAsGeneral(card!.id, general, 'allow', 'x').ok, false, 'a question is answered, not allowed');
  assert.deepEqual(decideAsGeneral(card!.id, general, 'answer', 'PIZZA10, as the task says'), { ok: true });
  const decision = await pending;
  assert.match((decision as { message: string }).message, /PIZZA10, as the task says/);
});

test('a worker\'s notice goes to the General, not to the person (the maintainer: nothing of a worker reaches me directly)', () => {
  const { general, worker, taskId } = delegated();
  assert.equal(noticeToGeneral(worker, { type: 'alert', title: 'I am stuck', body: 'tests fail', taskId }), true);
  assert.match(inboxOf(general).at(-1)!, /WORKER-NOTICE/);
  assert.match(inboxOf(general).at(-1)!, /I am stuck/);
  const chat = randomUUID();
  dbApi.createMission(chat, GENERAL, 'the General itself');
  assert.equal(noticeToGeneral(chat, { type: 'report', title: 'done', body: null, taskId: null }), false, 'the General notifies the person itself');
});

test('without the General\'s answer in its window, the General is woken again, the person is not (Wrong: the worker alerts the maintainer)', async () => {
  setGeneralDecideMsForTest(60);
  try {
    const { general, worker } = delegated();
    const pending = requestPermission(bash(worker, 'node slow.js'));
    await tick();
    assert.equal(inboxOf(general).length, 1);
    await tick(150);
    assert.equal(alertsFor(worker), 0, 'the person is never alerted by a worker');
    assert.equal(inboxOf(general).length, 2, 'a reminder for the General');
    assert.ok(inboxOf(general).some((m) => m.includes('PERMISSION-REQUEST (still waiting)')));
    assert.ok(dbApi.listEvents(worker).some((e) => e.type === 'permission_general_reminded'));
    const [card] = listPending(worker);
    resolvePermission(card!.id, { behavior: 'deny', message: 'test' });
    await pending;
  } finally {
    setGeneralDecideMsForTest(null);
  }
});

test('once the General hands a request on, it is not woken again for it (Kreislauf test 3b, F-7)', async () => {
  setGeneralDecideMsForTest(60);
  try {
    const { general, worker } = delegated();
    const pending = requestPermission(bash(worker, 'rm -rf build'));
    await tick();
    const [card] = listPending(worker);
    assert.deepEqual(decideAsGeneral(card!.id, general, 'ask_person', 'the task rebuilds from scratch'), { ok: true });
    await tick(150);
    assert.equal(inboxOf(general).length, 1, 'no "still waiting" after the hand-on');
    assert.ok(!dbApi.listEvents(worker).some((e) => e.type === 'permission_general_reminded'));
    resolvePermission(card!.id, { behavior: 'deny', message: 'test' });
    await pending;
  } finally {
    setGeneralDecideMsForTest(null);
  }
});

test('route: only a mission token reaches it; the person-only /resolve stays closed to mission tokens', async () => {
  const { general, worker } = delegated();
  const pending = requestPermission(bash(worker, 'node gen.js'));
  await tick();
  const [card] = listPending(worker);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const mission = req.header('X-Test-Mission');
    if (req.header('X-Test-Anonymous')) { next(); return; }
    req.auth = mission
      ? { kind: 'api-token', user: null, actorId: 'u-owner', isSuperadmin: false, missionId: mission, permissions: [] } as unknown as typeof req.auth
      : { kind: 'daemon-token', user: null, isSuperadmin: true };
    next();
  });
  registerRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, headers: Record<string, string>, body: unknown) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    const decide = `/api/general/permissions/${card!.id}/decide`;
    assert.equal((await post(decide, { 'X-Test-Anonymous': '1' }, { decision: 'allow', reason: 'x' })).status, 401);
    assert.equal((await post(decide, {}, { decision: 'allow', reason: 'x' })).status, 403, 'the daemon token is no General');
    assert.equal((await post(decide, { 'X-Test-Mission': worker }, { decision: 'allow', reason: 'x' })).status, 403);
    assert.equal((await post(decide, { 'X-Test-Mission': general }, { decision: 'maybe', reason: 'x' })).status, 400);
    const viaResolve = await post(`/api/permissions/${card!.id}/resolve`, { 'X-Test-Mission': general }, { behavior: 'allow' });
    assert.equal(viaResolve.status, 403, 'the person-only route is unchanged');
    const ok = await post(decide, { 'X-Test-Mission': general }, { decision: 'allow', reason: 'generates the fixtures' });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal((await pending).behavior, 'allow');
  } finally {
    server.close();
  }
});

test('route: a person cannot write to a worker, only to the General (the maintainer: a president never orders a soldier)', async () => {
  const { general, worker } = delegated();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const mission = req.header('X-Test-Mission');
    req.auth = mission
      ? { kind: 'api-token', user: null, actorId: 'u-owner', isSuperadmin: false, missionId: mission, permissions: [] } as unknown as typeof req.auth
      : { kind: 'session', user: { id: 'u-person' }, isSuperadmin: true } as unknown as typeof req.auth;
    next();
  });
  registerRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, headers: Record<string, string>, body: unknown) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    for (const path of [`/api/agents/${worker}/send`, `/api/missions/${worker}/steer`]) {
      const r = await post(path, {}, { input: 'do it differently' });
      assert.equal(r.status, 403, path);
      const body = await r.json() as { code?: string; general_agent?: string; general_mission_id?: string };
      assert.equal(body.code, 'worker_through_general', path);
      assert.equal(body.general_agent, GENERAL);
      assert.equal(body.general_mission_id, general, 'the app can open the General\'s conversation');
    }
    const fromGeneral = await post(`/api/agents/${worker}/send`, { 'X-Test-Mission': general }, { input: 'fix the test' });
    const generalBody = await fromGeneral.json() as { code?: string };
    assert.notEqual(generalBody.code, 'worker_through_general', 'the General still instructs its worker');
  } finally {
    server.close();
  }
});

// Last in the file: it notes a current conversation for the account-less owner the tests above share.
test('only the current General conversation decides; one it replaced does not (Wrong: a replaced or stand-in Jarvis answers)', async () => {
  const { general: replaced, worker } = delegated();
  const current = randomUUID();
  dbApi.createMission(current, GENERAL, 'the General, moved to a new conversation');
  dbApi.setCurrentMainConversation(null, current);
  const pending = requestPermission(bash(worker, 'node migrate.js'));
  await tick();
  const [card] = listPending(worker);
  const refused = decideAsGeneral(card!.id, replaced, 'allow', 'looks fine');
  assert.equal(refused.ok, false);
  assert.equal(refused.ok === false ? refused.code : null, 'general_superseded');
  assert.equal(listPending(worker).length, 1, 'still waiting');
  assert.deepEqual(decideAsGeneral(card!.id, current, 'deny', 'not needed'), { ok: true });
  await pending;
});

test('a worker request wakes the General at once, not at the next inbox sweep (live test 12: up to 30 s each)', async () => {
  const woken: string[] = [];
  setGeneralPermissionWake((agent) => woken.push(agent));
  try {
    const { worker } = delegated();
    const pending = requestPermission(bash(worker, 'node scripts/wake.js'));
    await tick();
    assert.deepEqual(woken, [GENERAL], 'the wake loop is kicked for the General right away');
    const [card] = listPending(worker);
    resolvePermission(card!.id, { behavior: 'deny', message: 'test' });
    await pending;
  } finally {
    setGeneralPermissionWake(null);
  }
});
