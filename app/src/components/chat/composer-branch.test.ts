import assert from 'node:assert/strict';
import test from 'node:test';
import { composerShowsBranch } from './composer-branch';

test('the branch line stays for an agent of a project', () => {
  assert.equal(composerShowsBranch('timon-test'), true);
  assert.equal(composerShowsBranch('timon'), true);
});

test('the branch line is hidden when the agent has no project repository', () => {
  assert.equal(composerShowsBranch(null), false);
  assert.equal(composerShowsBranch(undefined), false);
  assert.equal(composerShowsBranch(''), false);
});
