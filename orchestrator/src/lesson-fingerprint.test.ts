/**
 * The fingerprint of an error: equal for the same error under other time stamps, ids and paths,
 * different for another error. Pure functions, no home and no database.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classFingerprint, errorAnchors, fingerprintOf, normalizeError, splitFindings } from './lesson-fingerprint.js';

const print = (text: string): string | undefined => fingerprintOf(text)?.fingerprint;

test('time stamps, ids, hashes, numbers and the folders of a path do not change the fingerprint', () => {
  const a = 'At 2026-12-03T14:02:11.120Z the build of /home/ada/projects/shop/src/cart/total.ts:41:7 failed for mission 3f2b9c1e-8a44-4b7e-9c1d-0a1b2c3d4e5f (commit 9f8e7d6c5b4a3210), 3 of 12 steps left';
  const b = 'At 2025-01-09T08:45:00Z the build of C:\\Users\\bob\\work\\store\\src\\cart\\total.ts:7:1 failed for mission 11111111-2222-4333-8444-555555555555 (commit 0a1b2c3d4e5f6789), 9 of 40 steps left';
  assert.ok(print(a));
  assert.equal(print(a), print(b));
  assert.deepEqual(normalizeError(a), normalizeError(b));
});

test('case, punctuation and spacing do not change it; another error does', () => {
  assert.equal(
    print('The migration was NOT run before the deploy!'),
    print('the   migration was not run, before the deploy'),
  );
  assert.notEqual(
    print('The migration was not run before the deploy'),
    print('The cache was not cleared before the deploy'),
  );
});

test('a test file, a quoted test name, an error code or an exception name is the signature, whatever the sentence says', () => {
  const a = 'orchestrator/src/cart/total.test.ts fails: expected 12 but got 13 after the rounding change';
  const b = 'You broke the rounding. See D:\\repo\\src\\cart\\total.test.ts, still red on my machine at 14:05.';
  assert.deepEqual(errorAnchors(a), ['total.test.ts']);
  assert.equal(print(a), print(b));

  assert.equal(
    print('The build stops with TS2345 in the handler'),
    print('tsc: error TS2345: Argument of type string is not assignable (src/api/handler.ts:10:3)'),
  );
  assert.equal(
    print('not ok 4 - "rejects an anonymous request" in the route test'),
    print('test("rejects an anonymous request") is red again'),
  );
  assert.equal(print('Unhandled TypeError when the list is empty'), print('It throws a TypeError on an empty list'));
  assert.equal(print('open failed with ENOENT'), print('ENOENT: no such file or directory, open /tmp/x/y.json'));
  assert.notEqual(print('fails in total.test.ts'), print('fails in cart.test.ts'));
  // An ordinary upper-case word is no error code.
  assert.deepEqual(errorAnchors('EVERY ERROR IS LOGGED'), []);
});

test('a class the daemon names is its own fingerprint', () => {
  assert.equal(classFingerprint('code:merge_sha_missing').fingerprint, classFingerprint('code:merge_sha_missing').fingerprint);
  assert.notEqual(classFingerprint('code:merge_sha_missing').fingerprint, classFingerprint('interrupt:crash:code').fingerprint);
});

test('a text with nothing to compare has no fingerprint', () => {
  assert.equal(fingerprintOf(''), null);
  assert.equal(fingerprintOf('2026-12-03 14:02 9f8e7d6c5b4a3210'), null);
});

test('the findings of a review are the items of its list, at most five, or the whole text', () => {
  assert.deepEqual(
    splitFindings('- The route has no auth check\n  and no test for it\n- total.test.ts is red\n\n1. Third\n2) Fourth\n* Fifth\n- Sixth'),
    ['The route has no auth check and no test for it', 'total.test.ts is red', 'Third', 'Fourth', 'Fifth'],
  );
  assert.deepEqual(splitFindings('The route has no auth\ncheck.'), ['The route has no auth check.']);
  assert.deepEqual(splitFindings('  \n '), []);
});
