/**
 * P03.2: auto-close without daemon-visible evidence sets BLOCKED; an error
 * turn never auto-closes to DONE; explicit closes stay unchanged.
 *
 * `npm test -- src/task-autoclose-evidence.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-autoclose-evidence-'));

const { db, dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { watchMissionComplete } = await import('./dispatcher.js');
const { autoCloseEvidence, missionLastTurnFailed } = await import('./task-close-evidence.js');
const { saveTaskAttachment } = await import('./attachments.js');
const { closeTask } = await import('./plugins-bundled/kanban/routes.js');

/** Minimal PNG the attachment allowlist accepts. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const pngUpload = { name: 'notes.png', data: PNG.toString('base64'), mime: 'image/png' };

function researchMission(opts: { withResult?: 'ok' | 'error' | 'none' } = {}) {
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, 'research topic', 'p.researcher', { type: 'research' });
  dbApi.createMission(missionId, 'p.researcher', 'research');
  // A file's time comes from the file system, which lags a few ms behind the clock.
  db.prepare('UPDATE missions SET started_at = started_at - 1000 WHERE id = ?').run(missionId);
  dbApi.assignTaskMission(taskId, missionId);
  if (opts.withResult === 'ok') {
    dbApi.insertEvent(missionId, 'assistant', {
      type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Here are my findings.' }] },
    });
    dbApi.insertEvent(missionId, 'result', { type: 'result', subtype: 'success', is_error: false, result: 'Here are my findings.' });
  } else if (opts.withResult === 'error') {
    dbApi.insertEvent(missionId, 'result', {
      type: 'result', subtype: 'error', is_error: true, error: 'agent stopped: error',
    });
  }
  return { taskId, missionId };
}

function completes(missionId: string): void {
  bus.publish({ kind: 'mission_complete', missionId, status: 'completed', exitCode: 0 });
}

test('research with no artefact auto-closes BLOCKED, not DONE', () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = researchMission({ withResult: 'ok' });
    assert.equal(autoCloseEvidence(dbApi.getTask(taskId)!, missionId).code, 'task_auto_close_no_evidence');
    completes(missionId);
    const task = dbApi.getTask(taskId)!;
    assert.equal(task.status, 'BLOCKED');
    assert.match(task.blocked_reason ?? '', /no artefact/i);
    assert.match(task.blocked_reason_code ?? '', /task_auto_close_no_evidence/);
    assert.match(task.blocked_reason ?? '', /Close the task yourself|unblock it by hand/i);
  } finally { stop(); }
});

test('research with an attachment artefact may auto-close DONE', () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = researchMission({ withResult: 'ok' });
    saveTaskAttachment(taskId, pngUpload);
    assert.equal(autoCloseEvidence(dbApi.getTask(taskId)!, missionId).refusal, null);
    completes(missionId);
    const task = dbApi.getTask(taskId)!;
    assert.equal(task.status, 'DONE');
    assert.match(task.done_comment ?? '', /auto-closed by the orchestrator/);
  } finally { stop(); }
});

test('a file that came with the task is its input, not evidence', () => {
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'research topic', 'p.researcher', { type: 'research' });
  saveTaskAttachment(taskId, pngUpload);
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'p.researcher', 'research');
  db.prepare('UPDATE missions SET started_at = ? WHERE id = ?').run(Date.now() + 5_000, missionId);
  dbApi.assignTaskMission(taskId, missionId);
  dbApi.insertEvent(missionId, 'result', { type: 'result', subtype: 'success', is_error: false, result: 'Done.' });
  assert.equal(autoCloseEvidence(dbApi.getTask(taskId)!, missionId).code, 'task_auto_close_no_evidence');
});

test('a failure announced for replay whose replay left no result is a failure', () => {
  const { missionId } = researchMission();
  dbApi.insertEvent(missionId, 'result', { type: 'result', is_error: true, error: 'ECONNRESET', timon_retry: { attempt: 1, max: 3, delay_ms: 1 } });
  assert.equal(missionLastTurnFailed(missionId), true);
});

test('an explicit agent close is unchanged (no evidence required)', () => {
  const { taskId, missionId } = researchMission({ withResult: 'ok' });
  const task = dbApi.getTask(taskId)!;
  closeTask(taskId, task, 'DONE', { doneComment: 'Research complete: three sources.', summary: 'done' });
  const after = dbApi.getTask(taskId)!;
  assert.equal(after.status, 'DONE');
  assert.equal(after.done_comment, 'Research complete: three sources.');
  assert.equal(after.auto_closed, 0);
  assert.equal(missionLastTurnFailed(missionId), false);
});

test('an error turn followed by auto-close never goes DONE', () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = researchMission({ withResult: 'error' });
    // Even with an attachment, an error turn must not auto-close DONE.
    saveTaskAttachment(taskId, pngUpload);
    assert.equal(autoCloseEvidence(dbApi.getTask(taskId)!, missionId).code, 'task_auto_close_error_turn');
    assert.equal(missionLastTurnFailed(missionId), true);
    completes(missionId);
    const task = dbApi.getTask(taskId)!;
    assert.equal(task.status, 'BLOCKED');
    assert.match(task.blocked_reason_code ?? '', /task_auto_close_error_turn/);
    assert.notEqual(task.status, 'DONE');
  } finally { stop(); }
});

test('a process with no result is a failed last turn for auto-close', () => {
  const { taskId, missionId } = researchMission({ withResult: 'none' });
  assert.equal(missionLastTurnFailed(missionId), true);
  assert.equal(autoCloseEvidence(dbApi.getTask(taskId)!, missionId).code, 'task_auto_close_error_turn');
});

test('chore with only a chat message is not evidence', () => {
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, 'tidy desk', 'p.coder', { type: 'chore' });
  dbApi.createMission(missionId, 'p.coder', 'chore');
  dbApi.assignTaskMission(taskId, missionId);
  dbApi.insertEvent(missionId, 'assistant', {
    type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'All tidy.' }] },
  });
  dbApi.insertEvent(missionId, 'result', { type: 'result', subtype: 'success', is_error: false, result: 'All tidy.' });
  assert.equal(autoCloseEvidence(dbApi.getTask(taskId)!, missionId).code, 'task_auto_close_no_evidence');
});

test('commits of a former run do not prove this one', () => {
  const repo = mkdtempSync(join(tmpdir(), 'timon-autoclose-git-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  git('checkout', '-q', '-b', 'work');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'former run');
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, 'code', 'p.coder', { type: 'code', baseBranch: 'main' });
  dbApi.setTaskWorktree(taskId, repo, 'work', 'main');
  dbApi.createMission(missionId, 'p.coder', 'code');
  dbApi.assignTaskMission(taskId, missionId);
  dbApi.insertEvent(missionId, 'result', { type: 'result', subtype: 'success', is_error: false, result: 'Done.' });
  dbApi.setTaskSpawnHead(taskId, git('rev-parse', 'HEAD'));
  assert.equal(autoCloseEvidence(dbApi.getTask(taskId)!, missionId).code, 'task_auto_close_no_evidence');
  writeFileSync(join(repo, 'b.txt'), 'b\n');
  git('add', 'b.txt');
  git('commit', '-q', '-m', 'this run');
  assert.equal(autoCloseEvidence(dbApi.getTask(taskId)!, missionId).refusal, null);
});
