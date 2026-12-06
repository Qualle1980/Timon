/**
 * The plan duty (phase 3): while the General leads, none of its worker tasks
 * exists or starts without a package of its work plan. The daemon's own
 * follow-ups, routines and the person's own tasks are never concerned, and
 * the switch turns it off.
 *
 * `npm test -- src/plan-gate.test.ts`
 */
import './test-home.js';
import '../tests/helpers/all-backends.js';
import '../tests/helpers/no-load-gate.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

const { dbApi } = await import('./db.js');
const { config, setConfig } = await import('./config/load.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { registerRoutes } = await import('./plugins-bundled/kanban/routes.js');
const { registerPlanRoutes } = await import('./plugins-bundled/kanban/plan-routes.js');
const { startDispatcher } = await import('./dispatcher.js');
const { setSetting, invalidateSettingsCache } = await import('./settings.js');

const GENERAL = 'Jarvis';
const OWNER = randomUUID();

function fence(on: boolean): void {
  const cfg = config();
  setConfig({ ...cfg, host: { ...cfg.host, isolation: { ...cfg.host.isolation, windows: { ...cfg.host.isolation.windows, enabled: on } } } });
}

upsertAgent({ name: GENERAL, system_prompt: 'the General', config: { backend: 'grok', model: 'grok-4.6', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
upsertAgent({ name: 'shop.coder', system_prompt: 'a worker', config: { backend: 'grok', model: 'grok-4.6', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName(GENERAL);
fence(true);
dbApi.upsertProject('shop', { cwd: process.cwd() });

const generalMission = randomUUID();
dbApi.createMission(generalMission, GENERAL, 'the General leads', undefined, OWNER);
const workerMission = randomUUID();
dbApi.createMission(workerMission, 'shop.coder', 'a worker mission', undefined, OWNER);

const app = express();
app.use((req, _res, next) => {
  const as = req.header('x-test-as');
  const permissions = ['kanban:read', 'kanban:write'];
  if (as === 'general') req.auth = { kind: 'api-token', isSuperadmin: false, actorId: OWNER, permissions, missionId: generalMission };
  if (as === 'worker') req.auth = { kind: 'api-token', isSuperadmin: false, actorId: OWNER, permissions, missionId: workerMission };
  if (as === 'person') req.auth = { kind: 'api-token', isSuperadmin: false, actorId: OWNER, permissions };
  next();
});
app.use(express.json());
registerRoutes(app);
registerPlanRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function post(path: string, as: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-as': as }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as Record<string, unknown> };
}

async function plan(): Promise<{ id: string; items: Array<{ id: number }> }> {
  const r = await post('/api/plans', 'general', {
    title: 'Gate', project: 'shop',
    items: [
      { text: 'Code it', kind: 'code', acceptance: ['the change is covered by a test'], base: 'main' },
      { text: 'Look it up', kind: 'research', acceptance: ['two sources are named in the note'] },
    ],
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.plan as { id: string; items: Array<{ id: number }> };
}

const task = (extra: Record<string, unknown> = {}) => ({ title: 'work', agent_name: 'shop.coder', type: 'code', project: 'shop', base: 'main', ...extra });

test('the General\'s kanban_add without a plan package is refused with plan_item_required', async () => {
  const r = await post('/api/tasks', 'general', task());
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.code, 'plan_item_required');
  assert.match(String(r.json.error), /plan_submit/);
  // A plain idea of the notebook is no package either.
  const idea = dbApi.insertProjectTodo({ text: 'loose idea', project: 'shop', ownerUserId: OWNER });
  assert.equal((await post('/api/tasks', 'general', task({ todo_id: idea.id }))).status, 409);
});

test('a package of the plan lets the task through, once, with the full pipeline only', async () => {
  const p = await plan();
  const code = p.items[0]!.id;
  assert.equal((await post('/api/tasks', 'general', task({ todo_id: code, pipeline: 'code-self' }))).status, 409, 'no review = refused');
  assert.equal((await post('/api/tasks', 'general', task({ todo_id: code, type: 'research' }))).status, 409, 'wrong kind');
  const ok = await post('/api/tasks', 'general', task({ todo_id: code }));
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  // Its chain lives: a second task on the same package is refused.
  assert.equal((await post('/api/tasks', 'general', task({ todo_id: code }))).status, 409);
  // plan_item_start passes the same gate.
  const started = await post(`/api/plans/${p.id}/items/${p.items[1]!.id}/start`, 'general', { agent_name: 'shop.coder' });
  assert.equal(started.status, 201, JSON.stringify(started.json));
});

test('a person, a worker mission and a review are not under the plan duty', async () => {
  assert.equal((await post('/api/tasks', 'person', task())).status, 201);
  assert.equal((await post('/api/tasks', 'worker', task())).status, 201);
});

test('the dispatcher blocks a task the General slipped past the gate, once, and starts none', async () => {
  const smuggled = randomUUID();
  dbApi.createTask(smuggled, 'smuggled', 'shop.coder', { type: 'code', project: 'shop', creatorMissionId: generalMission, ownerUserId: OWNER });
  // Daemon follow-ups and routines of the same General run as before.
  const followUp = randomUUID();
  dbApi.createTask(followUp, 'doc after merge', 'shop.coder', { type: 'doc', project: 'shop', creatorMissionId: generalMission, parentTaskId: smuggled, ownerUserId: OWNER });
  const stop = startDispatcher(20);
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    stop();
  }
  const blocked = dbApi.getTask(smuggled)!;
  assert.equal(blocked.status, 'BLOCKED');
  assert.match(blocked.blocked_reason_code ?? '', /plan_item_required/);
  assert.equal(dbApi.listMissionsByTask(smuggled).length, 0);
  assert.doesNotMatch(dbApi.getTask(followUp)?.blocked_reason_code ?? '', /plan_item_required/);
});

test('switched off, the General creates tasks freely', async () => {
  assert.deepEqual(setSetting('TIMON_PLAN_REQUIRED', 'false'), { ok: true });
  invalidateSettingsCache();
  try {
    assert.equal((await post('/api/tasks', 'general', task())).status, 201);
  } finally {
    setSetting('TIMON_PLAN_REQUIRED', null);
    invalidateSettingsCache();
  }
});

test('with the worker fence off there is no plan duty', async () => {
  fence(false);
  try {
    assert.equal((await post('/api/tasks', 'general', task())).status, 201);
  } finally {
    fence(true);
  }
});

test('a review created by hand while the General integrates is refused with review_outside_chain', async () => {
  for (const as of ['general', 'worker', 'person']) {
    const r = await post('/api/tasks', as, task({ type: 'review', title: 'look at it' }));
    assert.equal(r.status, 409, `${as}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, 'review_outside_chain');
    assert.match(String(r.json.error), /reopen its existing review/);
  }
  // Without the worker fence nobody integrates for the person: a review by hand stays possible.
  fence(false);
  try {
    assert.equal((await post('/api/tasks', 'person', task({ type: 'review', title: 'look at it' }))).status, 201);
  } finally {
    fence(true);
  }
});
