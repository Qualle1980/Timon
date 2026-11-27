/**
 * §9 Nr. 5 — progress percent from the four phases only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PHASE_PERCENT,
  percentFor,
  isNewProgress,
  type ProgressRow,
} from './progress.js';

test('PHASE_PERCENT is only 25/50/75/100', () => {
  // Catches: extra phases or wrong percentages.
  assert.deepEqual({ ...PHASE_PERCENT }, {
    researched: 25,
    approved: 50,
    built: 75,
    verified: 100,
  });
});

test('percentFor without events for current version is null', () => {
  // Catches: returning 0 or a default instead of null (display "—").
  assert.equal(percentFor([], 1), null);
  const rows: ProgressRow[] = [{ planVersion: 1, phase: 'researched' }];
  assert.equal(percentFor(rows, 2), null);
});

test('percentFor returns highest phase percent for current version', () => {
  // Catches: summing percents or picking the first event instead of the highest.
  const rows: ProgressRow[] = [
    { planVersion: 1, phase: 'researched' },
    { planVersion: 1, phase: 'approved' },
    { planVersion: 1, phase: 'built' },
  ];
  assert.equal(percentFor(rows, 1), 75);
});

test('duplicate phase event counts once', () => {
  // Catches: double-counting duplicate (version, phase) rows.
  const rows: ProgressRow[] = [
    { planVersion: 1, phase: 'researched' },
    { planVersion: 1, phase: 'researched' },
  ];
  assert.equal(percentFor(rows, 1), 25);
});

test('new version shows null until gate (researched) for that version', () => {
  // Catches: leaking old-version percent onto a new version.
  const rows: ProgressRow[] = [
    { planVersion: 1, phase: 'verified' },
    { planVersion: 2, phase: 'researched' },
  ];
  assert.equal(percentFor(rows, 2), 25);
  assert.equal(percentFor(rows.filter((r) => r.planVersion === 1), 2), null);
});

test('isNewProgress false when (phase, version) already present', () => {
  // Catches: isNewProgress ignoring existing PRIMARY KEY row.
  const rows: ProgressRow[] = [{ planVersion: 3, phase: 'approved' }];
  assert.equal(isNewProgress(rows, 'approved', 3), false);
  assert.equal(isNewProgress(rows, 'built', 3), true);
  assert.equal(isNewProgress(rows, 'approved', 4), true);
});
