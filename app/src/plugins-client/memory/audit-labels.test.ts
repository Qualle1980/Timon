import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { t } from '@/lib/i18n';
import { ACTION_CLASS, actionLabel, missingTextKey, runLabels } from './audit-labels';

test('every curation action, deletion included, has a label', () => {
  for (const action of Object.keys(ACTION_CLASS)) {
    assert.notEqual(actionLabel(action), action, action);
  }
  assert.equal(actionLabel('manual_delete'), '− deleted');
  assert.equal(actionLabel('a_newer_action'), 'a_newer_action');
});

test('a row whose proposal waits says so', () => {
  assert.equal(actionLabel('new', { proposal_status: 'pending' }), 'Proposed: + added');
  assert.equal(actionLabel('archive', { proposal_status: 'rejected' }), 'Proposal rejected: ⌁ archived');
  assert.equal(actionLabel('new', { proposal_status: 'accepted' }), '+ added');
  assert.equal(actionLabel('new', {}), '+ added');
});

test('a run counts what waits and what was rejected apart from what is applied', () => {
  const rows = [
    { action: 'new', proposal_status: 'pending' }, { action: 'new', proposal_status: 'pending' },
    { action: 'new', proposal_status: 'rejected' }, { action: 'new', proposal_status: 'accepted' }, { action: 'new' },
    { action: 'reject' }, { action: 'archive', proposal_status: 'pending' }, { action: 'rescope' }, { action: 'retier' },
  ];
  assert.deepEqual(runLabels(rows).map((l) => l.text), ['2 Proposed: added', '1 Proposal rejected: added', '2 added', '1 rejected',
    '1 Proposed: archived', '1 rescoped', '1 retiered']);
});

test('a text deleted with its rule says so, instead of pointing at a rule that is gone', () => {
  assert.equal(t(missingTextKey({ rule_deleted: 1 })), 'Text deleted with the rule');
  assert.equal(missingTextKey({ rule_deleted: 0 }), 'memoryPage.noCandidateText');
  assert.equal(missingTextKey({}), 'memoryPage.noCandidateText');
});
