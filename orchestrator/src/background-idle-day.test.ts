/**
 * P09: an idle day with work waiting for every background feature. Nothing may
 * launch a provider unless its reason is allowed, and each reason, allowed
 * alone, launches its own calls and no others. The guard is never mocked: the
 * same drive with every reason allowed is the control that the work is real.
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import '../tests/helpers/claude-provider.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_SUMMARY_TIMEOUT_MS = '2000';

const { getHost } = await import('./host/index.js');
const host = getHost();
let launches = 0;
// Locked for the whole file and never put back: no provider CLI can start here.
host.spawn = (() => {
  launches += 1;
  const child = new EventEmitter();
  Object.assign(child, {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: () => true,
  });
  setImmediate(() => {
    Object.assign(child, { exitCode: 1 });
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
  });
  return child;
}) as unknown as typeof host.spawn;

const { BACKGROUND_MODEL_REASONS, backgroundCallDay, listBackgroundModelCallCounts } = await import('./background-model-calls.js');
type Reason = (typeof BACKGROUND_MODEL_REASONS)[number];
const { setSetting, invalidateSettingsCache } = await import('./settings.js');
const { dbApi, db } = await import('./db.js');
const { bus } = await import('./bus.js');
const { backendNames, getBackend } = await import('./backends/index.js');
const { clearBackendCooldown } = await import('./backend-fallback.js');
const { resetBreakers } = await import('./backend-breaker.js');
const { agentDir } = await import('./paths.js');
const { upsertAgent } = await import('./agent.js');
const { startDreamer } = await import('./dreaming.js');
const { startProjectScorer } = await import('./memory-score.js');
const { startMemorySynthesizer } = await import('./memory-synthesize.js');
const { startMemoryCapture } = await import('./memory-capture.js');
const { startLibrarian } = await import('./librarian.js');
const { startMissionTitles } = await import('./mission-titles.js');
const { askUnclosedTaskMission } = await import('./wake.js');
const { watchLessons } = await import('./lessons.js');
const { judgeFinishedJobs } = await import('./evaluation.js');
const { runEveningNews, NEWS_LAST_LOOK_KEY } = await import('./upstream-news.js');
const { recordRulesShown } = await import('./lesson-patterns.js');
const { scoreNewJobs } = await import('./plugins-bundled/jobs/match.js');
const { addJob } = await import('./plugins-bundled/jobs/store.js');
const { defaultProfile } = await import('./plugins-bundled/jobs/types.js');
const { triageNewMail } = await import('./plugins-bundled/mail/triage.js');
const { addMail } = await import('./plugins-bundled/mail/store.js');
const JOB_OWNER = dbApi.createUser({ email: 'idle@example.com', name: 'Idle', passwordHash: 'x', source: 'test' }).id;

const IDLE_VAULT = mkdtempSync(join(tmpdir(), 'timon-idle-vault-'));
const configure = (values: Record<string, string>): void => {
  for (const [key, value] of Object.entries(values)) setSetting(key, value);
  invalidateSettingsCache();
};
configure({
  TIMON_DREAM_ENABLED: '1', TIMON_SCORE_ENABLED: '1', TIMON_MEMORY_SYNTH_ENABLED: '1', TIMON_FACT_CAPTURE_ENABLED: '1',
  TIMON_DREAM_SPACING_MS: '0', TIMON_SCORE_SPACING_MS: '0', TIMON_MEMORY_SYNTH_SPACING_MS: '0',
  TIMON_DREAM_HOUR: '0', TIMON_DREAM_WINDOW_H: '24', TIMON_SCORE_HOUR: '0', TIMON_SCORE_WINDOW_H: '24',
  TIMON_MEMORY_SYNTH_HOUR: '0', TIMON_MEMORY_SYNTH_WINDOW_H: '24', TIMON_MEMORY_SYNTH_MIN_FACTS: '1',
  TIMON_DREAM_MIN_PRIORITY: '0', TIMON_DREAM_OPP_MAX: '1', TIMON_MISSION_TITLE_MODEL: 'claude:haiku',
  // A lesson candidate needs a vault to be stored in, and a vault never sits inside the home.
  TIMON_LESSONS_ENABLED: '1', TIMON_VAULT_PATH: IDLE_VAULT,
});
for (const name of ['idle.chat', 'idle.worker', 'TIMON.librarian']) {
  upsertAgent({
    name, system_prompt: 'Test agent.',
    config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
}

/** Forgets the launches that failed before: they trip the circuit breaker, which would refuse the next one first. */
function freshProviders(): void {
  resetBreakers();
  for (const name of backendNames()) clearBackendCooldown(name);
}

/** Work waiting for every feature: what each of them would launch a model for. */
function seed(): { chat: string; taskMission: string; failingTask: string } {
  dbApi.upsertProject('idle-project', { kind: 'product', status: 'active', speech: 'ship it' });
  db.prepare(`UPDATE projects SET score_updated_at = NULL, revenue_potential = 90, progress = 50 WHERE slug = 'idle-project'`).run();
  // The opportunity hunt starts from the objectives and the ideas folder: with neither it asks nothing.
  const ideas = join(IDLE_VAULT, 'wiki', 'idees');
  mkdirSync(ideas, { recursive: true });
  writeFileSync(join(ideas, 'an-idea.md'), 'A small tool for tidy invoices.\n');
  db.prepare('DELETE FROM learnings').run();
  dbApi.insertLearning({ project: 'idle-project', kind: 'decision', text: `A fact ${randomUUID()}.` });
  const chat = randomUUID();
  dbApi.createMission(chat, 'idle.chat', 'Please plan the next release.');
  dbApi.insertEvent(chat, 'user', { type: 'user', message: { role: 'user', content: 'Please plan the next release.' } });
  const taskMission = randomUUID();
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'an open task', 'idle.worker', { type: 'code' });
  dbApi.createMission(taskMission, 'idle.worker', 'work', { channel: 'dispatcher' });
  dbApi.setMissionLineage(taskMission, { taskId });
  dbApi.assignTaskMission(taskId, taskMission);
  // A task about to fail: its lesson candidate. Yesterday's rows would count against the daily cap.
  db.prepare('DELETE FROM lesson_candidates').run();
  const failingTask = randomUUID();
  const failingMission = randomUUID();
  dbApi.createTask(failingTask, 'a task that fails', 'idle.worker', { type: 'code' });
  dbApi.createMission(failingMission, 'idle.worker', 'work', { channel: 'dispatcher' });
  dbApi.setMissionLineage(failingMission, { taskId: failingTask });
  dbApi.assignTaskMission(failingTask, failingMission);
  // A finished job that was shown a rule: the evaluator's opinion on it.
  db.prepare('DELETE FROM evaluation_judgements').run();
  const finishedTask = randomUUID();
  dbApi.createTask(finishedTask, 'a finished task', 'idle.worker', { type: 'code' });
  dbApi.updateTaskStatus(finishedTask, 'DONE', { doneComment: 'done' });
  // The merge step the daemon recorded is the job's evidence: a job with none is not sent to a model.
  const mergeTask = randomUUID();
  dbApi.createTask(mergeTask, 'merge a finished task', 'idle.worker', { type: 'merge', deps: [finishedTask], parentTaskId: finishedTask });
  db.prepare(`UPDATE tasks SET status = 'DONE', merged_commit_sha = 'abc123' WHERE id = ?`).run(mergeTask);
  recordRulesShown(finishedTask, ['a-rule']);
  return { chat, taskMission, failingTask };
}

async function settle(): Promise<void> {
  // The passes chain awaits of their own (spacing, launch, exit): wait until the
  // launches stand still.
  let before = -1;
  while (before !== launches) {
    before = launches;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

type Counted = Record<string, { calls: number; refused: number }>;
function counted(): Counted {
  const days = new Set([backgroundCallDay(), backgroundCallDay(Date.now() - 60_000)]);
  const out: Counted = {};
  for (const day of days) {
    for (const row of listBackgroundModelCallCounts(day)) {
      const sum = (out[row.reason] ??= { calls: 0, refused: 0 });
      sum.calls += row.made + row.unknown;
      sum.refused += row.refused;
    }
  }
  return out;
}

/** 24 h, every timer fired each half hour, with the events of a finished chat. */
async function idleDay(allowed: readonly Reason[]): Promise<{ launches: number; questions: number; reasons: Counted }> {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: allowed.join(',') });
  db.prepare('DELETE FROM background_model_call_counts').run();
  const { chat, taskMission, failingTask } = seed();
  const before = launches;
  let questions = 0;
  let nowMs = Date.parse('2026-06-01T00:30:00.000Z');
  const ticks: Array<() => void> = [];
  const clock = {
    now: () => new Date(nowMs),
    setInterval: (fn: () => void) => { ticks.push(fn); return 0 as unknown as ReturnType<typeof setInterval>; },
    clearInterval: () => { /* nothing runs on a real timer */ },
  };
  const stops = [
    startDreamer(clock), startProjectScorer(clock), startMemorySynthesizer(clock),
    startMemoryCapture(), startLibrarian(), startMissionTitles().stop, watchLessons(),
  ];
  try {
    assert.equal(ticks.length, 3, 'the three nightly jobs run on the fake clock');
    // The first turn of the chat ends: its title.
    bus.publish({ kind: 'turn_complete', missionId: chat });
    await settle();
    // Long enough for a lesson and a post-mortem.
    for (let i = 0; i < 6; i += 1) dbApi.insertEvent(chat, 'user', { type: 'user', message: { role: 'user', content: `Next step ${i}.` } });
    dbApi.finishMission(chat, 'completed', 0);
    bus.publish({ kind: 'mission_complete', missionId: chat, status: 'completed', exitCode: 0, reason: null });
    await askUnclosedTaskMission(taskMission, async () => { questions += 1; return 'delivered'; });
    // A task ends on a real error (a spent turn budget is never replayed): its lesson.
    dbApi.setTaskInterrupted(failingTask, 'turn_budget', 'the build never finished');
    // The last step of the evaluator's sweep.
    await judgeFinishedJobs();
    // The job search found a new advert: its points.
    const found = Date.now();
    addJob(JOB_OWNER, {
      source: 'himalayas', sourceId: randomUUID(), title: 'AI Engineer', company: 'Example', location: '', countries: [], remoteHint: 'all',
      workTime: 'full', url: 'https://example.com/job', text: 'You build things with agents.', postedAt: found, expiresAt: null,
    }, 'full', found);
    await scoreNewJobs(JOB_OWNER, { ...defaultProfile(), about: 'I build software with agents.' }, { stopped: () => false, now: () => found });
    // A new mail line waits for its importance.
    addMail(JOB_OWNER, 'gmail', { id: randomUUID(), from: 'a@example.org', subject: 'Hello', at: found, bulk: false, snippet: 'Hi' }, found);
    await triageNewMail(JOB_OWNER, { stopped: () => false });
    // The evening's look at the release notes of a watched repository: one new release, no network.
    dbApi.deleteSetting(NEWS_LAST_LOOK_KEY);
    await runEveningNews({
      stopped: () => false,
      now: () => nowMs,
      watch: () => ['ai-timon/timon'],
      readReleases: async () => ({
        releases: [{ tag: 'v9.9.9', name: 'v9.9.9', publishedAt: '2026-05-31T00:00:00.000Z', url: 'https://github.com/ai-timon/timon/releases/tag/v9.9.9', notes: 'Adds a way to resume a plan.' }],
      }),
    });
    for (let step = 0; step < 48; step += 1) {
      nowMs += 30 * 60_000;
      for (const tick of ticks) tick();
    }
    await settle();
    // The opportunity comes last in a dream pass, after one process per project: on a slow machine
    // the launches stand still for longer than `settle` waits before it starts.
    const giveUp = Date.now() + 20_000;
    while (allowed.includes('dream_opportunity') && !counted().dream_opportunity && Date.now() < giveUp) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await settle();
  } finally {
    for (const stop of stops) stop();
  }
  return { launches: launches - before, questions, reasons: counted() };
}

/** What a reason launches: the closure question goes to a live agent, not to a spawn. */
const callsOf = (day: Awaited<ReturnType<typeof idleDay>>, reason: Reason): number => day.reasons[reason]?.calls ?? 0;

test('control: with every reason allowed, every feature calls a model', async () => {
  const day = await idleDay(BACKGROUND_MODEL_REASONS);
  for (const reason of BACKGROUND_MODEL_REASONS) assert.ok(callsOf(day, reason) > 0, `${reason} made no call: ${JSON.stringify(day.reasons)}`);
  assert.ok(day.launches > 0);
});

test('by default an idle day makes no call at all, and every refusal is counted', async () => {
  const day = await idleDay([]);
  assert.equal(day.launches, 0);
  assert.equal(day.questions, 0);
  for (const reason of BACKGROUND_MODEL_REASONS) {
    assert.equal(callsOf(day, reason), 0, reason);
    assert.ok((day.reasons[reason]?.refused ?? 0) > 0, `${reason} was never asked for`);
  }
});

for (const allowed of BACKGROUND_MODEL_REASONS) {
  test(`${allowed}, allowed alone, makes its own calls and no others`, async () => {
    const day = await idleDay([allowed]);
    assert.ok(callsOf(day, allowed) > 0);
    for (const other of BACKGROUND_MODEL_REASONS) if (other !== allowed) assert.equal(callsOf(day, other), 0, other);
    if (allowed === 'closure_question') assert.equal(day.launches, 0);
    else assert.equal(day.questions, 0);
  });
}

test('a setting withdrawn during a pass stops its next call', async () => {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: 'project_score' });
  db.prepare('DELETE FROM background_model_call_counts').run();
  for (const slug of ['idle-a', 'idle-b', 'idle-c']) {
    dbApi.upsertProject(slug, { kind: 'product', status: 'active', speech: 'ship it' });
    db.prepare('UPDATE projects SET score_updated_at = NULL WHERE slug = ?').run(slug);
  }
  const spawn = host.spawn;
  const before = launches;
  host.spawn = ((...args: Parameters<typeof spawn>) => {
    configure({ TIMON_BACKGROUND_MODEL_CALLS: '' });
    return spawn(...args);
  }) as typeof spawn;
  try {
    const { runScoringPass } = await import('./memory-score.js');
    await runScoringPass(true, { requestedBy: 'background' });
  } finally { host.spawn = spawn; }
  assert.equal(launches - before, 1);
  assert.equal(counted().project_score?.calls, 1, 'a failed call is counted, as unknown');
});

/** One scoring call on a model the provider does not know; its outcome, and what was counted. */
async function unknownModelScore(hooks: { duringRetrySetup?: () => void; secondAnswers?: boolean }): Promise<{ launches: number; made: number; unknown: number; refused: number }> {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: 'project_score', TIMON_SCORE_MODEL: 'claude:no-such-model' });
  db.prepare('DELETE FROM background_model_call_counts').run();
  db.prepare("UPDATE projects SET status = 'archived' WHERE slug <> 'idle-project'").run();
  dbApi.upsertProject('idle-project', { kind: 'product', status: 'active', speech: 'ship it' });
  const spawn = host.spawn;
  const backend = getBackend('claude');
  const buildSpawn = backend.buildSpawn;
  const before = launches;
  let builds = 0;
  backend.buildSpawn = async (opts) => {
    builds += 1;
    const spec = await buildSpawn.call(backend, opts);
    // The retry is being set up: past every check made before the launch.
    if (builds === 2) hooks.duringRetrySetup?.();
    return spec;
  };
  host.spawn = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    const answers = hooks.secondAnswers && launches - before === 2;
    process.nextTick(() => {
      if (!answers) { (child.stderr as PassThrough).emit('data', Buffer.from('unrecognized_model: no-such-model')); return; }
      const line = (o: unknown): void => { (child.stdout as PassThrough).emit('data', `${JSON.stringify(o)}\n`); };
      line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '{"revenue_potential":10,"progress":10}' }] } });
      line({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
    });
    return child;
  }) as typeof spawn;
  try {
    const { runScoringPass } = await import('./memory-score.js');
    await runScoringPass(true, { requestedBy: 'background' });
  } finally {
    host.spawn = spawn;
    backend.buildSpawn = buildSpawn;
    configure({ TIMON_SCORE_MODEL: '' });
  }
  const row = listBackgroundModelCallCounts(backgroundCallDay()).find((r) => r.reason === 'project_score');
  return { launches: launches - before, made: row?.made ?? 0, unknown: row?.unknown ?? 0, refused: row?.refused ?? 0 };
}

test('a retry on another model is a second launch, counted as one', async () => {
  assert.deepEqual(await unknownModelScore({ secondAnswers: true }), { launches: 2, made: 1, unknown: 1, refused: 0 });
  assert.deepEqual(await unknownModelScore({}), { launches: 2, made: 0, unknown: 2, refused: 0 });
});

test('a setting withdrawn while the retry is set up stops its launch', async () => {
  const out = await unknownModelScore({ duringRetrySetup: () => configure({ TIMON_BACKGROUND_MODEL_CALLS: '' }) });
  assert.deepEqual(out, { launches: 1, made: 0, unknown: 1, refused: 1 });
});

test('a setting withdrawn while the first launch is set up stops it: nothing started, nothing called', async () => {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: 'project_score,mission_title' });
  db.prepare('DELETE FROM background_model_call_counts').run();
  const { chat } = seed();
  const { runScoringPass } = await import('./memory-score.js');
  const { generateMissionTitle } = await import('./mission-titles.js');
  const before = launches;
  const running = [runScoringPass(true, { requestedBy: 'background' }), generateMissionTitle(chat)];
  // Both passed their check and await the setup of the provider.
  configure({ TIMON_BACKGROUND_MODEL_CALLS: '' });
  await Promise.all(running);
  assert.equal(launches - before, 0);
  for (const reason of ['project_score', 'mission_title']) {
    const row = counted()[reason];
    assert.equal(row?.calls, 0, reason);
    assert.ok((row?.refused ?? 0) > 0, reason);
  }
});

test('a setting withdrawn while a librarian is set up stops its launch', async () => {
  freshProviders();
  configure({ TIMON_BACKGROUND_MODEL_CALLS: 'librarian' });
  db.prepare('DELETE FROM background_model_call_counts').run();
  const { chat } = seed();
  for (let i = 0; i < 6; i += 1) dbApi.insertEvent(chat, 'user', { type: 'user', message: { role: 'user', content: `Next step ${i}.` } });
  dbApi.finishMission(chat, 'completed', 0);
  const before = launches;
  const stop = startLibrarian();
  try {
    bus.publish({ kind: 'mission_complete', missionId: chat, status: 'completed', exitCode: 0, reason: null });
    // Decided in the event; its launch is still being set up.
    configure({ TIMON_BACKGROUND_MODEL_CALLS: '' });
    await settle();
  } finally { stop(); }
  assert.equal(launches - before, 0);
  const row = listBackgroundModelCallCounts(backgroundCallDay()).find((r) => r.reason === 'librarian');
  assert.deepEqual([row?.allowed, row?.refused, row?.made, row?.unknown], [1, 1, 0, 0]);
});

/** A task mission whose one-shot backend is between two turns: the question starts a process. */
async function closureTurn(withdraw: boolean): Promise<{ launches: number; refused: number; calls: number; mark: number; status: string }> {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: 'closure_question' });
  freshProviders();
  db.prepare('DELETE FROM background_model_call_counts').run();
  const { taskMission } = seed();
  dbApi.insertEvent(taskMission, 'result', { type: 'result', subtype: 'success', is_error: false, result: 'done' });
  const { getDialect } = await import('./backends/registry.js');
  const dialect = getDialect('claude') as { persistentProcess: boolean };
  const persistent = dialect.persistentProcess;
  dialect.persistentProcess = false;
  const before = launches;
  try {
    const asked = askUnclosedTaskMission(taskMission);
    if (withdraw) configure({ TIMON_BACKGROUND_MODEL_CALLS: '' });
    await asked;
  } finally { dialect.persistentProcess = persistent; }
  const row = counted().closure_question;
  const m = dbApi.getMission(taskMission)!;
  return { launches: launches - before, refused: row?.refused ?? 0, calls: row?.calls ?? 0, mark: m.closure_ignored, status: m.status };
}

test('a setting withdrawn while a closure question starts a turn stops that turn', async () => {
  const control = await closureTurn(false);
  assert.deepEqual([control.launches, control.calls], [1, 1], 'control: the question starts a process');
  const out = await closureTurn(true);
  assert.deepEqual(out, { launches: 0, refused: 1, calls: 0, mark: 3, status: 'running' });
});

type HeldChild = EventEmitter & { stdout: PassThrough; stderr: PassThrough; exitCode: number | null };

/** A closure question on a one-shot backend, its process held open for the test to end. */
async function heldClosureTurn(): Promise<{ id: string; child: HeldChild; launches: () => number; restore: () => void }> {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: 'closure_question' });
  db.prepare('DELETE FROM background_model_call_counts').run();
  freshProviders();
  const { taskMission } = seed();
  db.prepare('UPDATE missions SET session_id = ? WHERE id = ?').run(`session-${taskMission}`, taskMission);
  dbApi.insertEvent(taskMission, 'assistant', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Some work was done.' }] } });
  dbApi.insertEvent(taskMission, 'result', { type: 'result', subtype: 'success', is_error: false, result: 'done' });
  const { getDialect } = await import('./backends/registry.js');
  const dialect = getDialect('claude') as { persistentProcess: boolean };
  const persistent = dialect.persistentProcess;
  dialect.persistentProcess = false;
  const spawn = host.spawn;
  const children: HeldChild[] = [];
  host.spawn = (() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: undefined, exitCode: null as number | null, signalCode: null, kill: () => true,
    });
    children[children.length] = child;
    return child;
  }) as unknown as typeof host.spawn;
  assert.equal(await askUnclosedTaskMission(taskMission), true);
  assert.equal(children.length, 1);
  return {
    id: taskMission, child: children[0]!, launches: () => children.length,
    restore: () => { host.spawn = spawn; dialect.persistentProcess = persistent; },
  };
}

function endProcess(child: HeldChild, code: number): void {
  child.exitCode = code;
  child.emit('exit', code, null);
  child.emit('close', code, null);
}

for (const withdrawn of [false, true]) {
  test(`a closure question its provider dropped is ${withdrawn ? 'not replayed once its allowance is withdrawn' : 'replayed while allowed, and counted'}`, async () => {
    configure({ TIMON_TURN_RETRIES: '1', TIMON_TURN_RETRY_BASE_MS: '100' });
    const turn = await heldClosureTurn();
    // The breaker, not the allowance, would otherwise stop the replay.
    const available = setInterval(() => { for (const name of backendNames()) clearBackendCooldown(name); }, 5);
    try {
      turn.child.stdout.emit('data', Buffer.from(`${JSON.stringify({
        type: 'result', subtype: 'success', is_error: true, result: 'API Error: Connection error.', usage: { input_tokens: 1, output_tokens: 0 }, duration_ms: 60_000, num_turns: 1,
      })}\n`));
      endProcess(turn.child, 1);
      if (withdrawn) configure({ TIMON_BACKGROUND_MODEL_CALLS: '' });
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      assert.equal(turn.launches(), withdrawn ? 1 : 2);
      assert.equal(counted().closure_question?.calls, withdrawn ? 1 : 2);
      assert.equal(counted().closure_question?.refused, withdrawn ? 1 : 0);
      // The work turn was clean: only its question failed, so nothing may run the task again.
      if (withdrawn) assert.equal(dbApi.getMission(turn.id)!.closure_ignored, 3);
    } finally { clearInterval(available); turn.restore(); }
  });
}

test('a closure question whose session is lost is not recovered once its allowance is withdrawn', async () => {
  const turn = await heldClosureTurn();
  try {
    configure({ TIMON_BACKGROUND_MODEL_CALLS: '' });
    turn.child.stderr.emit('data', Buffer.from('No conversation found with session ID: gone'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    endProcess(turn.child, 1);
    for (const name of backendNames()) clearBackendCooldown(name);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(turn.launches(), 1);
    const m = dbApi.getMission(turn.id)!;
    assert.equal(m.session_id, null, 'control: the lost session was noticed');
    assert.deepEqual([m.status, m.interrupted_reason, m.closure_ignored], ['running', null, 3]);
    assert.equal(dbApi.getTask(m.task_id!)!.status, 'IN_PROGRESS', 'no system death replays the task');
  } finally { turn.restore(); }
});

for (const withdrawn of [false, true]) {
  test(`the summary of a lost session is ${withdrawn ? 'stopped with the allowance of the closure question' : 'counted as a call of the closure question'}`, async () => {
    const turn = await heldClosureTurn();
    configure({ TIMON_SWITCH_TRANSCRIPT_MAX_TOKENS: '0' });
    const backend = getBackend('claude');
    const buildSpawn = backend.buildSpawn;
    let summaries = 0;
    backend.buildSpawn = async (opts) => {
      const spec = await buildSpawn.call(backend, opts);
      if (opts.missionId.startsWith('summary-')) {
        summaries += 1;
        // Past every check made before the launch.
        if (withdrawn) configure({ TIMON_BACKGROUND_MODEL_CALLS: '' });
      }
      return spec;
    };
    const available = setInterval(() => { for (const name of backendNames()) clearBackendCooldown(name); }, 5);
    try {
      turn.child.stderr.emit('data', Buffer.from('No conversation found with session ID: gone'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      endProcess(turn.child, 1);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.ok(summaries > 0, 'control: the recovery needs a summary');
      if (withdrawn) {
        assert.equal(turn.launches(), 1);
        assert.equal(summaries, 1, 'no second try on another provider');
        assert.deepEqual([dbApi.getMission(turn.id)!.status, dbApi.getMission(turn.id)!.closure_ignored], ['running', 3]);
      } else {
        assert.equal(turn.launches(), 2, 'control: the summary starts a process');
        assert.equal(counted().closure_question?.calls, 2, 'and is counted');
        // The held summary times out; nothing may follow it into the next test.
        configure({ TIMON_BACKGROUND_MODEL_CALLS: '' });
        await new Promise((resolve) => setTimeout(resolve, 2_500));
      }
    } finally {
      clearInterval(available);
      backend.buildSpawn = buildSpawn;
      configure({ TIMON_SWITCH_TRANSCRIPT_MAX_TOKENS: '80000' });
      turn.restore();
    }
  });
}

test('a question that relaunched its CLI in another permission mode is not recovered once withdrawn', async () => {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: 'closure_question' });
  db.prepare('DELETE FROM background_model_call_counts').run();
  const spawn = host.spawn;
  const children: HeldChild[] = [];
  host.spawn = (() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: undefined, exitCode: null as number | null, signalCode: null, kill: () => { endProcess(child, 0); return true; },
    });
    children[children.length] = child;
    return child;
  }) as unknown as typeof host.spawn;
  const available = setInterval(() => { for (const name of backendNames()) clearBackendCooldown(name); }, 5);
  try {
    const { taskMission } = seed();
    db.prepare('UPDATE missions SET session_id = ? WHERE id = ?').run('session-mode', taskMission);
    const { respawnWithResume } = await import('./agent.js');
    assert.equal(await respawnWithResume(taskMission, 'Work.'), true);
    children[0]!.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 1, output_tokens: 1 } })}\n`));
    dbApi.setMissionPermissionModeOverride(taskMission, 'plan');
    assert.equal(await askUnclosedTaskMission(taskMission), true);
    assert.equal(children.length, 2, 'control: the question relaunched the CLI');
    configure({ TIMON_BACKGROUND_MODEL_CALLS: '' });
    children[1]!.stderr.emit('data', Buffer.from('No conversation found with session ID: gone'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    endProcess(children[1]!, 1);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(dbApi.getMission(taskMission)!.session_id, null, 'control: the lost session was noticed');
    assert.equal(children.length, 2);
    assert.equal(counted().closure_question?.calls, 1);
  } finally {
    clearInterval(available);
    host.spawn = spawn;
  }
});

test('a question asked of a live process that then loses its session is not recovered once withdrawn', async () => {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: 'closure_question' });
  db.prepare('DELETE FROM background_model_call_counts').run();
  const spawn = host.spawn;
  const children: HeldChild[] = [];
  host.spawn = (() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: undefined, exitCode: null as number | null, signalCode: null, kill: () => { endProcess(child, 0); return true; },
    });
    children[children.length] = child;
    return child;
  }) as unknown as typeof host.spawn;
  const available = setInterval(() => { for (const name of backendNames()) clearBackendCooldown(name); }, 5);
  try {
    const { taskMission } = seed();
    db.prepare('UPDATE missions SET session_id = ? WHERE id = ?').run('session-live', taskMission);
    const { respawnWithResume } = await import('./agent.js');
    assert.equal(await respawnWithResume(taskMission, 'Work.'), true);
    children[0]!.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 1, output_tokens: 1 } })}\n`));
    assert.equal(await askUnclosedTaskMission(taskMission), true);
    assert.equal(children.length, 1, 'control: the question went to the live process');
    configure({ TIMON_BACKGROUND_MODEL_CALLS: '' });
    children[0]!.stderr.emit('data', Buffer.from('No conversation found with session ID: gone'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    endProcess(children[0]!, 1);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(dbApi.getMission(taskMission)!.session_id, null, 'control: the lost session was noticed');
    assert.equal(children.length, 1);
    assert.equal(dbApi.missionTurnEnded(taskMission), true, 'the turn nobody will send has its end in the thread');
    const { reapStaleMissions } = await import('./agent.js');
    const { watchMissionComplete } = await import('./dispatcher.js');
    const stop = watchMissionComplete();
    try {
      reapStaleMissions([], Date.now() + 10 * 60_000);
    } finally { stop(); }
    const task = dbApi.getTask(dbApi.getMission(taskMission)!.task_id!)!;
    assert.deepEqual([task.status, task.requeue_count], ['BLOCKED', 0], 'a person decides, the work is not run again');
    assert.match(task.blocked_reason_code ?? '', /task_auto_close_no_evidence.*answer/);
  } finally {
    clearInterval(available);
    host.spawn = spawn;
  }
});

test('a relaunch refused by its allowance leaves the mission running, not failed', async () => {
  const { respawnWithResume } = await import('./agent.js');
  const { BackgroundCallWithdrawnError } = await import('./background-model-calls.js');
  for (const name of backendNames()) clearBackendCooldown(name);
  const { taskMission } = seed();
  db.prepare('UPDATE missions SET session_id = ? WHERE id = ?').run('session-relaunch', taskMission);
  const before = launches;
  await assert.rejects(
    respawnWithResume(taskMission, 'again', undefined, undefined, undefined, undefined, { beforeLaunch: () => { throw new BackgroundCallWithdrawnError('withdrawn'); } }),
    BackgroundCallWithdrawnError,
  );
  assert.equal(launches, before);
  assert.equal(dbApi.getMission(taskMission)!.status, 'running');
});

test('a launch whose process could not start is no call', async () => {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: 'project_score', TIMON_SCORE_MODEL: 'claude:haiku' });
  db.prepare('DELETE FROM background_model_call_counts').run();
  dbApi.upsertProject('idle-project', { kind: 'product', status: 'active', speech: 'ship it' });
  const spawn = host.spawn;
  let tries = 0;
  host.spawn = (() => {
    tries += 1;
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill: () => true,
    });
    setImmediate(() => child.emit('error', Object.assign(new Error('spawn claude E2BIG'), { code: 'E2BIG', syscall: 'spawn claude' })));
    return child;
  }) as unknown as typeof host.spawn;
  try {
    const { runScoringPass } = await import('./memory-score.js');
    await runScoringPass(true, { requestedBy: 'background' });
  } finally {
    host.spawn = spawn;
    configure({ TIMON_SCORE_MODEL: '' });
  }
  assert.ok(tries > 0, 'control: a launch was tried');
  assert.equal(counted().project_score?.calls, 0);
});

test('a process that could not start is told from one that ran and failed', async () => {
  const { processNeverStarted } = await import('./background-model-calls.js');
  const never = Object.assign(new Error('spawn claude E2BIG'), { code: 'E2BIG', syscall: 'spawn claude' });
  assert.equal(processNeverStarted(never), true);
  assert.equal(processNeverStarted(new Error('the session did not open', { cause: never })), true);
  // Words of the CLI itself, about a helper of its own.
  assert.equal(processNeverStarted(new Error('summary process exited without result event: spawn helper ENOENT')), false);
  assert.equal(processNeverStarted(new Error('oneShot timeout after 2s')), false);
});

test('no librarian on this machine: no decision is counted for it', async () => {
  const dir = agentDir('TIMON.librarian');
  renameSync(dir, `${dir}-away`);
  try {
    const day = await idleDay(['librarian']);
    assert.equal(day.reasons.librarian, undefined);
    assert.equal(day.launches, 0);
  } finally { renameSync(`${dir}-away`, dir); }
});

test('a decision is counted only where a call could follow', async () => {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: '', TIMON_MEMORY_SYNTH_MIN_FACTS: '50', TIMON_DREAM_OPP_MAX: '0' });
  try {
    const day = await idleDay([]);
    assert.equal(day.reasons.memory_synth, undefined);
    assert.equal(day.reasons.dream_opportunity, undefined);
  } finally { configure({ TIMON_MEMORY_SYNTH_MIN_FACTS: '1', TIMON_DREAM_OPP_MAX: '1' }); }
});
