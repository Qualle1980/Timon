import test from 'node:test';
import assert from 'node:assert/strict';

import { missionInProject, missionProjectChoices, NO_PROJECT } from './missions-project-filter';

test('the filter offers projects without agents, and always the one in effect', () => {
  assert.deepEqual(missionProjectChoices(['studio', 'salon'], ['salon', null, 'old'], 'all').sort(), ['old', 'salon', 'studio']);
  assert.deepEqual(missionProjectChoices([], [], 'studio'), ['studio'], 'before the lists answered');
  assert.deepEqual(missionProjectChoices(['studio'], [], NO_PROJECT), ['studio']);
});

test('a chat counts to each project it is filed under, an agent\'s mission to its agent\'s', () => {
  assert.equal(missionInProject('studio', null, ['salon', 'studio']), true);
  assert.equal(missionInProject('salon', null, ['salon', 'studio']), true);
  assert.equal(missionInProject('studio', 'studio', []), true);
  assert.equal(missionInProject('studio', 'salon', []), false);
  assert.equal(missionInProject(NO_PROJECT, null, ['studio']), false);
  assert.equal(missionInProject(NO_PROJECT, undefined, []), true);
  assert.equal(missionInProject('all', 'x', []), true);
});
