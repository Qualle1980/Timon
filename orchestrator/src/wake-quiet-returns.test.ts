/**
 * Returns that carry no decision do not cost the General a turn (Fable analysis
 * 09/12/2026, #3): 13 wakes in 14 minutes, three of them a bare
 * "[code] IN_PROGRESS", one a review pass for a branch already integrated, and a
 * forced delivery of two documentation returns ten minutes after the run.
 *
 * `npm test -- src/wake-quiet-returns.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_WAKE_SWEEP_MS = '100';
await import('../tests/helpers/claude-provider.js');

const { upsertAgent } = await import('./agent.js');
const { db, dbApi } = await import('./db.js');
const { startWake, aboutIntegratedWork, isBareHandIn } = await import('./wake.js');
const { openLanding, submitResult } = await import('./task-landings.js');

const PILOT = 'qr-pilot';
const WORKER = 'qr-worker';
for (const name of [PILOT, WORKER]) upsertAgent({ name, system_prompt: 'Test agent.',
  config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });

function finishedMission(taskId: string | null): string {
  const id = randomUUID();
  dbApi.createMission(id, WORKER, 'work', { channel: 'dispatcher' });
  if (taskId) dbApi.setMissionLineage(id, { taskId });
  dbApi.finishMission(id, 'terminated', 0);
  return id;
}

function task(type: 'code' | 'review' | 'merge' | 'doc', status: string, deps: string[] = []): string {
  const id = randomUUID();
  dbApi.createTask(id, `${type} step`, WORKER, { type, deps });
  db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, id);
  return id;
}

function returnMessage(taskId: string, fields: Record<string, unknown>): string {
  const t = dbApi.getTask(taskId)!;
  return dbApi.enqueueMessage({
    id: randomUUID(), fromMission: finishedMission(taskId), fromAgent: WORKER, toAgent: PILOT, kind: 'notification',
    payload: JSON.stringify({ kind: 'task_closed', task_id: taskId, task_title: t.title, task_type: t.type, task_status: t.status, ...fields }),
  }).id;
}

/** An integrated chain: code → review (pass) → merge DONE with its sha. */
function integratedChain(): { code: string; review: string; merge: string } {
  const code = task('code', 'DONE');
  const review = task('review', 'DONE', [code]);
  const merge = task('merge', 'DONE', [review]);
  dbApi.setTaskMergedSha(merge, 'a'.repeat(40));
  return { code, review, merge };
}

/** Runs the real wake loop for `ms` and returns its log lines. */
async function runWake(ms: number, until?: () => boolean): Promise<string[]> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { lines.push(String(args[0])); log(...args); };
  const stop = startWake();
  try {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !(until?.() ?? false)) await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    stop();
    console.log = log;
  }
  return lines;
}

test('a return about a chain already integrated is recognised; a BLOCKED one and an open chain are not', () => {
  const chain = integratedChain();
  const row = (id: string) => dbApi.getMessage(id)!;
  const pass = returnMessage(chain.review, { done_comment: 'verdict: pass' });
  assert.equal(aboutIntegratedWork(row(pass)), true, 'the review pass after task_integrate');
  assert.equal(aboutIntegratedWork(row(returnMessage(chain.code, {}))), true, 'the code step two links above the merge');
  assert.equal(aboutIntegratedWork(row(returnMessage(chain.merge, { merged_commit_sha: 'a'.repeat(40) }))), false, 'the merge itself still reports');
  assert.equal(aboutIntegratedWork(row(returnMessage(chain.review, { task_status: 'BLOCKED' }))), false, 'a block always reaches the General');
  // Wrong variant: the merge still waits for the General.
  const open = task('code', 'DONE');
  const openReview = task('review', 'DONE', [open]);
  task('merge', 'PENDING', [openReview]);
  assert.equal(aboutIntegratedWork(row(returnMessage(openReview, { done_comment: 'verdict: pass' }))), false);
  // The "ready to integrate" recap of a merge task that already closed.
  const recap = dbApi.enqueueMessage({ id: randomUUID(), fromMission: finishedMission(null), fromAgent: 'orchestrator-wake', toAgent: PILOT,
    kind: 'notification', payload: JSON.stringify({ kind: 'wake_recap', wake_reason: 'merge_ready', title: 'Ready to integrate', body: '', task_id: chain.merge }) });
  assert.equal(aboutIntegratedWork(recap), true);
  for (const m of dbApi.listInbox(PILOT, { status: 'pending', limit: 200 })) dbApi.pickMessage(m.id);
});

test('the wake loop marks a return about integrated work read without a turn', { timeout: 20000 }, async () => {
  const chain = integratedChain();
  const id = returnMessage(chain.review, { done_comment: 'verdict: pass' });
  const lines = await runWake(8000, () => dbApi.getMessage(id)?.status !== 'pending');
  assert.equal(dbApi.getMessage(id)?.status, 'picked', 'kept on record, marked read');
  assert.ok(lines.some((l) => /about work already integrated — marked read, not delivered/.test(l)), lines.join('\n'));
  assert.equal(lines.some((l) => /delivered into mission|\[wake\] wake /.test(l)), false, 'no delivery, no wake mission');
});

test('an IN_PROGRESS return after the worker handed its result in is held, and the sweep line stays quiet', { timeout: 20000 }, async () => {
  const code = task('code', 'IN_PROGRESS');
  const mission = finishedMission(code);
  assert.ok(openLanding({ task_id: code, mission_id: mission, slot: 'w1', base_branch: 'main', base_sha: 'b'.repeat(40) }));
  assert.ok(submitResult(code, 'c'.repeat(40), mission)?.result_sha);
  const id = dbApi.enqueueMessage({ id: randomUUID(), fromMission: mission, fromAgent: WORKER, toAgent: PILOT, kind: 'notification',
    payload: JSON.stringify({ kind: 'mission_complete', mission_id: mission, status: 'terminated', end_reason: 'killed',
      task_id: code, task_title: 'code step', task_type: 'code', task_status: 'IN_PROGRESS' }) }).id;
  const lines = await runWake(1500);
  assert.equal(dbApi.getMessage(id)?.status, 'pending', 'held for the next digest');
  assert.ok(lines.some((l) => /require no decision — merged into the next digest/.test(l)), lines.join('\n'));
  assert.equal(lines.some((l) => /inbox\(es\) to drain/.test(l)), false, 'a held return alone is nothing to drain');
  assert.equal(lines.some((l) => /delivered into mission|\[wake\] wake /.test(l)), false);
  dbApi.pickMessage(id);
});

test('a held no-decision return past the hold is marked read, never forced into the General', { timeout: 20000 }, async () => {
  const doc = task('doc', 'DONE');
  const id = returnMessage(doc, { done_comment: 'notes written' });
  db.prepare('UPDATE agent_messages SET created_at = ? WHERE id = ?').run(Date.now() - 11 * 60_000, id);
  const lines = await runWake(8000, () => dbApi.getMessage(id)?.status !== 'pending');
  assert.equal(dbApi.getMessage(id)?.status, 'picked', 'kept on record, marked read');
  assert.ok(lines.some((l) => /held for 11 min need no decision — marked read, not delivered/.test(l)), lines.join('\n'));
  assert.equal(lines.some((l) => /forcing delivery|delivered into mission|\[wake\] wake /.test(l)), false);
});

test('T-5: a bare hand-in is recognised so the digest leaves it out; a killed worker without hand-in is not', () => {
  const code = task('code', 'IN_PROGRESS');
  const mission = finishedMission(code);
  assert.ok(openLanding({ task_id: code, mission_id: mission, slot: 'w2', base_branch: 'main', base_sha: 'b'.repeat(40) }));
  assert.ok(submitResult(code, 'd'.repeat(40), mission)?.result_sha);
  const payload = (taskId: string) => JSON.stringify({ kind: 'mission_complete', mission_id: mission, status: 'terminated', end_reason: 'killed',
    task_id: taskId, task_title: 'code step', task_type: 'code', task_status: 'IN_PROGRESS' });
  const bare = dbApi.enqueueMessage({ id: randomUUID(), fromMission: mission, fromAgent: WORKER, toAgent: PILOT, kind: 'notification', payload: payload(code) });
  assert.equal(isBareHandIn(bare), true);
  const lost = task('code', 'IN_PROGRESS');
  const crashed = dbApi.enqueueMessage({ id: randomUUID(), fromMission: finishedMission(lost), fromAgent: WORKER, toAgent: PILOT, kind: 'notification', payload: payload(lost) });
  assert.equal(isBareHandIn(crashed), false, 'no result handed in: the General must hear the kill');
  dbApi.pickMessage(bare.id);
  dbApi.pickMessage(crashed.id);
});
