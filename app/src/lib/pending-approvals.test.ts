import assert from 'node:assert/strict';
import test from 'node:test';
import { ALL_FILTER } from './kanban-filters';
import { pendingApprovalRows, type ApprovalCard, type ApprovalMission } from './pending-approvals';

const projects = new Map<string, string | null>([['dev', 'alpha'], ['ops', 'beta'], ['loose', null]]);

const mission = (id: string, agent: string, at: number | null, title?: string): ApprovalMission => ({
  id, agent_name: agent, pending_action_id: at === null ? null : `card-${id}`, pending_action_at: at, title: title ?? null,
});
const card = (missionId: string, agent: string, tool: string, at: number, id = `card-${missionId}`): ApprovalCard => ({
  id, mission_id: missionId, agent, tool_name: tool, created_at: at,
});

test('one row per mission waiting on a card, the oldest first', () => {
  const rows = pendingApprovalRows(
    [mission('m1', 'dev', 300), mission('m2', 'ops', 100), mission('m3', 'dev', 200)],
    [card('m1', 'dev', 'Bash', 300), card('m2', 'ops', 'Write', 100), card('m3', 'dev', 'Edit', 200)],
    projects,
    null,
  );
  assert.deepEqual(rows.map((r) => r.missionId), ['m2', 'm3', 'm1']);
  assert.deepEqual(rows[0], { missionId: 'm2', agent: 'ops', tool: 'Write', since: 100, count: 1, title: null });
});

test('a mission without an open card has no row', () => {
  const rows = pendingApprovalRows(
    [mission('idle', 'dev', null), mission('m1', 'dev', 100)],
    [card('m1', 'dev', 'Bash', 100)],
    projects,
    null,
  );
  assert.deepEqual(rows.map((r) => r.missionId), ['m1']);
});

test('the board project keeps the missions of its agents only; "all" keeps everything', () => {
  const missions = [mission('m1', 'dev', 100), mission('m2', 'ops', 200), mission('m3', 'loose', 300), mission('m4', 'stranger', 400)];
  const cards = missions.map((m) => card(m.id, m.agent_name, 'Bash', m.pending_action_at ?? 0));
  assert.deepEqual(pendingApprovalRows(missions, cards, projects, 'alpha').map((r) => r.missionId), ['m1']);
  assert.deepEqual(pendingApprovalRows(missions, cards, projects, 'beta').map((r) => r.missionId), ['m2']);
  // An agent absent from the map belongs to no project: hidden while one is chosen.
  assert.deepEqual(pendingApprovalRows(missions, cards, projects, 'gamma'), []);
  assert.equal(pendingApprovalRows(missions, cards, projects, ALL_FILTER).length, 4);
  assert.equal(pendingApprovalRows(missions, cards, projects, null).length, 4);
});

test('the row names the tool of the card the mission list points at, and counts the cards', () => {
  const rows = pendingApprovalRows(
    [mission('m1', 'dev', 100, 'Fix the build')],
    [card('m1', 'dev', 'Write', 150, 'later'), card('m1', 'dev', 'Bash', 100)],
    projects,
    null,
  );
  assert.deepEqual(rows, [{ missionId: 'm1', agent: 'dev', tool: 'Bash', since: 100, count: 2, title: 'Fix the build' }]);
});

test('a card whose mission is past the listed page still gets a row, under the card\'s agent', () => {
  const rows = pendingApprovalRows([mission('m1', 'dev', 200)], [card('m1', 'dev', 'Bash', 200), card('old', 'ops', 'Edit', 50)], projects, null);
  assert.deepEqual(rows.map((r) => [r.missionId, r.agent, r.tool, r.since]), [['old', 'ops', 'Edit', 50], ['m1', 'dev', 'Bash', 200]]);
});

test('a mission the list flags before its card is listed still waits, without a tool yet', () => {
  const rows = pendingApprovalRows([mission('m1', 'dev', 100)], [], projects, null);
  assert.deepEqual(rows, [{ missionId: 'm1', agent: 'dev', tool: null, since: 100, count: 1, title: null }]);
});

test('Waiting on you counts only open permission cards, never worker blockers', () => {
  // Blocked Kanban tasks live under "Blocked". They must not make "Waiting on
  // you" claim a count while no permission card is open for the person.
  assert.equal(pendingApprovalRows([mission('idle', 'dev', null)], [], projects, null).length, 0);
  const waiting = pendingApprovalRows(
    [mission('m1', 'dev', 100, 'Needs a click')],
    [card('m1', 'dev', 'Bash', 100)],
    projects,
    null,
  );
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]?.missionId, 'm1');
  assert.equal(waiting[0]?.tool, 'Bash');
});

test('a General conversation linked to a project stays when that project is chosen', () => {
  // The General belongs to no agent project; its open question still lists
  // when project_conversations links the mission to the chosen slug.
  const general: ApprovalMission = {
    ...mission('g1', 'General', 50, 'Receipt?'),
    conversation_projects: ['alpha'],
  };
  const other: ApprovalMission = {
    ...mission('g2', 'General', 60, 'Other'),
    conversation_projects: ['beta'],
  };
  const cards = [card('g1', 'General', 'ask_user', 50), card('g2', 'General', 'ask_user', 60)];
  assert.deepEqual(
    pendingApprovalRows([general, other], cards, projects, 'alpha').map((r) => r.missionId),
    ['g1'],
  );
  assert.deepEqual(
    pendingApprovalRows([general, other], cards, projects, 'beta').map((r) => r.missionId),
    ['g2'],
  );
  assert.equal(pendingApprovalRows([general], cards, projects, 'gamma').length, 0);
  assert.equal(pendingApprovalRows([general, other], cards, projects, ALL_FILTER).length, 2);
});
