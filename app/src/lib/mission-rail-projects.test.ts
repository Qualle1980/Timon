import test from 'node:test';
import assert from 'node:assert/strict';

import { buildMissionRail } from './mission-rail-groups';
import { mergeMissions, missionsOfProject, railSections, type ProjectRow } from './mission-rail-projects';

type Row = ProjectRow & { started_at: number };
const row = (id: string, projects: string[], extra: Partial<Row> = {}): Row => ({ id, conversation_projects: projects, started_at: 1, ...extra });

// Most recent first, as the list is sorted.
const rows: Row[] = [
  row('both', ['studio', 'salon']),
  row('free', []),
  row('woken', [], { source_channel: 'wake' }),
  row('child', [], { parent_mission_id: 'shop' }),
  row('shop', ['salon']),
  row('filed-wake', ['studio'], { source_channel: 'wake' }),
];
const ids = (list: readonly { id: string }[]) => list.map((m) => m.id);
const sections = (open: string | null = null, list = rows) => railSections(
  buildMissionRail(list, { group: true, hideAutomated: false, openMissionId: open, roleOf: () => 'x', role: 'all' }).entries, open,
);

test('a project shows its chats and what they started, a chat of two projects in both', () => {
  assert.deepEqual(ids(missionsOfProject(rows, 'salon')), ['both', 'child', 'shop']);
  assert.deepEqual(ids(missionsOfProject(rows, 'studio')), ['both', 'filed-wake']);
  assert.deepEqual(missionsOfProject(rows, 'empty'), []);
});

test('the whole list is cut into projects, no project, and chats opened by themselves; no chat twice', () => {
  const s = sections()!;
  assert.deepEqual(s.map((x) => [x.key, x.entries.map((e) => e.mission.id), x.startsFolded]), [
    ['project:studio', ['both', 'filed-wake'], false],
    ['project:salon', ['shop'], false],
    ['none', ['free'], false],
    ['automatic', ['woken'], true],
  ]);
  const all = s.flatMap((x) => x.entries.flatMap((e) => [e.mission.id, ...ids(e.children)]));
  assert.deepEqual([...all].sort(), ids(rows).sort());
});

test('the open chat and one waiting for the person are never folded away; a working one is told', () => {
  assert.equal(sections('woken')!.at(-1)!.forced, true);
  assert.equal(sections()!.at(-1)!.forced, false);
  const waiting = [row('w', [], { source_channel: 'wake', pending_action_at: 5, turn_active: true })];
  assert.deepEqual(sections(null, waiting)!.map((x) => [x.forced, x.working]), [[true, true]]);
});

test('nothing to tell apart: no sections', () => {
  assert.equal(sections(null, [row('a', []), row('b', [])]), null);
});

test('older chats of the project join the list once, in the order of activity', () => {
  const list = [row('new', ['studio'], { started_at: 9 }), row('mid', [], { started_at: 5 })];
  const merged = mergeMissions(list, [row('new', ['studio'], { started_at: 9 }), row('old', ['studio'], { started_at: 1, last_event_at: 7 } as Partial<Row>)]);
  assert.deepEqual(ids(merged), ['new', 'old', 'mid']);
});
