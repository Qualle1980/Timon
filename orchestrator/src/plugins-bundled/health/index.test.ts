/** The module put together with its real sources, on an empty home: every check answers, and switching it off leaves nothing. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import express from 'express';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-health-module-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
const { apply } = await import('./index.js');
const { healthBriefing } = await import('../../health-briefing.js');
const { readJournal, recordStart } = await import('../../start-journal.js');
const { TIMON_HOME } = await import('../../paths.js');
test.after(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* swept later */ } });

test('the real sources answer on a fresh install: nothing is red, and what cannot be known yet is not green', { timeout: 60_000 }, async () => {
  recordStart(TIMON_HOME);
  const disposers: Array<() => void> = [];
  const ctx = { http: { router: () => express.Router() }, effect: (fn: () => () => void) => { disposers.push(fn()); } };
  apply(ctx as unknown as Context);
  const report = await healthBriefing();
  const state = Object.fromEntries(report!.checks.map((c) => [c.id, c.status]));
  assert.equal(state.restarts, 'green', 'this start is on record');
  assert.equal(state.stall, 'unknown', 'watched for no minute yet');
  assert.ok(['green', 'yellow', 'red'].includes(state.disk!), 'the drive was read');
  assert.deepEqual([state.backup, state.workday, state.signin, state.dot], ['off', 'off', 'off', 'off']);
  assert.ok((await readJournal(TIMON_HOME)).some((x) => x.e === 'alive'), 'the look left a sign of life');
  for (const dispose of disposers) dispose();
  assert.equal(await healthBriefing(), null);
});
