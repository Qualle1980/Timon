import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  diffRows, pendingCount, proposalIdFromSearch, proposalOperation, proposerLabel, vaultDecisionUrl,
  type VaultProposal,
} from './vault-proposal-view';

const base: VaultProposal = {
  id: '0b0e3c56-6f2a-4f43-9d0e-2a0b8e3a3c11', path: 'Fehler/build-red.md', baseSha: null,
  content: '# Build red\n', diff: '--- (new note)\n+++ new\n+# Build red', rationale: 'keep the lesson',
  proposer: 'timon.coder', status: 'pending', createdAt: 1,
};

test('a decision goes through the app proxy, by id', () => {
  assert.equal(vaultDecisionUrl(base.id, 'approve'), `/api/ui/vault/proposals/${base.id}/approve`);
  assert.equal(vaultDecisionUrl('a/b', 'reject'), '/api/ui/vault/proposals/a%2Fb/reject');
});

test('a proposal without a base creates the note, one with a base updates it', () => {
  assert.equal(proposalOperation(base), 'create');
  assert.equal(proposalOperation({ baseSha: 'abc' }), 'update');
});

test('the badge counts the pending proposals only', () => {
  assert.equal(pendingCount([]), 0);
  assert.equal(pendingCount([base, { ...base, status: 'approved' }, { ...base, status: 'rejected' }, base]), 2);
});

test('the proposer reads as the agent or the account, else unknown', () => {
  assert.equal(proposerLabel(base), 'timon.coder');
  assert.equal(proposerLabel({ proposer: null }), 'unknown');
});

test('the diff reads as added, removed and kept lines; its two headers are dropped', () => {
  const rows = diffRows('--- old\n+++ new\n # Title\n-old line\n+new line');
  assert.deepEqual(rows, [
    { kind: 'same', text: '# Title' },
    { kind: 'removed', text: 'old line' },
    { kind: 'added', text: 'new line' },
  ]);
  // A note too large for a line diff says so in plain text.
  assert.deepEqual(diffRows('--- old (9 lines)\n+++ new (9 lines)\n(note too large)'), [{ kind: 'same', text: '(note too large)' }]);
});

test('the notification link names the proposal to open', () => {
  assert.equal(proposalIdFromSearch(`?vault-proposal=${base.id}`), base.id);
  assert.equal(proposalIdFromSearch('?other=1'), null);
  assert.equal(proposalIdFromSearch(''), null);
});
