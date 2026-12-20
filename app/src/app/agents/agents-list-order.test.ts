import assert from 'node:assert/strict';
import test from 'node:test';
import { agentIsListLead, groupAgentsForList, type AgentListRow } from './agents-list-order';

function row(partial: Partial<AgentListRow> & Pick<AgentListRow, 'name'>): AgentListRow {
  return {
    role: null,
    project: null,
    model: null,
    reports_to: null,
    isLead: false,
    status: 'idle',
    lastAction: '—',
    lastActivityAt: 0,
    tokens: 0,
    ...partial,
  };
}

test('agents without a project form the General group first', () => {
  const groups = groupAgentsForList([
    row({ name: 'coder', project: 'shop', lastActivityAt: 10 }),
    row({ name: 'Nova', project: null, main: true, isLead: true, lastActivityAt: 1 }),
    row({ name: 'helper', project: 'alpha', lastActivityAt: 5 }),
  ]);
  assert.deepEqual(groups.map((g) => g.project), [null, 'alpha', 'shop']);
  assert.equal(groups[0]?.agents[0]?.name, 'Nova');
});

test('within a group, main and lead agents come before others, then last activity', () => {
  const groups = groupAgentsForList([
    row({ name: 'old-coder', project: 'shop', lastActivityAt: 100 }),
    row({ name: 'lead', project: 'shop', role: 'orchestrator', isLead: true, lastActivityAt: 50 }),
    row({ name: 'fresh-coder', project: 'shop', lastActivityAt: 200 }),
    row({ name: 'main', project: 'shop', main: true, isLead: true, lastActivityAt: 10 }),
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]?.agents.map((a) => a.name), ['main', 'lead', 'fresh-coder', 'old-coder']);
});

test('equal activity falls back to name order', () => {
  const groups = groupAgentsForList([
    row({ name: 'zeta', project: 'p', lastActivityAt: 1 }),
    row({ name: 'alpha', project: 'p', lastActivityAt: 1 }),
  ]);
  assert.deepEqual(groups[0]?.agents.map((a) => a.name), ['alpha', 'zeta']);
});

test('agentIsListLead follows the main flag and the orchestrator role', () => {
  assert.equal(agentIsListLead({ main: true }), true);
  assert.equal(agentIsListLead({ role: 'orchestrator' }), true);
  assert.equal(agentIsListLead({ leadOfProject: true }), true);
  assert.equal(agentIsListLead({ role: 'coder' }), false);
  assert.equal(agentIsListLead({}), false);
});
