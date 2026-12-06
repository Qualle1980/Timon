/**
 * Worker progress from its own step list (plan after app test 8, phase 5.2):
 * TodoWrite, an ACP plan, a codex todo list and the Claude task tools give
 * `progress_done` of `progress_total`; the latest list wins; no list gives null.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { dbApi } from './db.js';
import { AGENTS_DIR } from './paths.js';
import {
  applyStepTool, clearStepProgress, missionProgressFields, missionStepProgress, noteStepEvent,
  progressFields, progressLine, progressOf, PROGRESS_STEP_MAX,
} from './mission-progress.js';
import { AcpEventMapper } from './backends/acp/events.js';
import { enqueueMissionReturn } from './mission-return.js';
import { formatInboxDigest, type DigestMessage } from './wake-digest.js';

for (const a of ['progress-worker', 'progress-pilot']) mkdirSync(join(AGENTS_DIR, a), { recursive: true });

type Todo = { content: string; status: string; activeForm?: string };
const todoWrite = (todos: Todo[], extra: Record<string, unknown> = {}) => ({
  type: 'assistant', ...extra,
  message: { role: 'assistant', content: [{ type: 'tool_use', id: randomUUID(), name: 'TodoWrite', input: { todos } }] },
});
const toolUse = (name: string, input: Record<string, unknown>) => ({
  type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: randomUUID(), name, input }] },
});
function mission(): string {
  const id = randomUUID();
  dbApi.createMission(id, 'progress-worker', 'work');
  return id;
}
/** As `processEvent` does: stored first, then noted. */
function emit(id: string, type: string, payload: Record<string, unknown>): void {
  dbApi.insertEvent(id, type, payload);
  noteStepEvent(id, type, payload);
}

test('a TodoWrite series counts 0/3, then 1/3, then 3/3 (wrong: stale or invented numbers)', () => {
  const id = mission();
  emit(id, 'assistant', todoWrite([
    { content: 'Read the code', status: 'in_progress' }, { content: 'Fix it', status: 'pending' }, { content: 'Test it', status: 'pending' },
  ]));
  assert.deepEqual(missionStepProgress(id), { done: 0, total: 3, step: 'Read the code' });
  emit(id, 'assistant', todoWrite([
    { content: 'Read the code', status: 'completed' }, { content: 'Fix it', status: 'in_progress' }, { content: 'Test it', status: 'pending' },
  ]));
  assert.deepEqual(missionStepProgress(id), { done: 1, total: 3, step: 'Fix it' });
  emit(id, 'assistant', todoWrite([
    { content: 'Read the code', status: 'completed' }, { content: 'Fix it', status: 'completed' }, { content: 'Test it', status: 'completed' },
  ]));
  assert.deepEqual(missionStepProgress(id), { done: 3, total: 3, step: null });
});

test('a new list replaces the old one whole (wrong: steps of both added up)', () => {
  const id = mission();
  emit(id, 'assistant', todoWrite([
    { content: 'a', status: 'completed' }, { content: 'b', status: 'completed' }, { content: 'c', status: 'pending' },
  ]));
  emit(id, 'assistant', todoWrite([{ content: 'x', status: 'pending' }, { content: 'y', status: 'pending' }]));
  assert.deepEqual(missionStepProgress(id), { done: 0, total: 2, step: null });
});

test('no step list gives null fields, never a guess', () => {
  const id = mission();
  emit(id, 'assistant', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } });
  emit(id, 'assistant', toolUse('Bash', { command: 'npm test' }));
  assert.equal(missionStepProgress(id), null);
  assert.deepEqual(progressFields(missionStepProgress(id)), { progress_done: null, progress_total: null, progress_step: null });
  assert.equal(progressLine(null), null);
  // An empty list is no list either.
  emit(id, 'assistant', todoWrite([]));
  assert.equal(missionStepProgress(id), null);
});

test('the API fields are named exactly as the Jobs card reads them, and null once the process is gone', () => {
  const id = mission();
  emit(id, 'assistant', todoWrite([{ content: 'one', status: 'completed' }, { content: 'two', status: 'in_progress' }]));
  const live = missionProgressFields(id, true);
  assert.deepEqual(Object.keys(live).sort(), ['progress_done', 'progress_step', 'progress_total']);
  assert.deepEqual(live, { progress_done: 1, progress_total: 2, progress_step: 'two' });
  assert.deepEqual(missionProgressFields(id, false), { progress_done: null, progress_total: null, progress_step: null });
});

test('an ACP plan update counts the same way, through the TodoWrite the mapper makes of it', () => {
  const id = mission();
  const mapper = new AcpEventMapper();
  const plan = (statuses: string[]) => ({
    sessionId: 's1',
    update: { sessionUpdate: 'plan', entries: statuses.map((status, i) => ({ content: `step ${i + 1}`, priority: 'low', status })) },
  });
  for (const ev of mapper.update(plan(['in_progress', 'pending', 'pending']))) emit(id, ev.type, ev.payload as Record<string, unknown>);
  assert.deepEqual(missionStepProgress(id), { done: 0, total: 3, step: 'step 1' });
  for (const ev of mapper.update(plan(['completed', 'completed', 'in_progress']))) emit(id, ev.type, ev.payload as Record<string, unknown>);
  assert.deepEqual(missionStepProgress(id), { done: 2, total: 3, step: 'step 3' });
});

test('a codex todo list and update_plan count completed items', () => {
  const codex = mission();
  emit(codex, 'assistant', toolUse('todo_list', {
    id: 'item_1', type: 'todo_list', items: [{ text: 'a', completed: true }, { text: 'b', completed: false }, { text: 'c', completed: false }],
  }));
  assert.deepEqual(missionStepProgress(codex), { done: 1, total: 3, step: null });
  const plan = mission();
  emit(plan, 'assistant', toolUse('update_plan', { plan: [{ step: 'a', status: 'completed' }, { step: 'b', status: 'in_progress' }] }));
  assert.deepEqual(missionStepProgress(plan), { done: 1, total: 2, step: 'b' });
});

test('the Claude task tools build and move the list; a stopped task leaves the count', () => {
  let list = applyStepTool(null, 'TaskCreate', { subject: 'one' }) ?? null;
  list = applyStepTool(list, 'TaskCreate', { subject: 'two' }) ?? null;
  list = applyStepTool(list, 'TaskCreate', { subject: 'three' }) ?? null;
  list = applyStepTool(list, 'TaskUpdate', { taskId: '1', status: 'completed' }) ?? null;
  list = applyStepTool(list, 'TaskUpdate', { taskId: '2', status: 'in_progress' }) ?? null;
  assert.deepEqual(progressOf(list), { done: 1, total: 3, step: 'two' });
  list = applyStepTool(list, 'TaskStop', { taskId: '3' }) ?? null;
  assert.deepEqual(progressOf(list), { done: 1, total: 2, step: 'two' });
  assert.equal(applyStepTool(list, 'Bash', { command: 'ls' }), undefined, 'not a todo tool');
});

test('a sub-agent\'s list is not the worker\'s', () => {
  const id = mission();
  emit(id, 'assistant', todoWrite([{ content: 'mine', status: 'pending' }]));
  emit(id, 'assistant', todoWrite([{ content: 'sub', status: 'completed' }], { parent_tool_use_id: 'toolu_1' }));
  assert.deepEqual(missionStepProgress(id), { done: 0, total: 1, step: null });
});

test('after a restart the list is read back from the journal, latest list first', () => {
  const id = mission();
  emit(id, 'assistant', todoWrite([{ content: 'old', status: 'pending' }]));
  emit(id, 'assistant', todoWrite([{ content: 'a', status: 'completed' }, { content: 'b', status: 'pending' }]));
  emit(id, 'assistant', todoWrite([{ content: 'sub', status: 'pending' }], { parent_tool_use_id: 'toolu_9' }));
  clearStepProgress();
  assert.deepEqual(missionStepProgress(id), { done: 1, total: 2, step: null });
  // Task tools met first after a restart fold the journal, not an empty list.
  const tasks = mission();
  emit(tasks, 'assistant', toolUse('TaskCreate', { subject: 'one' }));
  emit(tasks, 'assistant', toolUse('TaskCreate', { subject: 'two' }));
  clearStepProgress();
  emit(tasks, 'assistant', toolUse('TaskUpdate', { taskId: '1', status: 'completed' }));
  assert.deepEqual(missionStepProgress(tasks), { done: 1, total: 2, step: null });
});

test('a long step is shortened, and the General\'s line names where it stands', () => {
  const id = mission();
  emit(id, 'assistant', todoWrite([{ content: 'x'.repeat(300), status: 'in_progress' }, { content: 'b', status: 'completed' }]));
  const p = missionStepProgress(id);
  assert.equal(p?.step?.length, PROGRESS_STEP_MAX);
  assert.ok(p?.step?.endsWith('…'));
  assert.equal(progressLine({ done: 2, total: 7, step: 'Run the tests' }), 'Its step list: 2/7 done, current step: Run the tests.');
  assert.equal(progressLine({ done: 2, total: 7, step: null }), 'Its step list: 2/7 done.');
});

test('a mission that ends with steps left tells its pilot how far it got (wrong: no line, or a line without a list)', () => {
  const read = (parentMission: string) => {
    const msg = dbApi.listAllInbox({ limit: 10000 }).find((m) => m.from_mission === parentMission);
    assert.ok(msg);
    return msg;
  };
  const withList = randomUUID();
  dbApi.createMission(withList, 'progress-worker', 'work', { channel: 'agent' });
  dbApi.setMissionLineage(withList, { parentAgent: 'progress-pilot' });
  emit(withList, 'assistant', todoWrite([{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }]));
  assert.equal(enqueueMissionReturn(withList, 'failed'), true);
  const msg = read(withList);
  assert.deepEqual(JSON.parse(msg.payload).progress, { done: 1, total: 3, step: 'b' });
  assert.match(formatInboxDigest([msg as unknown as DigestMessage]), /Its step list: 1\/3 done, current step: b\./);

  const without = randomUUID();
  dbApi.createMission(without, 'progress-worker', 'work', { channel: 'agent' });
  dbApi.setMissionLineage(without, { parentAgent: 'progress-pilot' });
  assert.equal(enqueueMissionReturn(without, 'failed'), true);
  const bare = read(without);
  assert.equal(JSON.parse(bare.payload).progress, null);
  assert.doesNotMatch(formatInboxDigest([bare as unknown as DigestMessage]), /Its step list/);
});
