import assert from 'node:assert/strict';
import test from 'node:test';
import { ALL_FILTER } from './kanban-filters';
import { pendingRuleProposalRows, type PendingRuleProposal } from './pending-rule-proposals';

const projects = new Map<string, string | null>([['dev', 'alpha'], ['ops', 'beta']]);

const proposal = (id: number, scope: string, ts: string, extra: Partial<PendingRuleProposal> = {}): PendingRuleProposal => ({
  id, scope, ts, text: `rule ${id}`, kind: 'pitfall', slug: null, agent: null, role: null, stale: false, ...extra,
});

test('every waiting rule proposal is a row, the longest wait first (C17)', () => {
  const rows = pendingRuleProposalRows([
    proposal(1, 'agent', '2026-12-06T21:35:00.000Z', { agent: 'dev' }),
    proposal(2, 'global', '2026-12-06T20:00:00.000Z'),
  ], projects, null);
  assert.deepEqual(rows.map((r) => r.id), [2, 1]);
  assert.equal(rows[0]!.since, Date.parse('2026-12-06T20:00:00.000Z'));
  assert.equal(rows[1]!.text, 'rule 1');
});

test('a chosen project keeps its own rules, its agents\' rules and the rules that reach everyone', () => {
  const list = [
    proposal(1, 'project', '2026-12-06T10:00:00.000Z', { slug: 'alpha' }),
    proposal(2, 'project', '2026-12-06T11:00:00.000Z', { slug: 'beta' }),
    proposal(3, 'agent', '2026-12-06T12:00:00.000Z', { agent: 'dev' }),
    proposal(4, 'agent', '2026-12-06T13:00:00.000Z', { agent: 'ops' }),
    proposal(5, 'global', '2026-12-06T14:00:00.000Z'),
    proposal(6, 'role', '2026-12-06T15:00:00.000Z', { role: 'coder' }),
  ];
  assert.deepEqual(pendingRuleProposalRows(list, projects, 'alpha').map((r) => r.id), [1, 3, 5, 6]);
  assert.equal(pendingRuleProposalRows(list, projects, ALL_FILTER).length, 6);
});

test('a stale proposal can only be refused', () => {
  const [row] = pendingRuleProposalRows([proposal(1, 'global', '2026-12-06T10:00:00.000Z', { stale: true })], projects, null);
  assert.equal(row!.stale, true);
});
