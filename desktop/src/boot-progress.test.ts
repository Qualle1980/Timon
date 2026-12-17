import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { bootFraction, readBootProgress, sameStep } from './boot-progress.js';

const file = (record: unknown, alive = true) => ({
  read: (path: string) => {
    assert.equal(path, join('home', 'tmp', 'boot-progress.json'));
    return typeof record === 'string' ? record : JSON.stringify(record);
  },
  alive: () => alive,
});

test('the step of a booting daemon is read with its module count', () => {
  assert.deepEqual(readBootProgress('home', file({ pid: 7, phase: 'modules', done: 12, total: 40, startedAt: 0, at: 1 })), { phase: 'modules', done: 12, total: 40 });
  assert.deepEqual(readBootProgress('home', file({ pid: 7, phase: 'plugins', startedAt: 0, at: 1 })), { phase: 'plugins' });
  assert.deepEqual(readBootProgress('home', file({ pid: 7, phase: 'workspace', startedAt: 0, at: 1 })), { phase: 'workspace' });
});

test('nothing is shown for a finished boot, a gone process or a broken file (wrong: an old step stays on screen)', () => {
  assert.equal(readBootProgress('home', file({ pid: 7, phase: 'listening' })), null);
  assert.equal(readBootProgress('home', file({ pid: 7, phase: 'modules', done: 1, total: 2 }, false)), null);
  assert.equal(readBootProgress('home', file('{"pid":7,"pha')), null);
  assert.equal(readBootProgress('home', file({ phase: 'core' })), null);
  assert.equal(readBootProgress('home', { read: () => { throw new Error('ENOENT'); }, alive: () => true }), null);
});

test('the bar only moves forward through the steps', () => {
  const steps = [
    { phase: 'core' as const },
    { phase: 'modules' as const, done: 0, total: 10 },
    { phase: 'modules' as const, done: 9, total: 10 },
    { phase: 'plugins' as const },
    { phase: 'providers' as const },
    { phase: 'recovery' as const },
    { phase: 'workspace' as const },
    { phase: 'warmup' as const },
  ];
  const fractions = steps.map(bootFraction);
  for (let i = 1; i < fractions.length; i++) assert.ok(fractions[i]! > fractions[i - 1]!, `step ${i}`);
  assert.ok(fractions.at(-1)! < 1);
});

test('equal steps are the same page', () => {
  assert.equal(sameStep({ phase: 'modules', done: 1, total: 2 }, { phase: 'modules', done: 1, total: 2 }), true);
  assert.equal(sameStep({ phase: 'modules', done: 1, total: 2 }, { phase: 'modules', done: 2, total: 2 }), false);
  assert.equal(sameStep(null, null), true);
  assert.equal(sameStep(null, { phase: 'core' }), false);
});
