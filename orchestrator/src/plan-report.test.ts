/**
 * The end of a work plan (phase 3): once every package is done, struck or
 * stuck, the General is asked ONCE for its closing report, with a table that
 * names every package; a restart does not ask again, and a report that leaves
 * a package out is refused.
 *
 * `npm test -- src/plan-report.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import express from 'express';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { getHost } = await import('./host/index.js');
await import('../tests/helpers/claude-provider.js');

const dbModule = await import('./db.js');
const { dbApi } = dbModule;
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { requestPlanReportIfSettled, watchPlanSettling, planReportRecord } = await import('./plan-report.js');
const { planView } = await import('./plan-service.js');

/** The record the plan stores with the General's report. */
function recordOf(planId: string): string {
  return planReportRecord(planView(dbApi.getPlan(planId)!, dbApi.listPlanItems(planId)).items);
}
const { registerPlanRoutes } = await import('./plugins-bundled/kanban/plan-routes.js');

// The wake this request schedules must never start a real CLI.
const host = getHost();
const original = host.spawn;
host.spawn = ((_cmd, _args, _options) => {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.pid = 4245;
  child.kill = () => { child.emit('exit', 0); child.emit('close', 0); return true; };
  return child;
}) as typeof host.spawn;
after(() => { host.spawn = original; });

const GENERAL = 'Report-General';
upsertAgent({ name: GENERAL, system_prompt: 'the General',
  config: { cwd: process.env.TIMON_HOME, backend: 'claude', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName(GENERAL);
const generalMission = randomUUID();
dbApi.createMission(generalMission, GENERAL, 'the General leads');

const app = express();
app.use((req, _res, next) => { req.auth = { kind: 'daemon-token', user: null, isSuperadmin: true }; next(); });
app.use(express.json());
registerPlanRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

function newPlan(title: string) {
  const out = dbApi.createPlanWithItems({
    project: 'shop', title, createdByMission: generalMission,
    items: [
      { text: 'Save the list', kind: 'code', acceptance: ['the list survives a reload'], base: 'main' },
      { text: 'Look up sync options', kind: 'research', acceptance: ['two options are compared in a note'] },
    ],
  });
  return out;
}

function reportRequests(planId: string) {
  return dbApi.listMessagesForMission(generalMission, 500)
    .filter((m) => m.to_agent === GENERAL && m.payload.includes(`PLAN-REPORT ${planId}`));
}

test('a plan with a package left to do is not asked for its report', () => {
  const { plan, items } = newPlan('Not yet');
  dbApi.dropPlanItem(items[0]!.id, 'not needed after all');
  assert.equal(requestPlanReportIfSettled(plan.id), false);
  assert.equal(reportRequests(plan.id).length, 0);
});

test('a settled plan asks the General once, naming every package without a table (the maintainer 09/12: no detail tables in the chat)', () => {
  const { plan, items } = newPlan('Settles');
  dbApi.dropPlanItem(items[0]!.id, 'not needed after all');
  dbApi.dropPlanItem(items[1]!.id, 'answered by the person');
  assert.equal(requestPlanReportIfSettled(plan.id), true);
  assert.equal(requestPlanReportIfSettled(plan.id), false, 'asked once');
  const sent = reportRequests(plan.id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to_mission, generalMission, 'the General mission that wrote the plan reads it');
  const body = (JSON.parse(sent[0]!.payload) as { body: string }).body;
  for (const item of items) assert.match(body, new RegExp(`^- #${item.id} ${item.text}`, 'm'));
  assert.match(body, /answered by the person/);
  assert.doesNotMatch(body, /\|---/, 'no table in the request');
  assert.match(body, /one sentence per package/);
  assert.match(body, /plan_report/);
  // Plan 6.7: the closing report reaches the person, not only the database.
  assert.match(body, /Then tell the person in the chat, in two or three plain sentences/);
  // The stamp is durable: a restart reads it back and does not ask again.
  assert.ok(dbApi.getPlan(plan.id)?.report_requested_at);
});

test('striking the last open package through the route asks for the report', async () => {
  const { plan, items } = newPlan('Struck by route');
  dbApi.dropPlanItem(items[0]!.id, 'not needed after all');
  const r = await fetch(`${base}/api/plans/${plan.id}/items/${items[1]!.id}/drop`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'the person struck it' }),
  });
  assert.equal(r.status, 200, await r.text());
  assert.equal(reportRequests(plan.id).length, 1);
});

test('a package closed by the daemon settles its plan through todo_done', async () => {
  const stop = watchPlanSettling();
  try {
    const { plan, items } = newPlan('Closed by daemon');
    dbApi.dropPlanItem(items[0]!.id, 'not needed after all');
    dbApi.updateProjectTodo(items[1]!.id, { status: 'done', progress: 'done' });
    const deadline = Date.now() + 3000;
    while (reportRequests(plan.id).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.equal(reportRequests(plan.id).length, 1);
  } finally {
    stop();
  }
});

test('the report must name every package, then the plan closes', async () => {
  const { plan, items } = newPlan('Reported');
  dbApi.dropPlanItem(items[0]!.id, 'not needed after all');
  dbApi.dropPlanItem(items[1]!.id, 'answered by the person');
  const post = (report: string) => fetch(`${base}/api/plans/${plan.id}/report`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ report }),
  });
  const partial = await post(`#${items[0]!.id} was struck: not needed after all.`);
  assert.equal(partial.status, 409);
  assert.equal(((await partial.json()) as { code: string }).code, 'plan_report_incomplete');
  const full = await post(`#${items[0]!.id} struck, not needed. #${items[1]!.id} struck, answered by the person.`);
  assert.equal(full.status, 200, await full.text());
  assert.equal(dbApi.getPlan(plan.id)?.state, 'closed');
  // The detail tables are kept with the report on record, below the General's words.
  const stored = dbApi.getPlan(plan.id)?.report ?? '';
  assert.ok(stored.startsWith(`#${items[0]!.id} struck, not needed.`), stored);
  assert.match(stored, /## Record \(written by TIMON\)/);
  assert.match(stored, /\| Package \| Title \| Stage \| Review @ commit \| Merge commit \| Why open \|/);
  assert.match(stored, /\| Package \| Planned \| Ran \|/);
});

test('G4: the plan record shows who the plan said builds each package next to who ran it', () => {
  const { plan, items } = dbApi.createPlanWithItems({
    project: 'shop', title: 'Who built it', createdByMission: generalMission,
    items: [
      { text: 'Save the list', kind: 'code', acceptance: ['the list survives a reload'], base: 'main',
        assignment: { worker: 'shop.coder', model: 'claude-sonnet-5-5', why: 'one module and its tests' } },
      { text: 'Look up sync options', kind: 'research', acceptance: ['two options are compared in a note'] },
    ],
  });
  dbApi.dropPlanItem(items[0]!.id, 'not needed after all');
  dbApi.dropPlanItem(items[1]!.id, 'answered by the person');
  assert.equal(requestPlanReportIfSettled(plan.id), true);
  const body = recordOf(plan.id);
  assert.match(body, /\| Package \| Planned \| Ran \|/);
  assert.doesNotMatch((JSON.parse(reportRequests(plan.id)[0]!.payload) as { body: string }).body, /Planned/, 'not in the chat');
  assert.match(body, new RegExp(`\\| #${items[0]!.id} \\| shop\\.coder \\(claude-sonnet-5-5\\) \\| no code run \\|`));
  assert.match(body, new RegExp(`\\| #${items[1]!.id} \\| not planned \\| no code run \\|`));
});

test('the plan record carries measured times per package, never estimates', () => {
  const { db } = dbModule;
  const { plan, items } = newPlan('Measured');
  const t0 = 1_800_000_000_000;
  const sec = 1000;
  // One chain: code (73 s), review (61 s), rework code (61 s), review (40 s), merge.
  const chain: { id: string; type: 'code' | 'review' | 'merge'; iteration: number; run?: [number, number]; updated: number }[] = [
    { id: randomUUID(), type: 'code', iteration: 1, run: [0, 73], updated: 74 },
    { id: randomUUID(), type: 'review', iteration: 1, run: [100, 161], updated: 162 },
    { id: randomUUID(), type: 'code', iteration: 2, run: [200, 261], updated: 262 },
    { id: randomUUID(), type: 'review', iteration: 2, run: [300, 340], updated: 341 },
    { id: randomUUID(), type: 'merge', iteration: 1, updated: 464 },
  ];
  const root = chain[0]!.id;
  for (const [i, t] of chain.entries()) {
    dbApi.createTask(t.id, `step ${i}`, GENERAL, { type: t.type });
    db.prepare(`UPDATE tasks SET status = 'DONE', iteration = ?, verification_root_id = ?, created_at = ?, updated_at = ?,
                started_at = ?, todo_id = ? WHERE id = ?`)
      .run(t.iteration, i === 0 ? null : root, t0 + i, t0 + t.updated * sec, t.run ? t0 + t.run[0] * sec : null,
        i === 0 ? items[0]!.id : null, t.id);
    if (t.run) {
      const m = randomUUID();
      dbApi.createMission(m, GENERAL, `run ${i}`);
      db.prepare(`UPDATE missions SET task_id = ?, status = 'completed', started_at = ?, ended_at = ? WHERE id = ?`)
        .run(t.id, t0 + t.run[0] * sec, t0 + t.run[1] * sec, m);
    }
  }
  db.prepare(`UPDATE project_todo SET promoted_task_id = ? WHERE id = ?`).run(root, items[0]!.id);
  dbApi.updateProjectTodo(items[0]!.id, { status: 'done', progress: 'done' });
  dbApi.dropPlanItem(items[1]!.id, 'answered by the person');
  assert.equal(requestPlanReportIfSettled(plan.id), true);
  const body = recordOf(plan.id);
  // Build 73 + 61 s, review 61 + 40 s, two rounds, first run to merge 464 s.
  assert.match(body, new RegExp(`\| #${items[0]!.id} \| 2:14 \| 1:41 \| 2 \| 7:44 to merge \|`));
  // A package that never ran has no times: it says so instead of guessing.
  assert.match(body, new RegExp(`\| #${items[1]!.id} \| not measured \| not measured \| not measured \| not measured \|`));
  assert.match(body, /"not measured" is not estimated/);
});
