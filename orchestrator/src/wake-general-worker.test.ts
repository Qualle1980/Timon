/**
 * The General is woken by its workers' state, not left waiting (Kreislauf test 2,
 * 04/12/2026, finding E3: "I wait, their answers come by themselves" while its
 * workers hung). Two signals had no path to it: a worker that stopped making
 * progress mid-turn, and a reviewed branch waiting for the General to integrate.
 * The worker's liveness is injected: no CLI runs here.
 */
import { createTestAccount } from '../tests/helpers/accounts.js';
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { dbApi, generalStore } = await import('./db.js');
const {
  noticeStalledGeneralWorkers, handleGeneralMergeReady, presentGeneralMerges,
  STALL_NOTICE_MS, MAX_STALL_NOTICES_PER_MISSION,
  handleTaskBlocked, evaluateGroupCompleteForTask, leadingMainMission, takeOverContext,
} = await import('./wake.js');
const { GENERAL_LANDING } = await import('./general-integrate.js');
const { noteStepEvent } = await import('./mission-progress.js');

/** No agent of these names exists: a wake flush never spawns a CLI. */
const GENERAL = 'gw-general';
const WORKER = 'gw-worker';
const owner = createTestAccount(dbApi, { email: 'general-wake@example.com', name: 'Owner', passwordHash: 'x', isSuperadmin: true });
generalStore.ensureInstance({ id: 'g-wake', ownerUserId: owner.id, agentName: GENERAL, now: Date.now() });

type Payload = { kind?: string; task_id?: string; wake_reason?: string; mission_id?: string; title?: string; body?: string };

function recaps(taskId: string, agent = GENERAL) {
  return dbApi.listInbox(agent, { limit: 500 })
    .map((m) => ({ row: m, p: JSON.parse(m.payload) as Payload }))
    .filter(({ p }) => p.kind === 'wake_recap' && p.task_id === taskId);
}

/** A General mission, created before it is linked: once linked, a task naming it
 *  as creator needs a plan step (P13 §2.1), which these tests do not exercise. */
function generalMission(): { id: string; link: () => void } {
  const id = randomUUID();
  dbApi.createMission(id, GENERAL, 'general conversation', undefined, owner.id);
  return { id, link: () => generalStore.linkGeneralMission({ generalId: 'g-wake', missionId: id, now: Date.now() }) };
}

/** A task delegated by `creator`, running in a live worker mission. */
function runningTask(creator: string, title: string): { taskId: string; missionId: string } {
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, title, WORKER, { type: 'code', creatorMissionId: creator, ownerUserId: owner.id });
  dbApi.createMission(missionId, WORKER, title, undefined, owner.id);
  dbApi.setMissionLineage(missionId, { parentAgent: GENERAL, parentMissionId: creator, taskId });
  dbApi.assignTaskMission(taskId, missionId);
  dbApi.updateTaskStatus(taskId, 'IN_PROGRESS');
  return { taskId, missionId };
}

const never = () => false;
const silentSince = (missionId: string, at: number, turnActive = true) =>
  (id: string) => (id === missionId ? { turnActive, lastActivityAt: at } : null);

test('a worker silent mid-turn wakes its General once, in its own mission, saying what to do (wrong: nothing ever told the General)', () => {
  const g = generalMission();
  const { taskId, missionId } = runningTask(g.id, 'stall: hangs on a test');
  g.link();
  const now = Date.now();
  const told = noticeStalledGeneralWorkers(now, silentSince(missionId, now - STALL_NOTICE_MS - 60_000), never);
  assert.equal(told, 1);
  const [recap] = recaps(taskId);
  assert.ok(recap, 'the General has a recap for the silent worker');
  assert.equal(recap.row.to_mission, g.id, 'delivered into the General mission that delegated the task');
  assert.equal(recap.p.wake_reason, 'stalled');
  assert.equal(recap.p.mission_id, missionId);
  assert.match(recap.p.body ?? '', /no progress for 11 min/);
  assert.match(recap.p.body ?? '', /What to do now/);
  assert.match(recap.p.body ?? '', /Do not wait for it to report back by itself/);
});

test('the same silence is told once, across sweeps and a restart (wrong: a wake every 30 s sweep)', () => {
  const g = generalMission();
  const { taskId, missionId } = runningTask(g.id, 'stall: told once');
  g.link();
  const silentAt = Date.now() - STALL_NOTICE_MS - 60_000;
  noticeStalledGeneralWorkers(Date.now(), silentSince(missionId, silentAt), never);
  // The next sweeps, and a daemon restart: the memory is the inbox row, nothing in memory.
  noticeStalledGeneralWorkers(Date.now() + 30_000, silentSince(missionId, silentAt), never);
  noticeStalledGeneralWorkers(Date.now() + 60_000, silentSince(missionId, silentAt), never);
  assert.equal(recaps(taskId).length, 1);
});

test('a worker that moves then goes silent again is told again, up to the cap (wrong: an endless hint loop)', () => {
  const g = generalMission();
  const { taskId, missionId } = runningTask(g.id, 'stall: relapses');
  g.link();
  const start = Date.now();
  for (let i = 0; i < MAX_STALL_NOTICES_PER_MISSION + 2; i++) {
    // It did something after the last recap, then nothing for longer than the threshold.
    // Each relapse has its own moment: two loop turns in the same millisecond would be one
    // silence, told once, and the test would depend on the machine's speed.
    const movedAt = start + (i + 1) * (STALL_NOTICE_MS + 120_000);
    noticeStalledGeneralWorkers(movedAt + STALL_NOTICE_MS + 60_000, silentSince(missionId, movedAt), never);
  }
  assert.equal(recaps(taskId).length, MAX_STALL_NOTICES_PER_MISSION);
});

test('what is not a stall reaches nobody (wrong: the watchdog cries wolf)', () => {
  const g = generalMission();
  const working = runningTask(g.id, 'stall: still working');
  const idle = runningTask(g.id, 'stall: turn over');
  const permission = runningTask(g.id, 'stall: waits on a card');
  const dead = runningTask(g.id, 'stall: no process');
  g.link();
  const orchestrator = randomUUID();
  dbApi.createMission(orchestrator, GENERAL, 'ordinary orchestrator chat', undefined, owner.id);
  const notGeneral = runningTask(orchestrator, 'stall: not the General\'s');
  const now = Date.now();
  const old = now - STALL_NOTICE_MS - 60_000;
  const liveness = (id: string) => {
    if (id === working.missionId) return { turnActive: true, lastActivityAt: now - 60_000 };
    if (id === idle.missionId) return { turnActive: false, lastActivityAt: old };
    if (id === permission.missionId || id === notGeneral.missionId) return { turnActive: true, lastActivityAt: old };
    return null; // `dead`: its death goes through the interruption path
  };
  noticeStalledGeneralWorkers(now, liveness, (id) => id === permission.missionId);
  for (const t of [working, idle, permission, dead, notGeneral]) assert.equal(recaps(t.taskId).length, 0, t.taskId);
});

/** Phase 4.2 with a fake clock: the threshold is the setting's (10 min), the clock is `now`. */
test('a worker silent 9 min is not reported; at 10 min the General is woken exactly once (wrong: too early, or a wake per sweep)', () => {
  const g = generalMission();
  const { taskId, missionId } = runningTask(g.id, 'stall: fake clock');
  g.link();
  const lastSign = Date.now();
  const live = silentSince(missionId, lastSign);
  assert.equal(noticeStalledGeneralWorkers(lastSign + 9 * 60_000, live, never, STALL_NOTICE_MS), 0);
  assert.equal(noticeStalledGeneralWorkers(lastSign + 9 * 60_000 + 59_000, live, never, STALL_NOTICE_MS), 0);
  assert.equal(recaps(taskId).length, 0, 'nothing before the limit');
  assert.equal(noticeStalledGeneralWorkers(lastSign + 10 * 60_000, live, never, STALL_NOTICE_MS), 1);
  // The following minutes of the same silence: still one.
  for (let m = 11; m <= 20; m++) noticeStalledGeneralWorkers(lastSign + m * 60_000, live, never, STALL_NOTICE_MS);
  const told = recaps(taskId);
  assert.equal(told.length, 1);
  assert.match(told[0]!.p.body ?? '', /no progress for 10 min/);
  assert.match(told[0]!.p.body ?? '', new RegExp(`Silent since: ${new Date(lastSign).toISOString()}`));
  assert.match(told[0]!.p.body ?? '', /stall: fake clock/, 'names the task');
  assert.match(told[0]!.p.body ?? '', new RegExp(WORKER), 'names the worker');
});

test('activity ends the silence; a new silence wakes the General once more (wrong: never again, or at once)', () => {
  const g = generalMission();
  const { taskId, missionId } = runningTask(g.id, 'stall: second silence');
  g.link();
  // The fake clock runs ahead of the real one: recaps are matched on the silence they told.
  const t0 = Date.now() + 60 * 60_000;
  noticeStalledGeneralWorkers(t0 + 10 * 60_000, silentSince(missionId, t0), never, STALL_NOTICE_MS);
  assert.equal(recaps(taskId).length, 1);
  // It moved: a sign of life after the recap, then only 5 min of quiet.
  const moved = t0 + 12 * 60_000;
  assert.equal(noticeStalledGeneralWorkers(moved + 5 * 60_000, silentSince(missionId, moved), never, STALL_NOTICE_MS), 0);
  // Silent again for the limit: one more wake, and only one.
  assert.equal(noticeStalledGeneralWorkers(moved + 10 * 60_000, silentSince(missionId, moved), never, STALL_NOTICE_MS), 1);
  noticeStalledGeneralWorkers(moved + 11 * 60_000, silentSince(missionId, moved), never, STALL_NOTICE_MS);
  assert.equal(recaps(taskId).length, 2);
});

test('the General itself and an inbox wake-up are never reported, and a limit of 0 turns it off (wrong: the General woken about itself)', () => {
  const g = generalMission();
  // A task the General created whose mission is the General's own conversation.
  const ownTaskId = randomUUID();
  dbApi.createTask(ownTaskId, 'stall: General itself', GENERAL, { type: 'code', creatorMissionId: g.id, ownerUserId: owner.id });
  dbApi.assignTaskMission(ownTaskId, g.id);
  dbApi.updateTaskStatus(ownTaskId, 'IN_PROGRESS');
  // A task running in a mission the wake loop started.
  const wakeTaskId = randomUUID();
  const wakeMissionId = randomUUID();
  dbApi.createTask(wakeTaskId, 'stall: wake mission', WORKER, { type: 'code', creatorMissionId: g.id, ownerUserId: owner.id });
  dbApi.createMission(wakeMissionId, WORKER, 'inbox wake', { channel: 'wake', meta: { parent_agent: WORKER } }, owner.id);
  dbApi.setMissionLineage(wakeMissionId, { taskId: wakeTaskId });
  dbApi.assignTaskMission(wakeTaskId, wakeMissionId);
  dbApi.updateTaskStatus(wakeTaskId, 'IN_PROGRESS');
  const plain = runningTask(g.id, 'stall: reported');
  const off = runningTask(g.id, 'stall: off');
  g.link();
  const t0 = Date.now() - 60 * 60_000;
  const allSilent = (_id: string) => ({ turnActive: true, lastActivityAt: t0 });
  assert.equal(noticeStalledGeneralWorkers(Date.now(), allSilent, never, 0), 0);
  assert.equal(recaps(off.taskId).length, 0, 'limit 0 = off');
  noticeStalledGeneralWorkers(Date.now(), allSilent, never, STALL_NOTICE_MS);
  assert.equal(recaps(ownTaskId).length, 0, 'the General is not a worker');
  assert.equal(recaps(wakeTaskId).length, 0, 'an inbox wake-up is not a worker');
  assert.equal(recaps(plain.taskId).length, 1, 'a real worker in the same sweep is reported');
});

/** The worker writes its step list, as `processEvent` stores and notes it. */
function stepList(missionId: string, statuses: string[]): void {
  const payload = {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: randomUUID(), name: 'TodoWrite', input: {
      todos: statuses.map((status, i) => ({ content: `step ${i + 1}`, status, activeForm: `step ${i + 1}` })),
    } }] },
  };
  dbApi.insertEvent(missionId, 'assistant', payload);
  noteStepEvent(missionId, 'assistant', payload);
}

test('the silent-worker notice names where the worker stands by its step list, and says nothing of one it never kept (phase 5.2)', () => {
  const g = generalMission();
  const listed = runningTask(g.id, 'stall: with a step list');
  const bare = runningTask(g.id, 'stall: without a step list');
  g.link();
  stepList(listed.missionId, ['completed', 'completed', 'in_progress', 'pending', 'pending', 'pending', 'pending']);
  const now = Date.now();
  const silent = (id: string) => (id === listed.missionId || id === bare.missionId
    ? { turnActive: true, lastActivityAt: now - STALL_NOTICE_MS - 60_000 } : null);
  assert.equal(noticeStalledGeneralWorkers(now, silent, never), 2, 'one notice each, no extra wake');
  assert.match(recaps(listed.taskId)[0]?.p.body ?? '', /Its step list: 2\/7 done, current step: step 3\./);
  assert.doesNotMatch(recaps(bare.taskId)[0]?.p.body ?? '', /Its step list/);
});

test('a blocked task tells the General how far its worker got by its step list (phase 5.2)', () => {
  const g = generalMission();
  const { taskId, missionId } = runningTask(g.id, 'blocked: half way');
  g.link();
  stepList(missionId, ['completed', 'in_progress', 'pending']);
  dbApi.updateTaskStatus(taskId, 'BLOCKED', { blockedReason: 'tests fail' });
  handleTaskBlocked(taskId, 'tests fail');
  const [recap] = blockedRecaps(taskId);
  assert.ok(recap, 'the General has the blocked recap');
  assert.match(recap.p.body ?? '', /Its step list: 1\/3 done, current step: step 2\./);
});

/** A review that passed and the merge task it left for the General. */
function generalMerge(creator: string, opts: { landing?: string | null } = {}): { mergeId: string; reviewId: string; rootId: string } {
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'retry with backoff', WORKER, { type: 'code', creatorMissionId: creator, ownerUserId: owner.id });
  dbApi.setTaskBranch(rootId, 'timon/task/retry');
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review — retry with backoff', 'gw-reviewer', {
    type: 'review', creatorMissionId: creator, ownerUserId: owner.id, parentTaskId: rootId,
  });
  const mergeId = randomUUID();
  dbApi.createTask(mergeId, 'merge — retry with backoff', GENERAL, {
    type: 'merge', deps: [reviewId], creatorMissionId: creator, ownerUserId: owner.id, parentTaskId: reviewId,
    ...(opts.landing === undefined ? { landing: GENERAL_LANDING } : opts.landing ? { landing: opts.landing } : {}),
  });
  return { mergeId, reviewId, rootId };
}

test('a merge waiting for the General wakes it with the command to run (wrong: only the person was notified)', () => {
  const g = generalMission();
  const { mergeId } = generalMerge(g.id);
  g.link();
  assert.equal(handleGeneralMergeReady(mergeId), true);
  const [recap] = recaps(mergeId);
  assert.ok(recap);
  assert.equal(recap.row.to_mission, g.id);
  assert.equal(recap.p.wake_reason, 'merge_ready');
  assert.match(recap.p.body ?? '', new RegExp(`task_integrate ${mergeId}`));
});

test('a merge is presented once, live and at boot, and again only if its recap expired unread (wrong: a double wake per restart)', () => {
  const general = generalMission();
  const g = generalMerge(general.id);
  general.link();
  assert.equal(handleGeneralMergeReady(g.mergeId), true);
  assert.equal(handleGeneralMergeReady(g.mergeId), false, 'the same task_created twice');
  presentGeneralMerges();
  presentGeneralMerges();
  assert.equal(recaps(g.mergeId).length, 1, 'two restarts must not repeat it');

  dbApi.expirePendingMessages(recaps(g.mergeId).map((r) => r.row.id));
  presentGeneralMerges();
  assert.equal(recaps(g.mergeId).filter((r) => r.row.status === 'pending').length, 1, 'the General never read the first one');
});

test('a merge task a merger agent runs is not the General\'s to integrate (wrong: every merge wakes the General)', () => {
  const g = generalMission();
  const { mergeId } = generalMerge(g.id, { landing: null });
  g.link();
  assert.equal(handleGeneralMergeReady(mergeId), false);
  assert.equal(recaps(mergeId).length, 0);
});

/** Live test F5 (04/12/2026): blocked and end-of-group recaps reached a fresh mission. */
function blockedRecaps(taskId: string, agent = GENERAL) {
  return recaps(taskId, agent).filter(({ p }) => (p.title ?? '').startsWith('Task blocked:'));
}

test('a blocked merge of the General goes into the General mission that leads it (wrong: live test F5, a fresh mission without the assignment)', () => {
  const g = generalMission();
  const { mergeId } = generalMerge(g.id);
  g.link();
  dbApi.updateTaskStatus(mergeId, 'BLOCKED', { blockedReason: 'conflict in script/cartLogic.js' });
  handleTaskBlocked(mergeId, 'conflict in script/cartLogic.js');
  const [recap] = blockedRecaps(mergeId);
  assert.ok(recap, 'the General has the blocked recap');
  assert.equal(recap.row.to_mission, g.id);
  assert.doesNotMatch(recap.p.body ?? '', /No conversation of yours/, 'its own conversation knows the job');
});

test('a blocked follow-up with no creator of its own climbs to the code task the General created (wrong: to_mission null for a review or merge)', () => {
  const g = generalMission();
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'applyCoupon', WORKER, { type: 'code', creatorMissionId: g.id, ownerUserId: owner.id });
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review — applyCoupon', 'gw-reviewer', { type: 'review', ownerUserId: owner.id, parentTaskId: rootId });
  const mergeId = randomUUID();
  dbApi.createTask(mergeId, 'merge — applyCoupon', GENERAL, { type: 'merge', deps: [reviewId], ownerUserId: owner.id, parentTaskId: reviewId });
  g.link();
  assert.equal(dbApi.getTask(mergeId)?.creator_mission_id ?? null, null);
  assert.equal(leadingMainMission(dbApi.getTask(mergeId)!)?.id, g.id);
  handleTaskBlocked(mergeId, 'conflict');
  assert.equal(blockedRecaps(mergeId)[0]?.row.to_mission, g.id);
});

test('with no leading General mission the recap carries the job: assignment, branches, what comes next (wrong: a fresh mission guesses)', () => {
  const orchestrator = randomUUID();
  dbApi.createMission(orchestrator, 'gw-orchestrator', 'ordinary orchestrator chat', undefined, owner.id);
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'applyCoupon', WORKER, {
    type: 'code', creatorMissionId: orchestrator, ownerUserId: owner.id, description: 'Add applyCoupon to script/cartLogic.js',
  });
  dbApi.setTaskBranch(rootId, `timon/task/${rootId}`);
  const mergeId = randomUUID();
  dbApi.createTask(mergeId, 'merge — applyCoupon', 'gw-merger', { type: 'merge', ownerUserId: owner.id, parentTaskId: rootId, baseBranch: 'main' });
  const merge = dbApi.getTask(mergeId)!;
  assert.equal(leadingMainMission(merge), null, 'an ordinary orchestrator is no General');
  const lines = takeOverContext(merge).join('\n');
  assert.match(lines, /Original assignment: applyCoupon/);
  assert.match(lines, /Description: Add applyCoupon to script\/cartLogic\.js/);
  assert.match(lines, new RegExp(`Task branch: \`timon/task/${rootId}\` → base \`main\``));
  assert.match(lines, /merge `main` into it and resolve the conflict/);
  assert.match(lines, /`origin\/main`/);
  assert.match(lines, /task_integrate/);
});

test('a group of the General\'s tasks reports its end into the General mission (wrong: live test F5, "Group complete" to a fresh mission)', () => {
  const g = generalMission();
  const groupId = randomUUID();
  const a = randomUUID();
  const b = randomUUID();
  dbApi.createTask(a, 'group: one', WORKER, { type: 'code', creatorMissionId: g.id, ownerUserId: owner.id, groupId });
  dbApi.createTask(b, 'group: two', WORKER, { type: 'code', creatorMissionId: g.id, ownerUserId: owner.id, groupId });
  g.link();
  dbApi.updateTaskStatus(a, 'DONE');
  dbApi.updateTaskStatus(b, 'BLOCKED', { blockedReason: 'tests fail' });
  evaluateGroupCompleteForTask(b);
  const group = dbApi.listInbox(GENERAL, { limit: 500 })
    .map((m) => ({ row: m, p: JSON.parse(m.payload) as Payload }))
    .filter(({ p }) => p.kind === 'wake_recap' && (p.body ?? '').includes(groupId));
  assert.equal(group.length, 1);
  assert.equal(group[0]!.row.to_mission, g.id);
  assert.doesNotMatch(group[0]!.p.body ?? '', /No conversation of yours/);
});
