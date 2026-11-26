/**
 * Supervision hooks: outcome kind per phase (W10 / spec Testliste 1 and 15),
 * run attribution for S6 (spec Testliste 6), immutable rule stand (Testliste 13).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'timon-supervision-hooks-'));
process.env.TIMON_HOME = home;

const { db } = await import('../db.js');
const { outcomeKindFromInterruption, workflowRunOf, runFieldsOf, ruleStandOf } = await import('./hooks.js');

test('Outcome: a spawn that never started is not a failure of the work', () => {
  assert.equal(outcomeKindFromInterruption('crash', 'blocked', { phase: 'spawn' }), 'unknown');
  assert.equal(outcomeKindFromInterruption('crash', 'escalated', { phase: 'spawn' }), 'unknown');
  // The same death while running stays terminal.
  assert.equal(outcomeKindFromInterruption('crash', 'escalated', { phase: 'run' }), 'failed_terminal');
  assert.equal(outcomeKindFromInterruption('crash', 'blocked', { phase: 'run' }), 'failed_terminal');
});

test('Outcome: stops and provider-side reasons never count as failed_terminal', () => {
  for (const phase of ['run', 'spawn', 'reconcile'] as const) {
    assert.equal(outcomeKindFromInterruption('user_stop', 'blocked', { phase }), 'planned_stop');
    assert.equal(outcomeKindFromInterruption('stopped', 'blocked', { phase }), 'planned_stop');
    for (const reason of ['rate_limit', 'overloaded', 'exhausted', 'backend_unavailable']) {
      assert.equal(outcomeKindFromInterruption(reason, 'blocked', { phase }), 'quota', `${reason}/${phase}`);
    }
  }
});

test('Outcome: requeue is a restart only in reconcile, otherwise a recovered retry; noop is nothing', () => {
  assert.equal(outcomeKindFromInterruption('crash', 'requeued', { phase: 'reconcile' }), 'restart_interrupted');
  assert.equal(outcomeKindFromInterruption('crash', 'requeued', { phase: 'run' }), 'retry_recovered');
  assert.equal(outcomeKindFromInterruption('crash', 'requeued', { phase: 'spawn' }), 'retry_recovered');
  assert.equal(outcomeKindFromInterruption('crash', 'noop', { phase: 'run' }), null);
});

test('Run: a mission of a workflow run carries that run and its stored version', () => {
  db.prepare(`INSERT INTO workflow_runs (id, workflow_id, version, status, trigger, context, started_at) VALUES ('run-a', 'wf-1', 7, 'running', 'manual', '{}', 1)`).run();
  db.prepare(`INSERT INTO missions (id, agent_name, mission, status, started_at, workflow_run_id) VALUES ('m-wf', 'a1', 'x', 'running', 1, 'run-a')`).run();
  db.prepare(`INSERT INTO missions (id, agent_name, mission, status, started_at) VALUES ('m-plain', 'a1', 'x', 'running', 1)`).run();
  assert.deepEqual(workflowRunOf('m-wf'), { runId: 'run-a', runVersion: 7 });
  assert.deepEqual(runFieldsOf('m-wf'), { runId: 'run-a', runVersion: 7 });
});

test('Run: no workflow, unknown or missing mission -> no run, never the mission id', () => {
  db.prepare(`INSERT INTO missions (id, agent_name, mission, status, started_at, workflow_run_id) VALUES ('m-gone-run', 'a1', 'x', 'running', 1, 'run-deleted')`).run();
  for (const id of ['m-plain', 'm-does-not-exist', 'm-gone-run', null, undefined, '']) {
    assert.equal(workflowRunOf(id), null, String(id));
    assert.deepEqual(runFieldsOf(id), { runId: null, runVersion: null }, String(id));
  }
});

test('Rule stand: an edit of the same length changes the stand; same text keeps it', () => {
  const a = ruleStandOf(5, 'use node 22');
  assert.notEqual(a, ruleStandOf(5, 'use node 24'));
  assert.equal(a, ruleStandOf(5, 'use node 22'));
  assert.notEqual(a, ruleStandOf(6, 'use node 22'));
  assert.match(a, /^5@sha256:[0-9a-f]{64}$/);
});
