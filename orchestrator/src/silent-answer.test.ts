/**
 * When the General may end a turn quietly (`silent-answer.ts`): only a turn Timon or the CLI opened
 * by itself, and only once whoever wrote before has had a shown answer.
 *
 * `npm test -- src/silent-answer.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { dbApi } = await import('./db.js');

type Row = [type: 'user' | 'assistant' | 'result', payload: Record<string, unknown>];

const input = (kind?: string, extra: Record<string, unknown> = {}): Row =>
  ['user', { message: { role: 'user', content: 'text' }, ...(kind ? { origin: { kind, from: 'x' } } : {}), ...extra }];
const says = (text: string, extra: Record<string, unknown> = {}): Row =>
  ['assistant', { message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra }];
const ended: Row = ['result', { subtype: 'success' }];

/** Whether the person still waits, after the rows of a conversation up to the answer about to be stored. */
function waits(...rows: Row[]): boolean {
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'silent.agent', 'the General', undefined, null);
  for (const [type, payload] of rows) dbApi.insertEvent(missionId, type, payload);
  return dbApi.personAwaitsAnswer(missionId);
}

const answered: Row[] = [input(), says('Here it is.'), ended];

test('what the person typed keeps the turn loud, with or without a presentation', () => {
  assert.equal(waits(input()), true);
  assert.equal(waits(input(undefined, { origin: { presentation: { kind: 'command' } } })), true);
  assert.equal(waits(...answered, input()), true, 'a new question after an answered one');
});

test('a wake-up after an answered question may end quietly', () => {
  assert.equal(waits(...answered, input('wake')), false);
  assert.equal(waits(...answered, input('mission_return')), false);
  assert.equal(waits(...answered, input('task_return')), false);
});

test('a message that arrived during a wake-up turn keeps it loud', () => {
  assert.equal(waits(...answered, input('wake'), input()), true);
});

test('a question that ended without a shown answer is still waiting', () => {
  assert.equal(waits(input(), ended, input('wake')), true);
  assert.equal(waits(input(), says('NO_UPDATE', { timon_silent: true }), ended, input('wake')), true);
});

test('tool results and a helper\'s rows are neither an input nor an answer', () => {
  assert.equal(waits(
    ...answered,
    input('wake'),
    ['user', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } }],
    says('helper words', { parent_tool_use_id: 't' }),
    ['user', { parent_tool_use_id: 't', message: { role: 'user', content: 'brief' } }],
  ), false);
});

test('a system notice and another agent are waited on like the person', () => {
  assert.equal(waits(...answered, input('system')), true);
  assert.equal(waits(...answered, input('agent')), true);
});

test('Timon\'s own quiet note is not waited on, a question before it still is', () => {
  const note = input('system', { origin: { kind: 'system', from: 'orchestrator', quiet: true } });
  assert.equal(waits(...answered, note), false);
  assert.equal(waits(...answered, input(), note), true);
  assert.equal(waits(input(), ended, note), true, 'the question before it had no shown answer');
});

test('the CLI\'s own row after an answered question may end quietly', () => {
  assert.equal(waits(...answered, input(undefined, { isSynthetic: true, uuid: 'u1' })), false);
});

test('unknown reads as waiting', () => {
  assert.equal(waits(), true);
  assert.equal(waits(input('wake')), true);
});
