/**
 * The start counts as over only once every announced warm-up has ended.
 *
 * `npm test -- --test-concurrency=2 src/boot-settled.test.ts`
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

const HOME = mkdtempSync(join(tmpdir(), 'timon-boot-settled-'));
process.env.TIMON_HOME = HOME;

const { announceWarmup, isBootSettled, resetBootSettledForTests, settleBoot } = await import('./boot-settled.js');
const { db } = await import('./db.js');

after(() => {
  db.close();
  rmSync(HOME, { recursive: true, force: true });
});

test('without a warm-up a calm event loop is enough', async () => {
  resetBootSettledForTests();
  assert.equal(isBootSettled(), false);
  await settleBoot({ ticks: 2 });
  assert.equal(isBootSettled(), true);
});

test('the flag waits for the last of several warm-ups, and ending one twice counts once', async () => {
  resetBootSettledForTests();
  const endA = announceWarmup('a');
  const endB = announceWarmup('b');
  const done = settleBoot({ ticks: 2 });
  endA();
  endA();
  await new Promise((resolve) => { setTimeout(resolve, 250); });
  assert.equal(isBootSettled(), false, 'b still runs');
  endB();
  await done;
  assert.equal(isBootSettled(), true);
});
