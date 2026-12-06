/**
 * The review lenses' fan-in, without a database: the acceptance cases of the software factory
 * (three passes and one missing → no approval; four passes of an old commit → no approval).
 *
 * `npm test -- src/review-roles.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correctionRoundRoles, fanIn, filesOfDiffStat, parseReviewRoles, requiredReviewRoles, type LensState, type ReviewRole } from './review-roles.js';

const ALL: ReviewRole[] = ['code', 'security', 'ux', 'ui'];
const passed = (role: ReviewRole, sha = 'abc'): LensState => ({ role, status: 'DONE', verdict: 'pass', sha });

test('three passes and one lens missing: the round waits', () => {
  assert.equal(fanIn(ALL, [passed('code'), passed('security'), passed('ux')], 'abc'), 'wait');
});

test('four passes of an older commit: the round waits', () => {
  assert.equal(fanIn(ALL, ALL.map((r) => passed(r, 'old')), 'abc'), 'wait');
});

test('four passes of the same commit: the round passes', () => {
  assert.equal(fanIn(ALL, ALL.map((r) => passed(r)), 'abc'), 'pass');
});

test('one request for changes makes the round a change round', () => {
  const reviews = [passed('code'), { role: 'security' as const, status: 'DONE', verdict: 'changes_requested' as const, sha: 'abc' }];
  assert.equal(fanIn(['code', 'security'], reviews, 'abc'), 'changes');
});

test('a blocked lens or one that could not review holds the round', () => {
  assert.equal(fanIn(['code', 'security'], [passed('code'), { role: 'security', status: 'BLOCKED', verdict: 'unknown', sha: 'abc' }], 'abc'), 'blocked');
  assert.equal(fanIn(['code', 'security'], [passed('code'), { role: 'security', status: 'DONE', verdict: 'cannot_review', sha: 'abc' }], 'abc'), 'blocked');
});

test('two reviews of one lens, or nothing required: the round waits', () => {
  assert.equal(fanIn(['code'], [passed('code'), passed('code')], 'abc'), 'wait');
  assert.equal(fanIn([], [passed('code')], 'abc'), 'wait');
});

test('required lenses: code always, only the asked ones, never added on its own', () => {
  assert.deepEqual(requiredReviewRoles(null, ['src/cart.js']), ['code']);
  assert.deepEqual(requiredReviewRoles(null, ['src/auth-token.ts']), ['code'], 'a sensitive path adds no lens: the General decides');
  assert.deepEqual(requiredReviewRoles(null, ['package.json']), ['code']);
  assert.deepEqual(requiredReviewRoles(['security'], ['src/cart.js']), ['code', 'security']);
  assert.deepEqual(requiredReviewRoles(['ui', 'nonsense'], []), ['code', 'ui']);
});

test('diff stat and stored lenses are read safely', () => {
  assert.deepEqual(filesOfDiffStat(' script/cartLogic.js | 12 ++++--\n tests/a.test.mjs | 3 +\n 2 files changed, 13 insertions(+)'), ['script/cartLogic.js', 'tests/a.test.mjs']);
  assert.deepEqual(parseReviewRoles('["security","bogus"]'), ['security']);
  assert.deepEqual(parseReviewRoles('not json'), []);
  assert.deepEqual(parseReviewRoles(null), []);
});

test('a correction round repeats code and only the extra lenses that did not pass', () => {
  const asked: ReviewRole[] = ['code', 'security', 'ui'];
  assert.deepEqual(correctionRoundRoles(asked, [
    { role: 'code', verdict: 'changes_requested' }, { role: 'security', verdict: 'pass' }, { role: 'ui', verdict: 'pass' },
  ]), ['code'], 'code asked for changes: the passed lenses are not spent again');
  assert.deepEqual(correctionRoundRoles(asked, [
    { role: 'code', verdict: 'pass' }, { role: 'security', verdict: 'changes_requested' }, { role: 'ui', verdict: 'pass' },
  ]), ['code', 'security'], 'security asked for changes: code (new commit) and security again');
  assert.deepEqual(correctionRoundRoles(asked, [{ role: 'code', verdict: 'changes_requested' }]), asked, 'a lens absent from the round before still runs');
  assert.deepEqual(correctionRoundRoles(asked, []), asked, 'no round before: every asked lens');
});
