import assert from 'node:assert/strict';
import test from 'node:test';
import { pickWorkProject, workProjectsOf, WORK_PROJECTS_CAP } from './work-projects';

const agents = new Map<string, string | null>([
  ['Jarvis', null],
  ['timon-test.coder', 'timon-test'],
  ['timon.coder', 'timon'],
  ['shop.coder', 'shop'],
]);

test('child missions and delegations of the open conversation yield their projects', () => {
  const hits = workProjectsOf({
    agentName: 'Jarvis',
    missionId: 'g1',
    delegations: [{ agent_name: 'timon-test.coder', started_at: 200 }],
    missions: [
      { id: 'g1', agent_name: 'Jarvis', parent_mission_id: null, started_at: 100 },
      { id: 'c1', agent_name: 'timon-test.coder', parent_mission_id: 'g1', last_event_at: 300 },
      { id: 'c2', agent_name: 'timon.coder', parent_mission_id: 'g1', last_event_at: 150 },
      { id: 'other', agent_name: 'shop.coder', parent_mission_id: 'someone-else', last_event_at: 999 },
    ],
    active: [],
    projectByAgent: agents,
  });
  assert.deepEqual(hits.map((h) => h.slug), ['timon-test', 'timon']);
  assert.equal(hits[0]!.at, 300);
});

test('an unrelated active agent is ignored; a child on the active feed refreshes the stamp', () => {
  const hits = workProjectsOf({
    agentName: 'Jarvis',
    missionId: 'g1',
    delegations: [],
    missions: [
      { id: 'g1', agent_name: 'Jarvis', parent_mission_id: null },
      { id: 'c1', agent_name: 'timon-test.coder', parent_mission_id: 'g1', last_event_at: 10 },
    ],
    active: [
      { name: 'shop.coder', project: 'shop', at: 500, mission_id: 'x' },
      { name: 'timon-test.coder', project: 'timon-test', at: 400, mission_id: 'c1' },
    ],
    projectByAgent: agents,
  });
  assert.deepEqual(hits.map((h) => h.slug), ['timon-test']);
  assert.equal(hits[0]!.at, 400);
});

test('pending tasks of child agents keep a project after the mission ends', () => {
  const hits = workProjectsOf({
    agentName: 'Jarvis',
    missionId: null,
    delegations: [],
    missions: [
      { id: 'g-old', agent_name: 'Jarvis', parent_mission_id: null, started_at: 1 },
      { id: 'c-old', agent_name: 'timon-test.coder', parent_mission_id: 'g-old', last_event_at: 2 },
    ],
    active: [],
    tasks: [
      { agent_name: 'timon-test.coder', project: 'timon-test' },
      { agent_name: 'shop.coder', project: 'shop' },
    ],
    projectByAgent: agents,
  });
  assert.deepEqual(hits.map((h) => h.slug), ['timon-test']);
});

test('the list is capped and the pick falls back to the newest', () => {
  const many = Array.from({ length: WORK_PROJECTS_CAP + 3 }, (_, i) => ({
    id: `c${i}`,
    agent_name: `p${i}.coder`,
    parent_mission_id: 'g1',
    last_event_at: i,
  }));
  const map = new Map<string, string | null>(many.map((m, i) => [m.agent_name, `p${i}`]));
  map.set('Jarvis', null);
  const hits = workProjectsOf({
    agentName: 'Jarvis',
    missionId: 'g1',
    delegations: [],
    missions: [{ id: 'g1', agent_name: 'Jarvis' }, ...many],
    active: [],
    projectByAgent: map,
  });
  assert.equal(hits.length, WORK_PROJECTS_CAP);
  assert.equal(hits[0]!.slug, `p${WORK_PROJECTS_CAP + 2}`);
  // A pick still in the capped list is kept; one that fell off the cap is not.
  assert.equal(pickWorkProject(hits, hits[3]!.slug), hits[3]!.slug);
  assert.equal(pickWorkProject(hits, 'p0'), hits[0]!.slug);
  assert.equal(pickWorkProject(hits, 'gone'), hits[0]!.slug);
  assert.equal(pickWorkProject([], null), null);
});

test('with no child work the list stays empty', () => {
  assert.deepEqual(workProjectsOf({
    agentName: 'Jarvis',
    missionId: 'g1',
    delegations: [],
    missions: [{ id: 'g1', agent_name: 'Jarvis' }],
    active: [{ name: 'shop.coder', project: 'shop', at: 1 }],
    tasks: [{ agent_name: 'shop.coder', project: 'shop' }],
    projectByAgent: agents,
  }), []);
});

test('a new conversation does not show the projects of an older one', () => {
  const hits = workProjectsOf({
    agentName: 'Jarvis',
    missionId: 'g-new',
    delegations: [],
    missions: [
      { id: 'g-old', agent_name: 'Jarvis', parent_mission_id: null, started_at: 1 },
      { id: 'c-old', agent_name: 'shop.coder', parent_mission_id: 'g-old', last_event_at: 2 },
      { id: 'g-new', agent_name: 'Jarvis', parent_mission_id: null, started_at: 3 },
    ],
    active: [],
    tasks: [],
    projectByAgent: agents,
  });
  assert.deepEqual(hits, []);
});

test('linked conversation projects show without workers; newest link first', () => {
  const hits = workProjectsOf({
    agentName: 'Jarvis',
    missionId: 'g1',
    conversationProjects: ['meine-apps', 'older'],
    delegations: [],
    missions: [{ id: 'g1', agent_name: 'Jarvis' }],
    active: [],
    projectByAgent: agents,
  });
  assert.deepEqual(hits.map((h) => h.slug), ['meine-apps', 'older']);
});

test('a blank open chat with no mission does not show another chat\'s projects', () => {
  const hits = workProjectsOf({
    agentName: 'Jarvis',
    missionId: null,
    openConversation: true,
    delegations: [],
    missions: [
      { id: 'g-old', agent_name: 'Jarvis', parent_mission_id: null, started_at: 1 },
      { id: 'c-old', agent_name: 'shop.coder', parent_mission_id: 'g-old', last_event_at: 2 },
    ],
    active: [],
    tasks: [{ agent_name: 'shop.coder', project: 'tres' }],
    projectByAgent: agents,
  });
  assert.deepEqual(hits, []);
});

test('worker activity on a linked project outranks a quieter second link', () => {
  const map = new Map(agents);
  map.set('shop.coder', 'busy');
  const hits = workProjectsOf({
    agentName: 'Jarvis',
    missionId: 'g1',
    conversationProjects: ['quiet', 'busy'],
    delegations: [],
    missions: [
      { id: 'g1', agent_name: 'Jarvis' },
      { id: 'c1', agent_name: 'shop.coder', parent_mission_id: 'g1', last_event_at: 500 },
    ],
    active: [],
    projectByAgent: map,
  });
  assert.equal(hits[0]!.slug, 'busy');
  assert.ok(hits.some((h) => h.slug === 'quiet'));
});
