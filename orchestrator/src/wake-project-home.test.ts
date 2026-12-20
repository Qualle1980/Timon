/**
 * Owner decision 2026-12-20: a return goes into the main chat of ITS project, which is woken there at
 * once, and not into the chat the person has open for another project. The General still works in one
 * chat at a time: a working one is waited for, and the person always comes first (live test 4: a
 * woken old chat held the place and the person's messages failed with `slot_busy`).
 *
 * The real wake loop, real processes and the real routes. A text with "hold" keeps a turn open.
 *
 * `npm test -- src/wake-project-home.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_WAKE_SWEEP_MS = '100';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());
const { upsertAgent, killAgent, isRunning, getTurnState, claimGeneralForDelivery, sendToAgent } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { setMainAgentName } = await import('./main-agent.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');
const { createSpawnHandler } = await import('./http-helpers.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
const { createProject } = await import('./projects.js');
const { projectHome } = await import('./project-home.js');
const { projectNotices } = await import('./project-notices.js');
const { startWake, leadingMainMission } = await import('./wake.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

/** While this file exists, no turn is held. */
const RELEASED = join(mkdtempSync(join(tmpdir(), 'wake-home-')), 'released');
const release = () => writeFileSync(RELEASED, '');
const SCRIPT = `
const { existsSync } = require('node:fs');
const out = (e) => console.log(JSON.stringify(e));
out({ type: 'system', payload: { subtype: 'init', session_id: 'session-' + process.pid } });
const result = () => out({ type: 'result', payload: { subtype: 'success', is_error: false, result: 'ok' } });
process.stdin.on('data', (d) => {
  if (!String(d).includes('hold')) return result();
  const timer = setInterval(() => { if (existsSync(${JSON.stringify(RELEASED)})) { clearInterval(timer); result(); } }, 20);
});
`;
const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: true, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'mcp-bridge', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) { return { cmd: WITNESS_CLI, args: ['-e', SCRIPT], cwd: opts.cfg.cwd, initialStdin: `${opts.message.replace(/\n/g, ' ')}\n` }; },
  writeUserInput(proc, text) { proc.stdin.write(`${text.replace(/\n/g, ' ')}\n`); },
  parseLine(line) { return [JSON.parse(line) as NormalizedEvent]; },
  extractSessionId(event) { return (event.payload as { session_id?: string }).session_id ?? null; },
};
const removeDialect = registerDialect('home-test', 'home', dialect);
const removeProfile = registerProfile('home-test', {
  id: 'home', dialect: 'home', label: 'Home', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});
const GENERAL = 'homegeneral';
const WORKER = 'homeworker';
for (const name of [GENERAL, WORKER]) upsertAgent({
  name, system_prompt: 'You are a witness.',
  config: { role: name === GENERAL ? 'orchestrator' : 'worker', backend: 'home', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'default' },
});
setMainAgentName(GENERAL);
for (const slug of ['alpha', 'beta', 'gamma']) createProject(slug, { name: slug });

type Account = ReturnType<typeof createTestAccount>;
let person: Account;
let accounts = 0;
const account = (): Account => {
  accounts += 1;
  return createTestAccount(dbApi, { email: `home-${accounts}@example.test`, name: 'Owner', passwordHash: 'x', isSuperadmin: true });
};
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.auth = { kind: 'session', user: person, isSuperadmin: true }; next(); });
app.post('/api/missions', createSpawnHandler());
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

let stop: (() => void) | null = null;
const stopLoop = () => { stop?.(); stop = null; };
async function quiet(): Promise<void> {
  stopLoop();
  for (const m of dbApi.listRunningMissions()) killAgent(m.id, { source: 'test' });
  await until(() => dbApi.listRunningMissions().length === 0, 'all stopped');
}
beforeEach(async () => { await quiet(); rmSync(RELEASED, { force: true }); person = account(); });
after(async () => {
  await quiet();
  server.close();
  removeProfile();
  removeDialect();
});

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function post(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() as Record<string, unknown> };
}
const send = (id: string, input: string) => post(`/api/agents/${id}/send`, { input });
const idle = (id: string) => !getTurnState(id)?.turnActive;
/** A chat the person really had, filed under `project`; the newest one is their current conversation. */
async function chat(project?: string): Promise<string> {
  const r = await post('/api/missions', { agent: GENERAL, mission: 'hello', source_channel: 'web' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const id = String(r.json.mission_id);
  await until(() => !!dbApi.getMission(id)?.session_id && idle(id) && dbApi.listEvents(id).some((e) => e.type === 'result'), 'the first answer');
  if (project) dbApi.linkProjectConversation(project, id);
  return id;
}
/** The notice of a finished task of `project` that the chat `creator` started. */
function notice(creator: string | null, project: string | null, text: string, owner = person.id): string {
  const taskId = randomUUID();
  dbApi.createTask(taskId, text, WORKER, { type: 'code', creatorMissionId: creator, seriesId: creator, ownerUserId: owner, project });
  const worker = randomUUID();
  dbApi.createMission(worker, WORKER, text, { channel: 'dispatcher' }, owner);
  dbApi.setMissionLineage(worker, { taskId });
  dbApi.finishMission(worker, 'completed', 0);
  return dbApi.enqueueMessage({ id: randomUUID(), fromMission: worker, fromAgent: 'orchestrator-wake', ownerUserId: owner,
    toAgent: GENERAL, kind: 'notification', payload: JSON.stringify({ kind: 'wake_recap', title: text, body: text, task_id: taskId }) }).id;
}
const status = (id: string) => dbApi.getMessage(id)?.status;
/** How often the thread of `mission` was given the message `id`. */
const reads = (mission: string, id: string) => dbApi.listEvents(mission)
  .filter((e) => e.type === 'user' && JSON.stringify(e.payload).includes(id)).length;
const wakes = () => dbApi.listMissions(200, [GENERAL]).filter((m) => m.source_channel === 'wake' && m.owner_user_id === person.id).length;

test('a return of project alpha wakes alpha\'s chat, not the one open for beta, and the pointer stays', { timeout: 30_000 }, async () => {
  const alpha = await chat('alpha');
  const beta = await chat('beta');
  // Started from beta's chat: the project of the task decides, not who started it.
  const id = notice(beta, 'alpha', 'alpha finished');
  stop = startWake();
  await until(() => status(id) === 'picked', 'the delivery');
  assert.equal(reads(alpha, id), 1);
  assert.equal(reads(beta, id), 0);
  assert.equal(wakes(), 0);
  assert.equal(dbApi.currentMainConversation(person.id), beta, 'only a person moves the pointer');
  assert.deepEqual(projectNotices(person.id).map((n) => [n.project, n.new]), [['alpha', true]]);
  const answered = await send(beta, 'and I go on here');
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
});

test('the General works in the open chat: the return waits, then reaches its project, once', { timeout: 30_000 }, async () => {
  const alpha = await chat('alpha');
  const beta = await chat('beta');
  await send(beta, 'hold on');
  await until(() => !idle(beta), 'beta works');
  const id = notice(alpha, 'alpha', 'alpha finished');
  stop = startWake();
  await pause(1_800);
  assert.equal(status(id), 'pending', 'nothing was cut, nothing given up');
  assert.ok(isRunning(beta) && !idle(beta));
  assert.equal(dbApi.getMessage(id)?.to_mission, alpha, 'its age no longer expires it');
  release();
  await until(() => status(id) === 'picked', 'the delivery after the turn');
  assert.equal(reads(alpha, id), 1);
  assert.equal(reads(beta, id), 0);
});

test('the person writes elsewhere while a project works: no error, their turn runs, the project goes on afterwards', { timeout: 40_000 }, async () => {
  const alpha = await chat('alpha');
  const beta = await chat('beta');
  const id = notice(alpha, 'alpha', 'hold: a long decision for alpha');
  stop = startWake();
  await until(() => status(id) === 'picked' && !idle(alpha), 'alpha works on its return');
  const answered = await send(beta, 'hold, this is mine');
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  assert.ok(isRunning(beta), 'the person has the General');
  assert.ok(!isRunning(alpha));
  assert.equal(dbApi.currentMainConversation(person.id), beta);
  const goOn = dbApi.listInbox(GENERAL, { status: 'pending', limit: 20 }).filter((m) => m.to_mission === alpha);
  assert.equal(goOn.length, 1, 'one message makes alpha go on');
  assert.match(goOn[0]!.payload, /a long decision for alpha/);
  await pause(1_500);
  assert.ok(isRunning(beta) && !idle(beta), 'the waiting project does not cut the person');
  release();
  await until(() => status(goOn[0]!.id) === 'picked', 'alpha goes on');
  assert.equal(reads(alpha, goOn[0]!.id), 1);
  assert.equal(reads(alpha, id), 1, 'the return itself was delivered once');
});

test('a new chat of the person, with or without a project, is not refused by a project at work', { timeout: 40_000 }, async () => {
  const alpha = await chat('alpha');
  await chat('beta');
  for (const extra of [{ project: 'gamma' }, {}]) {
    const id = notice(alpha, 'alpha', 'hold: alpha decides');
    stop = startWake();
    await until(() => status(id) === 'picked' && !idle(alpha), 'alpha works');
    stopLoop();
    const r = await post('/api/missions', { agent: GENERAL, mission: 'hello', source_channel: 'web', ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const goOn = dbApi.listInbox(GENERAL, { status: 'pending', limit: 20 }).filter((m) => m.to_mission === alpha);
    assert.equal(goOn.length, 1);
    dbApi.expirePendingMessages(goOn.map((m) => m.id));
    await until(() => idle(String(r.json.mission_id)), 'the new chat answered');
  }
});

test('a message written while a delivery is stopping this very chat waits for it and gets through', { timeout: 30_000 }, async () => {
  const alpha = await chat('alpha');
  const beta = await chat('beta');
  const claiming = claimGeneralForDelivery(alpha);
  const sent = send(beta, 'just now');
  const place = await claiming;
  await pause(200);
  place?.release();
  const answered = await sent;
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  assert.ok(isRunning(beta));
});

test('two projects: each return reaches its own chat, one after the other', { timeout: 40_000 }, async () => {
  const alpha = await chat('alpha');
  const beta = await chat('beta');
  await chat('gamma');
  const a = notice(alpha, 'alpha', 'alpha finished');
  const b = notice(beta, 'beta', 'beta finished');
  stop = startWake();
  await until(() => status(a) === 'picked' && status(b) === 'picked', 'both deliveries', 20_000);
  assert.deepEqual([reads(alpha, a), reads(beta, a), reads(beta, b), reads(alpha, b)], [1, 0, 1, 0]);
  assert.equal(dbApi.listRunningMissions().filter((m) => m.agent_name === GENERAL && m.owner_user_id === person.id).length, 1, 'one General at a time');
});

test('a restart delivers what waited, and never twice what a crash left unmarked', { timeout: 30_000 }, async () => {
  const alpha = await chat('alpha');
  const beta = await chat('beta');
  const waited = notice(alpha, 'alpha', 'waited for the restart');
  // The crash: the thread holds the message, its row still says pending.
  const crashed = notice(alpha, 'alpha', 'delivered before the crash');
  const place = await claimGeneralForDelivery(alpha);
  dbApi.insertEvent(alpha, 'user', { type: 'user', message: { role: 'user', content: 'x' }, origin: { kind: 'wake', from: 'orchestrator-wake', message_ids: [crashed] } });
  place?.release();
  await pause(5);
  stop = startWake();
  await until(() => status(waited) === 'picked' && status(crashed) === 'picked', 'both settled');
  stopLoop();
  stop = startWake();
  await pause(1_500);
  assert.equal(reads(alpha, waited), 1);
  assert.equal(reads(alpha, crashed), 1);
  assert.equal(reads(beta, waited), 0);
});

test('as before: same project, no project, deleted project, stopped chat, a chat Timon opened', { timeout: 60_000 }, async () => {
  const alpha = await chat('alpha');
  const open = await chat('beta');
  const toOpen = async (id: string, why: string) => {
    stop = startWake();
    await until(() => status(id) === 'picked', why);
    stopLoop();
    assert.equal(reads(open, id), 1, why);
    assert.equal(reads(alpha, id), 0, why);
    await until(() => idle(open), 'answered');
  };
  assert.equal(projectHome('alpha', person.id)?.missionId, alpha);
  dbApi.linkProjectConversation('alpha', open);
  await toOpen(notice(alpha, 'alpha', 'the open chat is of this project too'), 'same project');
  dbApi.unlinkProjectConversation('alpha', open);
  await toOpen(notice(open, null, 'of no project but the open chat\'s'), 'no project');
  await toOpen(notice(alpha, 'nowhere', 'its project is gone'), 'deleted project');
  dbApi.finishMission(alpha, 'terminated', -1, 'user_stop');
  dbApi.reopenMission(alpha);
  dbApi.finishMission(alpha, 'terminated', -1, 'user_stop');
  await toOpen(notice(open, 'alpha', 'its chat was stopped by the person'), 'stopped chat');
  const wake = randomUUID();
  dbApi.createMission(wake, GENERAL, 'inbox', { channel: 'wake', meta: { parent_agent: GENERAL } }, person.id);
  dbApi.setMissionSession(wake, randomUUID());
  dbApi.finishMission(wake, 'completed', 0);
  dbApi.linkProjectConversation('gamma', wake);
  await toOpen(notice(open, 'gamma', 'only a wake chat there'), 'wake chat');
});

test('another account\'s chat of the same project never receives it', { timeout: 30_000 }, async () => {
  const mine = person;
  const alphaOfOther = await (async () => { person = account(); const id = await chat('alpha'); await chat('beta'); return id; })();
  const other = person;
  person = mine;
  const open = await chat('beta');
  const id = notice(open, 'alpha', 'alpha finished');
  stop = startWake();
  await until(() => status(id) === 'picked', 'the delivery');
  assert.equal(reads(alphaOfOther, id), 0);
  assert.equal(reads(open, id), 1);
  assert.deepEqual(projectNotices(other.id).filter((n) => n.new), []);
});

test('a blocked task names its project\'s chat as the one that leads it', async () => {
  const alpha = await chat('alpha');
  const open = await chat('beta');
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'blocked', WORKER, { type: 'code', creatorMissionId: open, seriesId: open, ownerUserId: person.id, project: 'alpha' });
  assert.equal(leadingMainMission(dbApi.getTask(taskId)!)?.id, alpha);
  assert.equal(await sendToAgent(alpha, 'x') === 'delivered', false, 'nothing was started for that');
});

test('a worker\'s permission request stays with the open chat while its project\'s chat rests', { timeout: 30_000 }, async () => {
  const alpha = await chat('alpha');
  const open = await chat('beta');
  const id = notice(alpha, 'alpha', 'PERMISSION-REQUEST: homeworker asks for Bash');
  stop = startWake();
  await until(() => status(id) === 'picked', 'the delivery');
  assert.deepEqual([reads(open, id), reads(alpha, id)], [1, 0]);
});
