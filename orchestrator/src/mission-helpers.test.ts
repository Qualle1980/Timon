/**
 * Helper tracking for the Jobs panel: background_tasks_changed replaces the
 * list; task_started → progress → complete; foreground Agent tool_use ends on
 * tool_result; turn result clears foreground only; mission clear drops all.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  backgroundHelperCount,
  clearAllMissionHelpers,
  clearMissionHelpers,
  GENERAL_HELPER_NOTICE_DEFAULT_MS,
  GENERAL_HELPER_NOTICE_SETTING,
  generalHelperNoticeMs,
  helperOverrunNoticeText,
  helpersDueForNotice,
  markHelperNoticed,
  missionHelperFields,
  missionHelpers,
  noteHelperEvent,
} from './mission-helpers.js';
import { resolve } from './settings.js';

const MID = 'mission-helpers-1';
const T0 = 1_700_000_000_000;

function emit(type: string, payload: Record<string, unknown>, at = T0): void {
  noteHelperEvent(MID, type, { type, ...payload }, at);
}

test.beforeEach(() => {
  clearAllMissionHelpers();
});

test('task_started → progress → complete', () => {
  emit('system', {
    subtype: 'task_started',
    task_id: 't1',
    subagent_type: 'leser',
    description: 'Read the board',
    is_backgrounded: true,
  }, T0);
  assert.deepEqual(missionHelpers(MID), [{
    task_id: 't1',
    subagent_type: 'leser',
    description: 'Read the board',
    started_at: T0,
    step: null,
    tokens: null,
    model: null,
  }]);

  emit('system', {
    subtype: 'task_progress',
    task_id: 't1',
    description: 'Opening the page',
    usage: { total_tokens: 1200 },
    last_tool_name: 'Read',
  }, T0 + 60_000);
  assert.deepEqual(missionHelpers(MID), [{
    task_id: 't1',
    subagent_type: 'leser',
    description: 'Read the board',
    started_at: T0,
    step: 'Opening the page',
    tokens: 1200,
    model: null,
  }]);

  emit('system', {
    subtype: 'task_updated',
    task_id: 't1',
    patch: { status: 'completed', end_time: T0 + 120_000 },
  }, T0 + 120_000);
  assert.deepEqual(missionHelpers(MID), []);
});

test('background_tasks_changed replaces the background list', () => {
  emit('system', {
    subtype: 'task_started',
    task_id: 'old',
    subagent_type: 'helfer',
    description: 'Old helper',
  }, T0);
  emit('system', {
    subtype: 'background_tasks_changed',
    tasks: [
      {
        task_id: 'a',
        run_id: 'r1',
        task_type: 'local_agent',
        subagent_type: 'leser',
        description: 'Scan files',
        start_time: T0 + 10,
        accepts_messages: true,
      },
      {
        task_id: 'b',
        subagent_type: 'frontend-pruefer',
        description: 'Check the UI',
        start_time: T0 + 20,
      },
    ],
  }, T0 + 30);
  assert.deepEqual(
    missionHelpers(MID).map((h) => h.task_id),
    ['a', 'b'],
  );
  assert.equal(missionHelpers(MID)[1]?.subagent_type, 'frontend-pruefer');

  emit('system', { subtype: 'background_tasks_changed', tasks: [] }, T0 + 40);
  assert.deepEqual(missionHelpers(MID), []);
});

test('task_notification clears a helper', () => {
  emit('system', {
    subtype: 'task_started',
    task_id: 'bg1',
    subagent_type: 'helfer',
    description: 'Run tests',
  }, T0);
  emit('system', {
    subtype: 'task_notification',
    task_id: 'bg1',
    tool_use_id: 'toolu_bg',
    status: 'completed',
    summary: 'done',
  }, T0 + 1);
  assert.deepEqual(missionHelpers(MID), []);
});

test('foreground Agent tool_use ends on matching tool_result', () => {
  emit('assistant', {
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: 'toolu_agent',
        name: 'Agent',
        input: { subagent_type: 'leser', description: 'Skim the diff' },
      }],
    },
  }, T0);
  assert.equal(missionHelpers(MID).length, 1);
  assert.equal(missionHelpers(MID)[0]?.task_id, 'toolu_agent');

  emit('tool_progress', {
    tool_use_id: 'toolu_nested',
    parent_tool_use_id: 'toolu_agent',
    tool_name: 'Bash',
    elapsed_time_seconds: 30,
  }, T0 + 30_000);
  assert.equal(missionHelpers(MID)[0]?.step, 'Bash');

  emit('user', {
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: 'ok' }],
    },
  }, T0 + 60_000);
  assert.deepEqual(missionHelpers(MID), []);
});

test('result clears foreground helpers and leaves background ones', () => {
  emit('system', {
    subtype: 'task_started',
    task_id: 'bg',
    subagent_type: 'helfer',
    description: 'Background work',
    is_backgrounded: true,
  }, T0);
  emit('assistant', {
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: 'toolu_fg',
        name: 'Agent',
        input: { subagent_type: 'leser', description: 'Foreground' },
      }],
    },
  }, T0 + 1);
  emit('result', { subtype: 'success', is_error: false }, T0 + 2);
  assert.deepEqual(missionHelpers(MID).map((h) => h.task_id), ['bg']);
});

test('backgroundHelperCount counts only background helpers still running', () => {
  assert.equal(backgroundHelperCount(MID), 0);
  emit('system', { subtype: 'task_started', task_id: 'a', description: 'one', is_backgrounded: true }, T0);
  emit('system', { subtype: 'task_started', task_id: 'b', description: 'two', is_backgrounded: true }, T0);
  emit('system', { subtype: 'task_started', task_id: 'f', description: 'fg', is_backgrounded: false }, T0);
  assert.equal(backgroundHelperCount(MID), 2);
  emit('system', { subtype: 'task_notification', task_id: 'a', status: 'completed' }, T0 + 1);
  assert.equal(backgroundHelperCount(MID), 1);
  emit('system', { subtype: 'task_notification', task_id: 'b', status: 'failed' }, T0 + 2);
  assert.equal(backgroundHelperCount(MID), 0);
});

test('clearMissionHelpers drops everything; API fields are empty when not alive', () => {
  emit('system', {
    subtype: 'task_started',
    task_id: 't1',
    subagent_type: 'leser',
    description: 'Work',
  }, T0);
  assert.equal(missionHelperFields(MID, true).helpers.length, 1);
  assert.deepEqual(missionHelperFields(MID, false), { helpers: [] });
  clearMissionHelpers(MID);
  assert.deepEqual(missionHelpers(MID), []);
  assert.deepEqual(missionHelperFields(MID, true), { helpers: [] });
});

test('background_tasks_changed keeps a foreground Agent helper', () => {
  emit('assistant', {
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: 'toolu_fg',
        name: 'Agent',
        input: { subagent_type: 'leser', description: 'Foreground' },
      }],
    },
  }, T0);
  emit('system', {
    subtype: 'background_tasks_changed',
    tasks: [{
      task_id: 'bg',
      subagent_type: 'helfer',
      description: 'Background',
      start_time: T0 + 5,
    }],
  }, T0 + 10);
  assert.deepEqual(
    missionHelpers(MID).map((h) => h.task_id).sort(),
    ['bg', 'toolu_fg'],
  );
});

test('the helper notice setting defaults to 20 min and allows 0 (off)', () => {
  // Below that nearly every builder (12 min on average) would wake the General.
  assert.equal(GENERAL_HELPER_NOTICE_DEFAULT_MS, 20 * 60_000);
  const def = resolve(GENERAL_HELPER_NOTICE_SETTING)?.def;
  assert.ok(def, 'setting registered');
  assert.equal(def.default, GENERAL_HELPER_NOTICE_DEFAULT_MS);
  assert.equal(def.min, 0);
  assert.equal(generalHelperNoticeMs(), GENERAL_HELPER_NOTICE_DEFAULT_MS);
});

test('helpersDueForNotice: only after the limit, once per helper, off at 0', () => {
  emit('system', {
    subtype: 'task_started',
    task_id: 'slow',
    subagent_type: 'leser',
    description: 'Read the board',
    is_backgrounded: true,
  }, T0);
  const limit = 5 * 60_000;
  assert.deepEqual(helpersDueForNotice(MID, T0 + limit - 1, limit), [], 'not yet');
  const due = helpersDueForNotice(MID, T0 + limit, limit);
  assert.equal(due.length, 1);
  assert.equal(due[0]?.task_id, 'slow');
  assert.match(helperOverrunNoticeText(due[0]!, T0 + limit), /Read the board/);
  assert.match(helperOverrunNoticeText(due[0]!, T0 + limit), /type `leser`/);
  assert.match(helperOverrunNoticeText(due[0]!, T0 + limit), /5 min/);

  markHelperNoticed(MID, 'slow');
  assert.deepEqual(helpersDueForNotice(MID, T0 + limit + 60_000, limit), [], 'once per helper');
  assert.deepEqual(helpersDueForNotice(MID, T0 + limit, 0), [], '0 turns it off');
});

test('helpersDueForNotice: only background helpers, never a foreground one or a background shell', () => {
  const limit = 20 * 60_000;
  // The General waits for a foreground helper in the same turn anyway.
  emit('system', { subtype: 'task_started', task_id: 'front', task_type: 'local_agent', subagent_type: 'leser', description: 'Read', is_backgrounded: false }, T0);
  emit('assistant', { message: { content: [{ type: 'tool_use', name: 'Agent', id: 'toolu_front', input: { description: 'Read' } }] } }, T0);
  // A server a builder left running is a background task too, but no helper.
  emit('system', { subtype: 'task_started', task_id: 'shell', task_type: 'local_bash', description: 'npm start', is_backgrounded: true }, T0);
  emit('system', { subtype: 'task_started', task_id: 'back', task_type: 'local_agent', subagent_type: 'bauer', description: 'Build', is_backgrounded: true }, T0);
  assert.deepEqual(helpersDueForNotice(MID, T0 + limit, limit).map((h) => h.task_id), ['back']);
  // The full list from the CLI replaces the background rows: the shell stays a shell.
  emit('system', { subtype: 'background_tasks_changed', tasks: [
    { task_id: 'shell', task_type: 'local_bash', description: 'npm start', start_time: T0 },
    { task_id: 'back', task_type: 'local_agent', subagent_type: 'bauer', description: 'Build', start_time: T0 },
  ] }, T0 + 1);
  assert.deepEqual(helpersDueForNotice(MID, T0 + limit, limit).map((h) => h.task_id), ['back']);
});

test('a helper carries the model that really answered it: the first answer, kept from then on', () => {
  emit('assistant', { message: { model: 'claude-opus-5-6', content: [{ type: 'tool_use', name: 'Agent', id: 'toolu_b', input: { description: 'Build' } }] } });
  emit('system', { subtype: 'task_started', task_id: 'a1', tool_use_id: 'toolu_b', task_type: 'local_agent', subagent_type: 'bauer', description: 'Build', is_backgrounded: true }, T0 + 1);
  const model = (): string | null | undefined => missionHelpers(MID).find((h) => h.task_id === 'a1')?.model;
  assert.equal(model(), null, 'nothing answered yet: the main turn that started it is no helper answer');
  const answer = (name: string): void => emit('assistant', { parent_tool_use_id: 'toolu_b', message: { model: name, content: [] } }, T0 + 2);
  answer('<synthetic>');
  assert.equal(model(), null, 'a message the CLI made up names no model');
  answer('claude-sonnet-5-6');
  assert.equal(model(), 'claude-sonnet-5-6');
  answer('claude-haiku-5-5');
  assert.equal(model(), 'claude-sonnet-5-6', 'a later model does not overwrite');
  // The CLI's full list replaces the background rows and names no tool_use id: nothing is lost by it.
  emit('system', { subtype: 'background_tasks_changed', tasks: [{ task_id: 'a1', task_type: 'local_agent', subagent_type: 'bauer', description: 'Build', start_time: T0 + 1 }] }, T0 + 3);
  assert.equal(model(), 'claude-sonnet-5-6');
  assert.equal(missionHelperFields(MID, true).helpers.find((h) => h.task_id === 'a1')?.model, 'claude-sonnet-5-6');
});

test('the model also reaches a helper the list announced first', () => {
  emit('system', { subtype: 'background_tasks_changed', tasks: [{ task_id: 'a2', task_type: 'local_agent', subagent_type: 'leser', description: 'Read', start_time: T0 }] });
  emit('system', { subtype: 'task_started', task_id: 'a2', tool_use_id: 'toolu_c', task_type: 'local_agent', subagent_type: 'leser', description: 'Read', is_backgrounded: true }, T0 + 1);
  emit('assistant', { parent_tool_use_id: 'toolu_c', message: { model: 'claude-haiku-5-5', content: [] } }, T0 + 2);
  assert.equal(missionHelpers(MID)[0]?.model, 'claude-haiku-5-5');
});

test('a helper that was killed or stopped is over: no row, no overrun notice', () => {
  clearMissionHelpers(MID);
  for (const id of ['k1', 's1']) {
    emit('system', { subtype: 'task_started', task_id: id, task_type: 'local_agent', subagent_type: 'bauer', description: 'Build', is_backgrounded: true });
  }
  assert.equal(missionHelpers(MID).length, 2);
  emit('system', { subtype: 'task_updated', task_id: 'k1', patch: { status: 'killed' } }, T0 + 1);
  emit('system', { subtype: 'task_notification', task_id: 's1', status: 'stopped' }, T0 + 2);
  assert.deepEqual(missionHelpers(MID), []);
  assert.deepEqual(helpersDueForNotice(MID, 1, T0 + 3_600_000), []);
});
