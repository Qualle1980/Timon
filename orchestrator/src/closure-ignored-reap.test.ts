/**
 * TIM-0149: a task mission that ends a clean turn, ignores both closure
 * questions, then is reaped idle has finished its work. Its task closes
 * (verdict `unknown` for a review, which escalates) instead of being replayed
 * as a system death; every other death keeps the system-death path, a
 * `killed` that did not come from the idle reap included (manual kill, scope
 * stop, plugin kill, config reload).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-closure-ignored-test-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_REAP_IDLE_MS = '60000';
process.env.TIMON_REAP_ORPHAN_GRACE_MS = '60000';
process.env.TIMON_BACKGROUND_MODEL_CALLS = 'closure_question';

const { dbApi } = await import('./db.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'closure_question');
invalidateSettingsCache();
const { bus } = await import('./bus.js');
const { watchMissionComplete, reconcileOrphanedTasks } = await import('./dispatcher.js');
const { askUnclosedTaskMission, handleTurnStarted, reattachedTurnGuard } = await import('./wake.js');
const { parseReviewVerdict, runVerificationChain } = await import('./verification-loop.js');
const { killAgent, reapStaleMissions, upsertAgent } = await import('./agent.js');
const { stopScope } = await import('./scope-stop.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');
import type { Dialect } from './backends/types.js';

// A backend whose process ends with every turn: the reaper closes its idle
// autonomous missions from the row alone, no live process needed.
const oneShot: Dialect = {
  defaultCmd: 'true', persistentProcess: false, finishMissionOnExit: false,
  sessionResumable: false, sessionStore: 'global', permissionModel: 'none', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn() { throw new Error('never spawned here'); },
  writeUserInput() {},
  parseLine() { return []; },
  extractSessionId() { return null; },
};
registerDialect('closure-ignored-test', 'closure-ignored-one-shot', oneShot);
registerProfile('closure-ignored-test', {
  id: 'closure-ignored-one-shot', dialect: 'closure-ignored-one-shot', label: 'One shot', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});
registerProfile('closure-ignored-test', {
  id: 'closure-ignored-no-tools', dialect: 'closure-ignored-one-shot', label: 'No tools', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }], capabilities: { timonMcp: false },
});

const delivered = async (): Promise<string> => 'delivered';

function reviewMission(): { taskId: string; missionId: string } {
  const rootId = randomUUID();
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(rootId, 'feature', 'p.coder', { type: 'code' });
  dbApi.createTask(taskId, 'review feature', 'p.reviewer', { type: 'review' });
  dbApi.setTaskVerificationMeta(taskId, 1, rootId);
  dbApi.createMission(missionId, 'p.reviewer', 'review', { channel: 'dispatcher' });
  dbApi.setMissionLineage(missionId, { taskId });
  dbApi.assignTaskMission(taskId, missionId);
  dbApi.insertEvent(missionId, 'result', { type: 'result', subtype: 'success', is_error: false, result: 'Over.' });
  return { taskId, missionId };
}

/** Each call stands for a clean `turn_complete` with the task still open. */
async function cleanTurnsEnd(missionId: string, turns: number, send = delivered): Promise<void> {
  for (let i = 0; i < turns; i++) await askUnclosedTaskMission(missionId, send);
}

/** What the reaper's idle paths do: confirm the mark, then end the mission `killed`. */
function reapedIdle(missionId: string): void {
  dbApi.confirmClosureIgnoredReap(missionId);
  killedBy(missionId);
}

/** A `killed` end the reaper did not confirm: a config reload, a workflow cancel, a failed backend switch. */
function killedBy(missionId: string): void {
  const reason = dbApi.finishMission(missionId, 'terminated', 0, 'killed');
  bus.publish({ kind: 'mission_complete', missionId, status: 'terminated', exitCode: 0, reason });
}

/** Replayed as a system death: requeued, the death counted, never auto-closed. */
function assertSystemDeath(taskId: string): void {
  const task = dbApi.getTask(taskId);
  assert.notEqual(task?.status, 'DONE');
  assert.doesNotMatch(task?.done_comment ?? '', /auto-closed by the orchestrator/);
}

test('a clean turn after two ignored questions, then an idle reap: BLOCKED with its reason, no verdict', async () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = reviewMission();
    // Turn 1 ends → question 1; turn 2 ends → question 2; turn 3 ends: ignored.
    await cleanTurnsEnd(missionId, 3);
    assert.equal(dbApi.getMission(missionId)?.closure_ignored, 1);
    reapedIdle(missionId);
    const task = dbApi.getTask(taskId);
    // A review nobody gave a verdict on is not done work (P03.2).
    assert.equal(task?.status, 'BLOCKED');
    assert.match(task?.blocked_reason_code ?? '', /task_auto_close_no_evidence/);
    assert.equal(parseReviewVerdict(task?.done_comment ?? null).verdict, 'unknown');
    assert.equal(task?.requeue_count, 0);
    assert.equal(task?.interrupted_reason, null);
    if (task) await runVerificationChain(task);
    assert.equal(dbApi.listTasks().some((t) => t.type === 'merge' && t.verification_root_id === task?.verification_root_id), false);
  } finally { stop(); }
});

test('a turn started after the ignored questions: the reap stays a system death', async () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = reviewMission();
    await cleanTurnsEnd(missionId, 3);
    // A new turn began and never ended cleanly before the process was killed.
    handleTurnStarted(missionId);
    assert.equal(dbApi.getMission(missionId)?.closure_ignored, 0);
    reapedIdle(missionId);
    const task = dbApi.getTask(taskId);
    // Replayed as a system death: requeued, and the death counted.
    assert.equal(task?.status, 'PENDING');
    assert.equal(task?.requeue_count, 1);
  } finally { stop(); }
});

test('a turn cut short (hung) after the ignored questions stays a system death', async () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = reviewMission();
    await cleanTurnsEnd(missionId, 3);
    const reason = dbApi.finishMission(missionId, 'failed', 1, 'timeout');
    bus.publish({ kind: 'mission_complete', missionId, status: 'failed', exitCode: 1, reason });
    const task = dbApi.getTask(taskId);
    assert.equal(task?.status, 'PENDING');
    assert.equal(task?.requeue_count, 1);
  } finally { stop(); }
});

test('a single question asked: the idle reap is unchanged', async () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = reviewMission();
    await cleanTurnsEnd(missionId, 1);
    assert.equal(dbApi.getMission(missionId)?.closure_ignored, 0);
    reapedIdle(missionId);
    const task = dbApi.getTask(taskId);
    // Replayed as a system death: requeued, and the death counted.
    assert.equal(task?.status, 'PENDING');
    assert.equal(task?.requeue_count, 1);
  } finally { stop(); }
});

test('questions that never reached the agent were not ignored', async () => {
  const { missionId } = reviewMission();
  await cleanTurnsEnd(missionId, 3, async () => 'queued');
  assert.equal(dbApi.getMission(missionId)?.closure_ignored, 0);
});

test('reconciliation at boot reads the mark the same way', async () => {
  const { taskId, missionId } = reviewMission();
  await cleanTurnsEnd(missionId, 3);
  // The daemon stopped before the mission_complete event was handled.
  dbApi.confirmClosureIgnoredReap(missionId);
  dbApi.finishMission(missionId, 'terminated', 0, 'killed');
  await reconcileOrphanedTasks();
  const task = dbApi.getTask(taskId);
  assert.equal(task?.status, 'BLOCKED');
  assert.equal(parseReviewVerdict(task?.done_comment ?? null).verdict, 'unknown');
  assert.equal(task?.requeue_count, 0);
});

test('reconciliation at boot: a kill the reaper did not confirm stays a system death', async () => {
  const { taskId, missionId } = reviewMission();
  await cleanTurnsEnd(missionId, 3);
  dbApi.finishMission(missionId, 'terminated', 0, 'killed');
  await reconcileOrphanedTasks();
  assertSystemDeath(taskId);
});

test('the reaper itself: an idle one-shot task mission that ignored its questions closes its task', async () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = reviewMission();
    dbApi.setMissionLlmOverrides(missionId, 'closure-ignored-one-shot', 'witness');
    await cleanTurnsEnd(missionId, 3);
    const now = Date.now() + 10 * 60_000; // past the idle threshold and the orphan grace
    reapStaleMissions([], now);
    assert.equal(dbApi.getMission(missionId)?.status, 'terminated');
    assert.equal(dbApi.getMission(missionId)?.closure_ignored, 2, 'confirmed by the reap');
    assert.equal(dbApi.getTask(taskId)?.status, 'BLOCKED');
    assert.match(dbApi.getTask(taskId)?.blocked_reason_code ?? '', /task_auto_close_no_evidence/);
    assert.equal(dbApi.getTask(taskId)?.requeue_count, 0);
  } finally { stop(); }
});

test('a question the background gate refuses: the idle reap ends the task instead of running it again', async (t) => {
  const allow = (reasons: string): void => {
    process.env.TIMON_BACKGROUND_MODEL_CALLS = reasons;
    setSetting('TIMON_BACKGROUND_MODEL_CALLS', reasons);
    invalidateSettingsCache();
  };
  allow('');
  t.after(() => { allow('closure_question'); });
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = reviewMission();
    dbApi.setMissionLlmOverrides(missionId, 'closure-ignored-one-shot', 'witness');
    await cleanTurnsEnd(missionId, 1, async () => assert.fail('nothing is sent'));
    reapStaleMissions([], Date.now() + 10 * 60_000);
    const task = dbApi.getTask(taskId);
    assert.equal(task?.status, 'BLOCKED');
    assert.match(task?.blocked_reason_code ?? '', /task_auto_close_no_evidence/);
    assert.equal(task?.requeue_count, 0);

    // Nobody asked the agent: what looks like proof of work is not its word that it is
    // finished (it may wait for a command it left running), so nothing becomes DONE.
    t.mock.method(dbApi, 'countUiDocuments', () => ({ total: 1 }));
    const doc = reviewMission();
    dbApi.updateTask(doc.taskId, { type: 'doc' });
    await cleanTurnsEnd(doc.missionId, 1);
    reapedIdle(doc.missionId);
    assert.equal(dbApi.getTask(doc.taskId)?.status, 'BLOCKED');
    assert.match(dbApi.getTask(doc.taskId)?.blocked_reason_code ?? '', /"missing":"answer"/);

    // A backend without Timon tools can never close a task, but a reply nobody asked
    // about may be a wait for more: it is no report, whatever the type.
    const toolless = (type: 'doc' | 'research' | 'code') => {
      const m = reviewMission();
      dbApi.updateTask(m.taskId, { type });
      dbApi.setMissionLlmOverrides(m.missionId, 'closure-ignored-no-tools', 'witness');
      dbApi.insertEvent(m.missionId, 'assistant', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Report.' }] } });
      dbApi.insertEvent(m.missionId, 'result', { type: 'result', subtype: 'success', is_error: false, result: 'Report.' });
      return m;
    };
    t.mock.method(dbApi, 'countUiDocuments', () => ({ total: 0 }));
    for (const type of ['doc', 'research', 'code'] as const) {
      const m = toolless(type);
      await cleanTurnsEnd(m.missionId, 1);
      reapedIdle(m.missionId);
      assert.equal(dbApi.getTask(m.taskId)?.status, 'BLOCKED', type);
    }

    // A session that exits cleanly after the refusal was not asked either.
    const clean = toolless('code');
    await cleanTurnsEnd(clean.missionId, 1);
    assert.equal(dbApi.getMission(clean.missionId)?.closure_ignored, 3);
    dbApi.finishMission(clean.missionId, 'completed', 0);
    bus.publish({ kind: 'mission_complete', missionId: clean.missionId, status: 'completed', exitCode: 0, reason: null });
    assert.equal(dbApi.getTask(clean.taskId)?.status, 'BLOCKED');
    assert.match(dbApi.getTask(clean.taskId)?.blocked_reason_code ?? '', /"missing":"answer"/);

    // A turn that failed but may be answered is no clean end.
    const failed = reviewMission();
    dbApi.insertEvent(failed.missionId, 'result', { type: 'result', subtype: 'error', is_error: true, error: 'provider down' });
    await cleanTurnsEnd(failed.missionId, 1);
    reapedIdle(failed.missionId);
    assert.equal(dbApi.getTask(failed.taskId)?.status, 'PENDING');

    // A turn cut short is still a system death: nothing ended cleanly there.
    const cut = reviewMission();
    await cleanTurnsEnd(cut.missionId, 1);
    handleTurnStarted(cut.missionId);
    reapedIdle(cut.missionId);
    assert.equal(dbApi.getTask(cut.taskId)?.status, 'PENDING');
  } finally { stop(); }
});

test('a mission whose question was refused hands its task to a person when its process is lost, whoever notices', async (t) => {
  const allow = (reasons: string): void => {
    process.env.TIMON_BACKGROUND_MODEL_CALLS = reasons;
    setSetting('TIMON_BACKGROUND_MODEL_CALLS', reasons);
    invalidateSettingsCache();
  };
  allow('');
  t.after(() => { allow('closure_question'); });
  const { sweepZombieMissions } = await import('./agent.js');
  const refused = async () => {
    const m = reviewMission();
    await cleanTurnsEnd(m.missionId, 1);
    assert.equal(dbApi.getMission(m.missionId)?.closure_ignored, 3);
    return m;
  };
  const handedOver = (taskId: string, what: string): void => {
    const task = dbApi.getTask(taskId);
    assert.deepEqual([task?.status, task?.requeue_count], ['BLOCKED', 0], what);
    assert.match(task?.blocked_reason_code ?? '', /"missing":"answer"/, what);
  };
  const stop = watchMissionComplete();
  try {
    const orphan = await refused();
    dbApi.setMissionLlmOverrides(orphan.missionId, 'claude', 'witness');
    reapStaleMissions([], Date.now() + 10 * 60_000);
    handedOver(orphan.taskId, 'the reaper');

    const swept = await refused();
    const cut = await refused();
    handleTurnStarted(cut.missionId);
    sweepZombieMissions();
    handedOver(swept.taskId, 'the boot sweep');
    assert.equal(dbApi.getTask(cut.taskId)?.status, 'PENDING', 'control: a turn cut short is a system death');

    const killed = await refused();
    killedBy(killed.missionId);
    assert.equal(dbApi.getTask(killed.taskId)?.status, 'PENDING', 'control: a config reload stays one');
  } finally { stop(); }

  // The daemon stopped between the mark and the task.
  const half = await refused();
  dbApi.confirmClosureIgnoredReap(half.missionId);
  dbApi.finishMission(half.missionId, 'failed', -1, 'crash');
  await reconcileOrphanedTasks();
  handedOver(half.taskId, 'a confirmation cut short');

  const missed = await refused();
  sweepZombieMissions();
  await reconcileOrphanedTasks();
  handedOver(missed.taskId, 'the reconcile, when the event was lost');
});

test('a withdrawn closure retry marks only a mission whose question is still its latest input', async (t) => {
  const allow = (reasons: string): void => {
    process.env.TIMON_BACKGROUND_MODEL_CALLS = reasons;
    setSetting('TIMON_BACKGROUND_MODEL_CALLS', reasons);
    invalidateSettingsCache();
  };
  t.after(() => { allow('closure_question'); });
  const stop = watchMissionComplete();
  try {
    for (const followUp of [false, true]) {
      allow('closure_question');
      const { taskId, missionId } = reviewMission();
      let guard: import('./background-model-calls.js').BeforeLaunch | undefined;
      const input = (content: unknown, origin?: object): void => {
        dbApi.insertEvent(missionId, 'user', { type: 'user', message: { role: 'user', content }, origin });
      };
      assert.equal(await askUnclosedTaskMission(missionId, async (_id, question, beforeLaunch) => {
        guard = beforeLaunch;
        guard();
        input(question, { kind: 'system', from: 'orchestrator' });
        return 'delivered';
      }), true);
      input('Automatic retry.', { kind: 'system', turn_retry: 1 });
      input([{ type: 'tool_result', tool_use_id: 'tool', content: 'ok' }]);
      const reattached = reattachedTurnGuard(missionId);
      if (followUp) input('A follow-up.');
      dbApi.insertEvent(missionId, 'result', {
        type: 'result', subtype: 'error', is_error: true, error: 'Connection error.', timon_retry: { attempt: 2 },
      });
      if (followUp) handleTurnStarted(missionId);
      allow('');
      assert.throws(() => guard!({ checkOnly: true }), /no longer allowed/);
      assert.equal(dbApi.getMission(missionId)?.closure_ignored, followUp ? 0 : 3);
      if (followUp) {
        assert.throws(() => reattached!({ checkOnly: true }), /no longer allowed/);
        assert.equal(dbApi.getMission(missionId)?.closure_ignored, 0);
      }

      const reason = dbApi.finishMission(missionId, 'failed', 1, 'crash');
      bus.publish({ kind: 'mission_complete', missionId, status: 'failed', exitCode: 1, reason });
      const task = dbApi.getTask(taskId);
      assert.deepEqual([task?.status, task?.requeue_count], followUp ? ['PENDING', 1] : ['BLOCKED', 0]);
    }
  } finally { stop(); }
});

test('a manual kill (DELETE /api/missions/:id, a plugin missions.kill) is user_stop, never a system death', async () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = reviewMission();
    await cleanTurnsEnd(missionId, 3);
    assert.equal(killAgent(missionId, { source: 'DELETE /api/missions/:id', reason: 'user_stop' }), 'closed');
    assert.equal(dbApi.getMission(missionId)?.interrupted_reason, 'user_stop');
    assert.equal(dbApi.getMission(missionId)?.closure_ignored, 1, 'never confirmed');
    assert.equal(dbApi.getTask(taskId)?.interrupted_reason, 'user_stop');
    assert.equal(dbApi.getTask(taskId)?.status, 'BLOCKED');
    assert.equal(dbApi.getTask(taskId)?.requeue_count, 0);
  } finally { stop(); }
});

test('a scope stop is user_stop, never a system death', async () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = reviewMission();
    await cleanTurnsEnd(missionId, 3);
    upsertAgent({
      name: 'p.reviewer', system_prompt: 'witness',
      config: { backend: 'claude', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
    });
    const report = stopScope({ agent: 'p.reviewer' }, { owner: undefined, by: 'test' });
    assert.ok(report.missions.some((m) => m.id === missionId));
    assert.equal(dbApi.getMission(missionId)?.interrupted_reason, 'user_stop');
    // The stop blocks the task itself, before the kill: the person's verdict stands.
    assert.equal(dbApi.getTask(taskId)?.status, 'BLOCKED');
    assert.match(dbApi.getTask(taskId)?.blocked_reason ?? '', /Stopped by test/);
    assert.equal(dbApi.getTask(taskId)?.requeue_count ?? 0, 0);
  } finally { stop(); }
});

test('a config reload or any other unconfirmed kill stays a system death', async () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = reviewMission();
    await cleanTurnsEnd(missionId, 3);
    killedBy(missionId);
    const task = dbApi.getTask(taskId);
    assert.equal(task?.status, 'PENDING');
    assert.equal(task?.requeue_count, 1);
  } finally { stop(); }
});

test('the resource guard (an OOM kill ends `crash`) stays a system death, even after a confirmed reap', async () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = reviewMission();
    await cleanTurnsEnd(missionId, 3);
    dbApi.confirmClosureIgnoredReap(missionId);
    const reason = dbApi.finishMission(missionId, 'failed', 137, 'crash');
    bus.publish({ kind: 'mission_complete', missionId, status: 'failed', exitCode: 137, reason });
    assertSystemDeath(taskId);
  } finally { stop(); }
});

test('a new turn clears a confirmed mark too', async () => {
  const { missionId } = reviewMission();
  await cleanTurnsEnd(missionId, 3);
  dbApi.confirmClosureIgnoredReap(missionId);
  handleTurnStarted(missionId);
  assert.equal(dbApi.getMission(missionId)?.closure_ignored, 0);
});
