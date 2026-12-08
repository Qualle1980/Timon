/**
 * A `research` task linked to a TODO or a trigger gets no `doc` follow-up: its
 * report already lives in the TODO. A hand-launched research and the other
 * types are unchanged. A `chore` opened by a routine gets none either: it
 * replays the same job on every tick.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { db, dbApi, type TaskRow } from './db.js';
import { writeRoles } from './projects.js';
import { agentDir } from './paths.js';
import { maybeCreateDocTask } from './doc-task.js';
await import('../tests/helpers/claude-provider.js');


const PROJECT = 'acme';
writeRoles(PROJECT, { doc: { agent: 'acme.librarian', backend: 'claude', model: 'sonnet' } });
mkdirSync(agentDir('acme.librarian'), { recursive: true });
writeFileSync(join(agentDir('acme.librarian'), 'config.json'), JSON.stringify({ role: 'librarian', project: PROJECT }));
writeFileSync(join(agentDir('acme.librarian'), 'system-prompt.md'), 'librarian');

async function docFor(type: TaskRow['type'], link: { todoId?: number; triggerId?: string; routineId?: string } = {}): Promise<TaskRow | undefined> {
  const id = randomUUID();
  dbApi.createTask(id, `${type} task`, 'acme.worker', { type, project: PROJECT });
  if (link.todoId !== undefined) dbApi.setTaskTodoId(id, link.todoId);
  if (link.triggerId !== undefined) db.prepare(`UPDATE tasks SET trigger_id = ? WHERE id = ?`).run(link.triggerId, id);
  if (link.routineId !== undefined) dbApi.setTaskRoutine(id, link.routineId);
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'done' });
  await maybeCreateDocTask(dbApi.getTask(id)!);
  return dbApi.listTasks().find((t) => t.type === 'doc' && t.deps.includes(id));
}

test('research linked to a TODO gets no doc', async () => {
  assert.equal(await docFor('research', { todoId: 42 }), undefined);
});

test('research born from a trigger gets no doc', async () => {
  assert.equal(await docFor('research', { triggerId: 'trg-1' }), undefined);
});

test('a hand-launched research keeps its doc', async () => {
  assert.ok(await docFor('research'));
});

test('code and chore tasks are unchanged', async () => {
  assert.ok(await docFor('code', { todoId: 42 }));
  assert.ok(await docFor('chore'));
});

test('a chore opened by a routine gets no doc', async () => {
  assert.equal(await docFor('chore', { routineId: 'rtn-1' }), undefined);
});

test('a code or research task opened by a routine keeps its doc', async () => {
  assert.ok(await docFor('code', { routineId: 'rtn-1' }));
  assert.ok(await docFor('research', { routineId: 'rtn-1' }));
});

test('a task of a struck plan package gets no doc, its review included (live test 7, L7-7)', async () => {
  const { items } = dbApi.createPlanWithItems({ project: PROJECT, title: 'Help page', items: [
    { text: 'help page', kind: 'code' as const, acceptance: ['the page opens'], base: 'main' },
    { text: 'log', kind: 'code' as const, acceptance: ['the log saves'], base: 'main' },
  ] });
  const [struck, kept] = items;
  dbApi.dropPlanItem(struck!.id, 'not needed after all');
  // The code task of the struck package and its review (whose chain root carries the package).
  const code = randomUUID();
  dbApi.createTask(code, 'Hilfeseite', 'acme.worker', { type: 'code', project: PROJECT });
  dbApi.setTaskTodoId(code, struck!.id);
  dbApi.updateTaskStatus(code, 'DONE', { doneComment: 'closed with its package' });
  const review = randomUUID();
  dbApi.createTask(review, 'review iter:1 — Hilfeseite', 'acme.worker', { type: 'review', project: PROJECT });
  dbApi.setTaskVerificationMeta(review, 1, code);
  dbApi.updateTaskStatus(review, 'DONE', { doneComment: 'pass' });
  await maybeCreateDocTask(dbApi.getTask(review)!);
  await maybeCreateDocTask(dbApi.getTask(code)!);
  const docs = dbApi.listTasks().filter((t) => t.type === 'doc' && (t.deps.includes(review) || t.deps.includes(code)));
  assert.deepEqual(docs, [], 'nothing to document for a struck package');
  // A package that was not struck keeps its doc.
  assert.ok(await docFor('code', { todoId: kept!.id }));
});
