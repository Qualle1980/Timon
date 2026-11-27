/**
 * TIM-0092: a task mission that ends its turn without closing its task is
 * ASKED whether it is finished, instead of being reaped and requeued.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-closure-question-test-'));
delete process.env.TIMON_BACKGROUND_MODEL_CALLS;

const { dbApi } = await import('./db.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'closure_question');
invalidateSettingsCache();
const { backgroundCallDay, listBackgroundModelCallCounts } = await import('./background-model-calls.js');
const { askUnclosedTaskMission, CLOSURE_QUESTION } = await import('./wake.js');

function taskMission(): { missionId: string; taskId: string } {
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, 'a task', 'p.coder', { type: 'code' });
  dbApi.createMission(missionId, 'p.coder', 'work', { channel: 'dispatcher' });
  dbApi.setMissionLineage(missionId, { taskId });
  dbApi.assignTaskMission(taskId, missionId);
  return { missionId, taskId };
}

test('an open task is asked, at most twice', async () => {
  const { missionId } = taskMission();
  const sent: string[] = [];
  const send = async (_id: string, text: string) => { sent.push(text); return 'delivered'; };
  assert.equal(await askUnclosedTaskMission(missionId, send), true);
  assert.equal(await askUnclosedTaskMission(missionId, send), true);
  assert.equal(await askUnclosedTaskMission(missionId, send), false);
  assert.deepEqual(sent, [CLOSURE_QUESTION, CLOSURE_QUESTION]);
});

test('a closed task is not asked', async () => {
  const { missionId, taskId } = taskMission();
  dbApi.updateTaskStatus(taskId, 'DONE', 'finished');
  let called = false;
  const send = async () => { called = true; return 'delivered'; };
  assert.equal(await askUnclosedTaskMission(missionId, send), false);
  assert.equal(called, false);
});

test('an allowance withdrawn after the last delivered question: the questions were asked, not refused', async () => {
  const mark = async (delivered: boolean): Promise<number> => {
    const { missionId } = taskMission();
    dbApi.insertEvent(missionId, 'result', { type: 'result', subtype: 'success', is_error: false, result: 'done' });
    for (let i = 0; i < 2; i += 1) await askUnclosedTaskMission(missionId, async () => (delivered ? 'delivered' : 'queued'));
    setSetting('TIMON_BACKGROUND_MODEL_CALLS', '');
    invalidateSettingsCache();
    try {
      assert.equal(await askUnclosedTaskMission(missionId, async () => 'delivered'), false);
    } finally {
      setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'closure_question');
      invalidateSettingsCache();
    }
    return dbApi.getMission(missionId)!.closure_ignored;
  };
  assert.equal(await mark(true), 1);
  assert.equal(await mark(false), 3);
});

test('once no question can be sent any more, no decision is counted', async () => {
  const { missionId } = taskMission();
  for (let i = 0; i < 2; i += 1) await askUnclosedTaskMission(missionId, async () => 'queued');
  const count = (): unknown => listBackgroundModelCallCounts().find((r) => r.reason === 'closure_question');
  const before = count();
  assert.ok(before);
  const later = async (): Promise<void> => {
    assert.equal(await askUnclosedTaskMission(missionId, async () => 'delivered'), false);
    assert.deepEqual(count(), before);
  };
  await later();
  setSetting('TIMON_BACKGROUND_MODEL_CALLS', '');
  invalidateSettingsCache();
  try {
    await later();
  } finally {
    setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'closure_question');
    invalidateSettingsCache();
  }
});

test('a question a queued message kept from being sent is neither spent nor counted', async () => {
  setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'closure_question');
  invalidateSettingsCache();
  const calls = (): number => {
    const row = listBackgroundModelCallCounts(backgroundCallDay()).find((r) => r.reason === 'closure_question');
    return (row?.made ?? 0) + (row?.unknown ?? 0);
  };
  const { missionId } = taskMission();
  const before = calls();
  for (let i = 0; i < 3; i += 1) assert.equal(await askUnclosedTaskMission(missionId, async () => 'turn_in_flight'), false);
  assert.equal(calls(), before);
  assert.equal(await askUnclosedTaskMission(missionId, async () => 'delivered'), true);
});

for (const [name, unsent] of [
  ['the live process disappeared', async () => 'no_live_process'],
  ['the send failed before launch', async () => { throw new Error('preflight failed'); }],
] as const) {
  test(`a closure question stays available when ${name}`, async () => {
    const { missionId } = taskMission();
    const calls = () => {
      const row = listBackgroundModelCallCounts(backgroundCallDay()).find((r) => r.reason === 'closure_question');
      return { made: row?.made ?? 0, unknown: row?.unknown ?? 0 };
    };
    const before = calls();
    for (let i = 0; i < 3; i += 1) assert.equal(await askUnclosedTaskMission(missionId, unsent), false);
    assert.deepEqual(calls(), before);
    assert.equal(await askUnclosedTaskMission(missionId, async (_id, text, beforeLaunch) => {
      assert.equal(text, CLOSURE_QUESTION);
      beforeLaunch();
      return 'delivered';
    }), true);
    assert.deepEqual(calls(), { ...before, made: before.made + 1 });
  });
}

test('a mission without task is not asked', async () => {
  const id = randomUUID();
  dbApi.createMission(id, 'p.coder', 'chat');
  assert.equal(await askUnclosedTaskMission(id, async () => 'delivered'), false);
});
