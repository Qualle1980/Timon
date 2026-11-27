/** P16a: which missions must never fall back to an unfenced launch. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAutonomousMission, isUnattendedLaunch } from './mission-autonomy.js';

test('workflow and system missions are unattended launches (wrong: workflow ran unfenced after a wrap failure)', () => {
  for (const ch of ['workflow', 'system', 'dispatcher', 'agent']) {
    assert.equal(isUnattendedLaunch({ id: 'm1', source_channel: ch, task_id: null }), true, ch);
  }
  assert.equal(isUnattendedLaunch({ id: 'm1', source_channel: null, task_id: 't1' }), true);
});

test('chat stays attended; idle-reap rule unchanged for workflow (wrong: reap scope widened)', () => {
  assert.equal(isUnattendedLaunch({ id: 'm1', source_channel: 'web', task_id: null }), false);
  assert.equal(isUnattendedLaunch({ id: 'm1', source_channel: null, task_id: null }), false);
  assert.equal(isAutonomousMission({ source_channel: 'workflow', task_id: null }), false);
});

import { runAttendedByPerson } from './mission-autonomy.js';

test('a workflow or system launch inside the request of a person is attended (wrong: their follow-up refused as unattended, p16a1codex2)', async () => {
  for (const ch of ['workflow', 'system']) {
    const m = { id: 'm1', source_channel: ch, task_id: null };
    assert.equal(runAttendedByPerson('m1', () => isUnattendedLaunch(m)), false, ch);
    // Across awaits of the same request too: the relaunch happens after async work.
    assert.equal(await runAttendedByPerson('m1', async () => { await new Promise((r) => setImmediate(r)); return isUnattendedLaunch(m); }), false, ch);
  }
});

test('a later automated turn of the same mission stays unattended (wrong: a flag on the mission unfences the workflow report, p16a1codex3)', async () => {
  // A person wrote in before (the row carries user_engaged): that must not unfence the next automated launch.
  const m = { id: 'm1', source_channel: 'workflow', task_id: null, user_engaged: 1 };
  runAttendedByPerson('m1', () => isUnattendedLaunch(m));
  // The coordinator's report timer runs outside the person's request.
  assert.equal(isUnattendedLaunch(m), true);
  assert.equal(await new Promise<boolean>((resolve) => setTimeout(() => resolve(isUnattendedLaunch(m)), 0)), true);
});

test('a task or autonomous mission stays unattended even inside the request of a person (wrong: one message unfences a dispatch)', () => {
  assert.equal(runAttendedByPerson('m1', () => isUnattendedLaunch({ id: 'm1', source_channel: null, task_id: 't1' })), true);
  for (const ch of ['dispatcher', 'agent']) {
    assert.equal(runAttendedByPerson('m1', () => isUnattendedLaunch({ id: 'm1', source_channel: ch, task_id: null })), true, ch);
  }
});

test('a launch of another mission inside the request of a person stays unattended (wrong: workflow successor ran unfenced, p16a1codex4)', async () => {
  const successor = { id: 'm2', source_channel: 'workflow', task_id: null };
  // The relaunched child of m1 inherits the request context; its result spawns the next node m2.
  assert.equal(runAttendedByPerson('m1', () => isUnattendedLaunch(successor)), true);
  assert.equal(await runAttendedByPerson('m1', async () => { await new Promise((r) => setImmediate(r)); return isUnattendedLaunch(successor); }), true);
  assert.equal(runAttendedByPerson('m1', () => isUnattendedLaunch({ id: 'm1', source_channel: 'workflow', task_id: null })), false);
});

import { spawn } from 'node:child_process';
import { outsidePersonRequest } from './mission-autonomy.js';

test('a process spawned for the person runs its events outside the request (wrong: a wake timer of its exit launched the same mission attended, p16a1codex5)', async () => {
  const m = { id: 'm1', source_channel: 'workflow', task_id: null };
  const seen = await runAttendedByPerson('m1', () => {
    // The fence decision itself still sees the person.
    assert.equal(isUnattendedLaunch(m), false);
    return new Promise<{ onExit: boolean; timer: boolean }>((resolve) => {
      const child = outsidePersonRequest(() => spawn(process.execPath, ['-e', '']));
      child.on('exit', () => {
        const onExit = isUnattendedLaunch(m);
        setTimeout(() => resolve({ onExit, timer: isUnattendedLaunch(m) }), 0);
      });
    });
  });
  assert.deepEqual(seen, { onExit: true, timer: true });
});

test('a continuation that outlives the request of the person stays unattended (wrong: an ACP result arms a wake that launches the same mission attended, p16a1codex6)', async () => {
  const m = { id: 'm1', source_channel: 'workflow', task_id: null };
  let later: Promise<boolean> | null = null;
  const during = await runAttendedByPerson('m1', async () => {
    // Registered inside the request, runs after the request has answered.
    later = new Promise<boolean>((resolve) => setTimeout(() => resolve(isUnattendedLaunch(m)), 20));
    await new Promise((r) => setImmediate(r));
    return isUnattendedLaunch(m);
  });
  assert.equal(during, false, 'attended while the request runs');
  assert.equal(await later!, true, 'unattended once the request settled');
  // A throwing request closes as well.
  let leaked: Promise<boolean> | null = null;
  assert.throws(() => runAttendedByPerson('m1', () => {
    leaked = new Promise<boolean>((resolve) => setTimeout(() => resolve(isUnattendedLaunch(m)), 5));
    throw new Error('boom');
  }));
  assert.equal(await leaked!, true);
});
