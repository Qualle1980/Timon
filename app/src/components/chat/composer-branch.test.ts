import assert from 'node:assert/strict';
import test from 'node:test';
import { composerHeaderBare, composerShowsBranch } from './composer-branch';

test('the branch line stays for an agent of a project', () => {
  assert.equal(composerShowsBranch('timon-test'), true);
  assert.equal(composerShowsBranch('timon'), true);
});

test('the branch line is hidden when the agent has no project repository', () => {
  assert.equal(composerShowsBranch(null), false);
  assert.equal(composerShowsBranch(undefined), false);
  assert.equal(composerShowsBranch(''), false);
});

test('the strip above a wide composer goes when it has nothing to show', () => {
  const bare = { project: null, branch: false, cwd: null, compact: false, narrow: false };
  assert.equal(composerHeaderBare(bare), true);
  assert.equal(composerHeaderBare({ ...bare, project: 'timon' }), false);
  assert.equal(composerHeaderBare({ ...bare, branch: true }), false);
  assert.equal(composerHeaderBare({ ...bare, cwd: 'D:/work' }), false);
});

test('a narrow or dense composer keeps its strip: the mission list may be hidden', () => {
  const bare = { project: null, branch: false, cwd: null, compact: false, narrow: false };
  assert.equal(composerHeaderBare({ ...bare, narrow: true }), false);
  assert.equal(composerHeaderBare({ ...bare, compact: true }), false);
});
