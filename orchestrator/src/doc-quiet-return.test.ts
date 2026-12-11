/**
 * A `doc` task the librarian closes with `doc_outcome: nothing_new` sends no
 * return to the General: the empty return only cost a wake-up. The `task_done`
 * event stays published, and every other close is delivered as before.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-doc-quiet-return-test-'));

const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { handleTaskDone, handleTaskBlocked } = await import('./wake.js');
const { enqueueMissionReturn } = await import('./mission-return.js');
const { registerRoutes, closeTask } = await import('./plugins-bundled/kanban/routes.js');
const { buildDocDescription, buildVaultToolDocDescription } = await import('./doc-task.js');
const { vaultLayout } = await import('./vault-layout.js');

function returnsTo(agent: string, taskId: string) {
  return dbApi.listInbox(agent, { limit: 100 })
    .map((m) => JSON.parse(m.payload) as { kind?: string; task_id?: string })
    .filter((p) => p.task_id === taskId);
}

async function withApi<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { kind: 'daemon-token', user: null, isSuperadmin: true }; next(); });
  registerRoutes(app);
  const server = app.listen(0);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try { return await fn(`http://127.0.0.1:${port}`); } finally { server.close(); }
}

/** A task with its mission (the mission carries a parent, as a dispatched one does). */
function setup(type: 'doc' | 'code'): { taskId: string; missionId: string } {
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, `${type} task`, 'p.librarian', { type });
  dbApi.createMission(missionId, 'p.librarian', `${type} task`);
  dbApi.setMissionLineage(missionId, { parentAgent: '_main', taskId });
  dbApi.assignTaskMission(taskId, missionId);
  return { taskId, missionId };
}

async function close(missionId: string, body: Record<string, unknown>): Promise<number> {
  return withApi(async (base) => {
    const r = await fetch(`${base}/api/tasks/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-TIMON-Mission': missionId },
      body: JSON.stringify({ outcome: 'done', ...body }),
    });
    return r.status;
  });
}

test('doc DONE with nothing_new: no message for the General, task_done still published', async () => {
  const { taskId, missionId } = setup('doc');
  let published = 0;
  const listener = (ev: { kind: string; taskId?: string }): void => {
    if (ev.kind === 'task_done' && ev.taskId === taskId) published++;
  };
  bus.on('event', listener);
  try {
    assert.equal(await close(missionId, { comment: 'Nothing to add.', doc_outcome: 'nothing_new' }), 200);
  } finally { bus.off('event', listener); }
  assert.equal(published, 1);
  handleTaskDone(taskId);
  assert.equal(returnsTo('_main', taskId).length, 0);
  assert.equal(dbApi.isTaskReturnNotified(taskId), true);
  // The mission-return path stays quiet too.
  assert.equal(enqueueMissionReturn(missionId, 'completed'), false);
  assert.equal(returnsTo('_main', taskId).length, 0);
});

test('doc DONE with nothing_new needs no comment', async () => {
  const { taskId, missionId } = setup('doc');
  assert.equal(await close(missionId, { doc_outcome: 'nothing_new' }), 200);
  handleTaskDone(taskId);
  assert.equal(returnsTo('_main', taskId).length, 0);
});

test('doc DONE with written is delivered', async () => {
  const { taskId, missionId } = setup('doc');
  assert.equal(await close(missionId, { comment: 'Proposed a note.', doc_outcome: 'written' }), 200);
  handleTaskDone(taskId);
  assert.equal(returnsTo('_main', taskId).length, 1);
});

test('doc DONE without outcome is delivered', async () => {
  const { taskId, missionId } = setup('doc');
  assert.equal(await close(missionId, { comment: 'done' }), 200);
  handleTaskDone(taskId);
  assert.equal(returnsTo('_main', taskId).length, 1);
});

test('doc BLOCKED is delivered', () => {
  const { taskId } = setup('doc');
  dbApi.updateTaskStatus(taskId, 'BLOCKED', { blockedReason: 'no vault' });
  assert.equal(dbApi.getTask(taskId)?.status, 'BLOCKED');
  assert.equal(dbApi.getTask(taskId)?.doc_outcome ?? null, null);
});

test('a non-doc task closed with nothing_new is still delivered', async () => {
  const { taskId, missionId } = setup('code');
  assert.equal(await close(missionId, { comment: 'work', doc_outcome: 'nothing_new' }), 200);
  handleTaskDone(taskId);
  assert.equal(returnsTo('_main', taskId).length, 1);
});

test('an invalid doc_outcome is rejected', async () => {
  const { taskId, missionId } = setup('doc');
  assert.equal(await close(missionId, { comment: 'x', doc_outcome: 'maybe' }), 400);
  assert.equal(dbApi.getTask(taskId)?.status === 'DONE', false);
});

test('both librarian descriptions mention doc_outcome', () => {
  const task = dbApi.getTask(setup('code').taskId)!;
  assert.match(buildDocDescription(task, null, vaultLayout(null)), /doc_outcome/);
  assert.match(buildVaultToolDocDescription(task, null), /doc_outcome/);
  assert.match(buildDocDescription(task, null, vaultLayout(null)), /nothing_new/);
  assert.match(buildVaultToolDocDescription(task, null), /nothing_new/);
});

/** Messages in the General's inbox that mention the task, whatever their shape. */
function mentions(agent: string, taskId: string): number {
  return dbApi.listInbox(agent, { limit: 200 }).filter((m) => m.payload.includes(taskId)).length;
}

/** A doc task DONE with an outcome, closed straight in the database: no handleTaskDone ran. */
function doneDoc(outcome: 'written' | 'nothing_new'): { taskId: string; missionId: string } {
  const s = setup('doc');
  dbApi.setTaskDocOutcome(s.taskId, outcome);
  dbApi.updateTaskStatus(s.taskId, 'DONE', { comment: 'closed' });
  assert.equal(dbApi.isTaskReturnNotified(s.taskId), false);
  return s;
}

test('mission-return alone: doc DONE nothing_new enqueues nothing and is marked handled', () => {
  const { taskId, missionId } = doneDoc('nothing_new');
  assert.equal(enqueueMissionReturn(missionId, 'completed'), false);
  assert.equal(mentions('_main', taskId), 0);
  assert.equal(dbApi.isTaskReturnNotified(taskId), true);
});

test('mission-return alone: doc DONE written is delivered', () => {
  const { taskId, missionId } = doneDoc('written');
  assert.equal(enqueueMissionReturn(missionId, 'completed'), true);
  assert.equal(mentions('_main', taskId), 1);
});

for (const outcome of [null, 'nothing_new'] as const) {
  test(`doc BLOCKED (doc_outcome ${outcome}) is delivered by wake and by mission-return`, () => {
    const a = setup('doc');
    dbApi.setTaskDocOutcome(a.taskId, outcome);
    dbApi.updateTaskStatus(a.taskId, 'BLOCKED', { blockedReason: 'no vault' });
    handleTaskBlocked(a.taskId, 'no vault');
    assert.ok(mentions('_main', a.taskId) >= 1);

    const b = setup('doc');
    dbApi.setTaskDocOutcome(b.taskId, outcome);
    dbApi.updateTaskStatus(b.taskId, 'BLOCKED', { blockedReason: 'no vault' });
    assert.equal(enqueueMissionReturn(b.missionId, 'completed'), true);
    assert.equal(mentions('_main', b.taskId), 1);
  });
}

/** `PUT /api/tasks/:id` with status DONE: the path `timon task done <id>` and `kanban_update` take. */
async function putDone(taskId: string, body: Record<string, unknown>): Promise<number> {
  return withApi(async (base) => {
    const r = await fetch(`${base}/api/tasks/${taskId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'DONE', ...body }),
    });
    return r.status;
  });
}

test('PUT status DONE with doc_outcome nothing_new stores it and enqueues nothing for the General', async () => {
  const { taskId, missionId } = setup('doc');
  assert.equal(await putDone(taskId, { doc_outcome: 'nothing_new', done_comment: 'Nothing to add.' }), 200);
  assert.equal(dbApi.getTask(taskId)?.doc_outcome, 'nothing_new');
  handleTaskDone(taskId);
  assert.equal(mentions('_main', taskId), 0);
  assert.equal(enqueueMissionReturn(missionId, 'completed'), false);
  assert.equal(mentions('_main', taskId), 0);
});

test('PUT status DONE with doc_outcome written, or none, is delivered', async () => {
  for (const extra of [{ doc_outcome: 'written' }, {}]) {
    const { taskId } = setup('doc');
    assert.equal(await putDone(taskId, { done_comment: 'Proposed a note.', ...extra }), 200);
    handleTaskDone(taskId);
    assert.equal(mentions('_main', taskId), 1);
  }
});

test('PUT status DONE with an invalid doc_outcome is rejected and leaves the task open', async () => {
  const { taskId } = setup('doc');
  assert.equal(await putDone(taskId, { doc_outcome: 'maybe', done_comment: 'x' }), 400);
  assert.notEqual(dbApi.getTask(taskId)?.status, 'DONE');
});

test('PUT status DONE nothing_new on a non-doc task is still delivered', async () => {
  const { taskId } = setup('code');
  assert.equal(await putDone(taskId, { doc_outcome: 'nothing_new', done_comment: 'work' }), 200);
  handleTaskDone(taskId);
  assert.equal(mentions('_main', taskId), 1);
});

test('the librarian system prompt closes with doc_outcome, like both doc task descriptions', async () => {
  const { LIBRARIAN_SYSTEM_PROMPT } = await import('./librarian.js');
  assert.match(LIBRARIAN_SYSTEM_PROMPT, /doc_outcome/);
  assert.match(LIBRARIAN_SYSTEM_PROMPT, /nothing_new/);
  assert.match(LIBRARIAN_SYSTEM_PROMPT, /kanban_mark_as_done/);
  // The old instruction (no field) must be gone, and nobody names a flag the command lacks.
  assert.doesNotMatch(LIBRARIAN_SYSTEM_PROMPT, /task done <TASK_ID> --comment "summary"/);
  const task = dbApi.getTask(setup('code').taskId)!;
  for (const text of [buildDocDescription(task, null, vaultLayout(null)), buildVaultToolDocDescription(task, null)]) {
    assert.match(text, /kanban_mark_as_done/);
    assert.match(text, /timon task mark-as-done[^`]*--doc-outcome/);
  }
});

test('the MCP kanban_update schema and the CLI done command accept doc_outcome', async () => {
  const catalog = await import('../bin/timon-mcp-catalog.mjs') as {
    TOOLS: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
  };
  const update = catalog.TOOLS.find((t) => t.name === 'kanban_update');
  assert.ok(update?.inputSchema.properties.doc_outcome, 'kanban_update schema lacks doc_outcome');
  const { readFileSync } = await import('node:fs');
  const cli = readFileSync(new URL('../bin/timon', import.meta.url), 'utf8');
  const start = cli.indexOf('async function cmdTaskDone(');
  const fn = cli.slice(start, cli.indexOf('async function cmdTaskMarkMerged', start));
  assert.match(fn, /takeFlag\(argv, 'doc-outcome'\)/);
  assert.match(fn, /doc_outcome/);
});

/** Runs the real `timon task update` process against the kanban routes. */
async function cliTaskUpdate(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const timon = fileURLToPath(new URL('../bin/timon', import.meta.url));
  return withApi((base) => new Promise((resolve, reject) => {
    const env = { ...process.env, TIMON_API: base, TIMON_RESOURCE_GUARD_ENABLED: '0' };
    delete env.TIMON_API_TOKEN;
    const child = spawn(process.execPath, [timon, 'task', 'update', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (c: Buffer | string) => { stdout += String(c); });
    child.stderr.on('data', (c: Buffer | string) => { stderr += String(c); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  }));
}

test('CLI task update --status DONE --doc-outcome nothing_new stores it and enqueues nothing for the General', async () => {
  const { taskId, missionId } = setup('doc');
  const r = await cliTaskUpdate([taskId, '--status', 'DONE', '--done-comment', 'Nothing to add.', '--doc-outcome', 'nothing_new']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(dbApi.getTask(taskId)?.doc_outcome, 'nothing_new');
  handleTaskDone(taskId);
  assert.equal(mentions('_main', taskId), 0);
  assert.equal(enqueueMissionReturn(missionId, 'completed'), false);
});

test('CLI task update --status DONE without --doc-outcome, or with written, is delivered', async () => {
  for (const extra of [[], ['--doc-outcome', 'written']]) {
    const { taskId } = setup('doc');
    const r = await cliTaskUpdate([taskId, '--status', 'DONE', '--done-comment', 'Proposed a note.', ...extra]);
    assert.equal(r.code, 0, r.stderr);
    handleTaskDone(taskId);
    assert.equal(mentions('_main', taskId), 1);
  }
});

test('CLI task update rejects an invalid --doc-outcome and leaves the task open', async () => {
  const { taskId } = setup('doc');
  const r = await cliTaskUpdate([taskId, '--status', 'DONE', '--done-comment', 'x', '--doc-outcome', 'maybe']);
  assert.notEqual(r.code, 0);
  assert.notEqual(dbApi.getTask(taskId)?.status, 'DONE');
});

test('landing path: closeTask without docOutcome keeps a stored nothing_new and enqueues nothing', async () => {
  const { taskId, missionId } = setup('doc');
  dbApi.setTaskDocOutcome(taskId, 'nothing_new');
  // What landing-pump closeLanded does: no docOutcome in the options.
  closeTask(taskId, dbApi.getTask(taskId)!, 'DONE', { doneComment: 'Taken over as abc' });
  assert.equal(dbApi.getTask(taskId)?.doc_outcome, 'nothing_new');
  handleTaskDone(taskId);
  assert.equal(mentions('_main', taskId), 0);
  assert.equal(enqueueMissionReturn(missionId, 'completed'), false);
});

test('closeTask BLOCKED clears a stored doc_outcome; an explicit value replaces it', () => {
  const a = setup('doc');
  dbApi.setTaskDocOutcome(a.taskId, 'nothing_new');
  closeTask(a.taskId, dbApi.getTask(a.taskId)!, 'BLOCKED', { blockedReason: 'no vault' });
  assert.equal(dbApi.getTask(a.taskId)?.doc_outcome, null);
  const b = setup('doc');
  dbApi.setTaskDocOutcome(b.taskId, 'nothing_new');
  closeTask(b.taskId, dbApi.getTask(b.taskId)!, 'DONE', { doneComment: 'x', docOutcome: 'written' });
  assert.equal(dbApi.getTask(b.taskId)?.doc_outcome, 'written');
});
