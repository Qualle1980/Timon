import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareProjectOrder, projectRank, STATE_RANK, type ProjectOrderKey } from './project-order';

test('a project rank is its most urgent agent state', () => {
  assert.equal(projectRank([], 0), 0);
  assert.equal(projectRank([undefined, 'done', 'thinking'], 0), STATE_RANK.thinking);
  assert.equal(projectRank(['thinking', 'needs_action'], 0), STATE_RANK.needs_action);
});

test('a command waiting for the user puts the project with those needing action', () => {
  assert.equal(projectRank([], 1), STATE_RANK.needs_action);
  assert.equal(projectRank(['idle'], 2), STATE_RANK.needs_action);
});

test('needing action first, then working, then by last activity, then by name', () => {
  const key = (label: string, rank: number, at: number): ProjectOrderKey => ({ label, rank, at });
  const sorted = [
    key('quiet-old', 0, 100),
    key('beta', 0, 500),
    key('alpha', 0, 500),
    key('working', STATE_RANK.thinking, 50),
    key('waiting', projectRank([], 1), 10),
  ].sort(compareProjectOrder).map((k) => k.label);
  assert.deepEqual(sorted, ['waiting', 'working', 'alpha', 'beta', 'quiet-old']);
});
