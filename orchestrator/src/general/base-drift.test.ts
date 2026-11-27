/**
 * §9 Nr. 5h — baseDriftVerdict (Kap. 5 Basisvergleich).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseDriftVerdict } from './base-drift.js';

test('same SHA -> same', () => {
  // Catches: an unchanged base being held.
  assert.equal(baseDriftVerdict({ approvedSha: 'a', currentSha: 'a', changedPaths: null, stepPaths: ['src/'] }), 'same');
});

test('changes outside step paths -> drift_outside', () => {
  // Catches: unrelated upstream changes holding the step.
  assert.equal(
    baseDriftVerdict({ approvedSha: 'a', currentSha: 'b', changedPaths: ['docs/readme.md', 'srcx/a.ts'], stepPaths: ['src/'] }),
    'drift_outside',
  );
});

test('changes inside step paths -> drift_inside', () => {
  // Catches: overlapping changes letting the step continue on a stale inventory.
  assert.equal(
    baseDriftVerdict({ approvedSha: 'a', currentSha: 'b', changedPaths: ['docs/x.md', 'src/general/a.ts'], stepPaths: ['src/'] }),
    'drift_inside',
  );
});

test('exact file path match -> drift_inside', () => {
  // Catches: file patterns only matched as directory prefixes.
  assert.equal(
    baseDriftVerdict({ approvedSha: 'a', currentSha: 'b', changedPaths: ['package.json'], stepPaths: ['package.json'] }),
    'drift_inside',
  );
});

test('no file list -> unknown', () => {
  // Catches: undeterminable drift treated as no overlap.
  assert.equal(baseDriftVerdict({ approvedSha: 'a', currentSha: 'b', changedPaths: null, stepPaths: ['src/'] }), 'unknown');
});

test('missing SHA -> unknown', () => {
  // Catches: null approvedSha/currentSha compared as equal.
  assert.equal(baseDriftVerdict({ approvedSha: null, currentSha: null, changedPaths: [], stepPaths: [] }), 'unknown');
  assert.equal(baseDriftVerdict({ approvedSha: 'a', currentSha: null, changedPaths: [], stepPaths: [] }), 'unknown');
});

test('empty step paths = whole repo -> any change is drift_inside', () => {
  // Catches: empty paths read as "touches nothing".
  assert.equal(baseDriftVerdict({ approvedSha: 'a', currentSha: 'b', changedPaths: ['x.ts'], stepPaths: [] }), 'drift_inside');
});

test('moved base without changed files -> drift_outside', () => {
  // Catches: empty change list (e.g. empty commit) being treated as unknown or inside.
  assert.equal(baseDriftVerdict({ approvedSha: 'a', currentSha: 'b', changedPaths: [], stepPaths: ['src/'] }), 'drift_outside');
});

test('glob patterns match', () => {
  // Catches: glob patterns compared literally.
  assert.equal(
    baseDriftVerdict({ approvedSha: 'a', currentSha: 'b', changedPaths: ['src/deep/x.test.ts'], stepPaths: ['src/**/*.test.ts'] }),
    'drift_inside',
  );
  assert.equal(
    baseDriftVerdict({ approvedSha: 'a', currentSha: 'b', changedPaths: ['src/deep/x.ts'], stepPaths: ['src/*.ts'] }),
    'drift_outside',
  );
});

test('backslashes, leading ./ and case differences still overlap', () => {
  // Catches: Windows-style or differently cased paths slipping past the overlap check.
  assert.equal(
    baseDriftVerdict({ approvedSha: 'a', currentSha: 'b', changedPaths: ['Src\\General\\a.ts'], stepPaths: ['./src/general'] }),
    'drift_inside',
  );
});
