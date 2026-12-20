/**
 * The one-time naming of chats that were left without a title: the first words of the first message the human typed,
 * no model call, never over a title a person or a launcher set, and a second run changes nothing.
 *
 * `npm test -- src/mission-title-backfill.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { BusEvent } from './bus.js';

const { dbApi, db } = await import('./db.js');
const { bus } = await import('./bus.js');
const { backfillMissionTitles, firstWordsTitle, MISSION_TITLE_BACKFILL_KEY } = await import('./mission-title-backfill.js');

function chat(text: string): string {
  const id = randomUUID();
  dbApi.createMission(id, 'timon.main', text, { channel: 'web' });
  dbApi.insertEvent(id, 'user', { type: 'user', message: { role: 'user', content: text } });
  return id;
}
const user = (id: string, content: unknown) => dbApi.insertEvent(id, 'user', { type: 'user', message: { role: 'user', content } });
const rerun = () => { db.prepare('DELETE FROM settings WHERE key = ?').run(MISSION_TITLE_BACKFILL_KEY); };

test('first words: eight at most, one line, no model', () => {
  assert.equal(firstWordsTitle('  one two three four five six seven eight nine ten '), 'one two three four five six seven eight…');
  assert.equal(firstWordsTitle('short ask'), 'short ask');
  assert.equal(firstWordsTitle('   '), '');
});

test('an untitled chat that a person opened is named after the first message, tool results or not; the rest is left alone', async () => {
  const opened = chat('Please look into the failing checkout test today');
  for (let i = 0; i < 9; i += 1) user(opened, [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'ok' }]);
  user(opened, 'and then the second thing');
  user(opened, 'and a third');
  user(opened, 'and a fourth');

  const manual = chat('named by a person');
  dbApi.setMissionTitle(manual, 'My own title');
  const preset = chat('named by a launcher');
  dbApi.setMissionPresetTitle(preset, 'review: feat X');
  const task = randomUUID();
  dbApi.createMission(task, 'timon.main', 'a kanban task brief', { channel: 'web' });
  dbApi.setMissionLineage(task, { taskId: randomUUID() });
  const child = randomUUID();
  dbApi.createMission(child, 'timon.main', 'delegated brief', { channel: 'web' }, null);
  dbApi.setMissionLineage(child, { parentMissionId: opened });

  const events: BusEvent[] = [];
  const on = (ev: BusEvent) => { if (ev.kind === 'mission_title_changed') events.push(ev); };
  bus.on('event', on);
  try {
    const first = await backfillMissionTitles({ pauseMs: 0 });
    assert.equal(first.complete, true);
    assert.equal(dbApi.getMission(opened)?.title, 'Please look into the failing checkout test today');
    assert.equal(dbApi.getMission(opened)?.title_source, 'generated');
    assert.equal(dbApi.getMission(manual)?.title, 'My own title');
    assert.equal(dbApi.getMission(preset)?.title, 'review: feat X');
    assert.equal(dbApi.getMission(task)?.title, null, 'a machine-started mission is not named');
    assert.equal(dbApi.getMission(child)?.title, null);
    const written = events.length;
    assert.ok(written >= 1);

    // Again, with the marker removed: nothing is selected that has a title, nothing changes.
    rerun();
    const second = await backfillMissionTitles({ pauseMs: 0 });
    assert.equal(second.titled, 0);
    assert.equal(events.length, written, 'no second title event');
    // With the marker present the run returns at once.
    assert.deepEqual(await backfillMissionTitles({ pauseMs: 0 }), { titled: 0, complete: true });
  } finally {
    bus.off('event', on);
  }
});
