/**
 * The memory and dreaming passes as the end-of-workday run drives them: what they say about themselves, how they
 * stop, which projects dreaming thinks about, and when a timer may catch up outside its night.
 * The provider is never real: `host.spawn` answers or fails by hand, and counts the launches.
 *
 * `npm test -- src/evening-thinking.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import '../tests/helpers/claude-provider.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_SUMMARY_TIMEOUT_MS = '2000';

const { getHost } = await import('./host/index.js');
const host = getHost();
let launches = 0;
/** What the next launched provider says; `null` makes it fail. */
let answer: string | null = null;
host.spawn = (() => {
  launches += 1;
  const child = new EventEmitter();
  Object.assign(child, {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: () => true,
  });
  const say = answer;
  process.nextTick(() => {
    if (say === null) return;
    const line = (o: unknown): void => { (child.stdout as PassThrough).emit('data', `${JSON.stringify(o)}\n`); };
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: say }] } });
    line({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  });
  setImmediate(() => {
    Object.assign(child, { exitCode: say === null ? 1 : 0 });
    child.emit('exit', say === null ? 1 : 0, null);
    child.emit('close', say === null ? 1 : 0, null);
  });
  return child;
}) as unknown as typeof host.spawn;

const { setSetting, invalidateSettingsCache, settingNum } = await import('./settings.js');
const { dbApi, db } = await import('./db.js');
const { backendNames } = await import('./backends/index.js');
const { clearBackendCooldown } = await import('./backend-fallback.js');
const { resetBreakers } = await import('./backend-breaker.js');
const { upsertAgent } = await import('./agent.js');
const { startDreamer, runDreamPassDetailed, chooseImproveProjects, setDreamEnabled } = await import('./dreaming.js');
const { startMemorySynthesizer, runSynthesisPassDetailed } = await import('./memory-synthesize.js');
const {
  describeDreamOutcome, describeMemoryOutcome, runEveningDream, runEveningMemory,
} = await import('./evening-thinking.js');
const {
  CATCH_UP_AFTER_MS, catchUpDue, holdNightlyJob, lastAttemptDay, lastSuccessfulPass, markPassAttempt, markPassSucceeded,
  resetNightlyPassesForTest,
} = await import('./nightly-passes.js');
const { recentlyWorkedProjects } = await import('./recent-project-work.js');
const { setWorkdayEndDispatchHold } = await import('./workday-end-hold.js');

const VAULT = mkdtempSync(join(tmpdir(), 'timon-evening-vault-'));
const configure = (values: Record<string, string>): void => {
  for (const [key, value] of Object.entries(values)) setSetting(key, value);
  invalidateSettingsCache();
};
configure({
  TIMON_DREAM_ENABLED: '1', TIMON_MEMORY_SYNTH_ENABLED: '1',
  TIMON_DREAM_SPACING_MS: '0', TIMON_MEMORY_SYNTH_SPACING_MS: '0',
  TIMON_MEMORY_SYNTH_MIN_FACTS: '1', TIMON_DREAM_MIN_PRIORITY: '8', TIMON_DREAM_OPP_MAX: '1',
  TIMON_DREAM_IMPROVE_TOP_N: '2', TIMON_VAULT_PATH: VAULT,
});
for (const name of ['TIMON.librarian', 'evening.main']) {
  upsertAgent({
    name, system_prompt: 'Test agent.',
    config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
}

const DAY = 86_400_000;
const NOW = Date.now();

function freshProviders(): void {
  resetBreakers();
  for (const name of backendNames()) clearBackendCooldown(name);
}

/** An empty world: no project, no fact, no mission, no stamp, nothing allowed. */
function reset(): void {
  resetNightlyPassesForTest();
  setWorkdayEndDispatchHold(false);
  for (const table of ['learnings', 'dream_proposals', 'tasks', 'project_conversations', 'events', 'missions', 'projects', 'memory_proposals']) {
    try { db.prepare(`DELETE FROM ${table}`).run(); } catch { /* a table this build does not have */ }
  }
  db.prepare(`DELETE FROM settings WHERE key LIKE 'nightly_pass.%'`).run();
  configure({ TIMON_BACKGROUND_MODEL_CALLS: '', TIMON_DREAM_ENABLED: '1', TIMON_MEMORY_SYNTH_ENABLED: '1' });
  answer = null;
  launches = 0;
  freshProviders();
  setDreamEnabled(true);
  rmSync(join(VAULT, 'wiki'), { recursive: true, force: true });
}
beforeEach(reset);

function allow(...reasons: string[]): void {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: reasons.join(',') });
}

function fact(project: string, text = `A fact ${randomUUID()}.`): void {
  dbApi.insertLearning({ project, kind: 'decision', text });
}

function project(slug: string, extra: { revenue?: number; progress?: number; status?: string } = {}): void {
  dbApi.upsertProject(slug, { kind: 'product', status: extra.status ?? 'active', speech: 'ship it' });
  if (extra.revenue !== undefined) {
    db.prepare('UPDATE projects SET revenue_potential = ?, progress = ? WHERE slug = ?').run(extra.revenue, extra.progress ?? 50, slug);
  }
}

/** A finished mission of `agent` in `slug`, ended `daysAgo` days ago. */
function finishedMission(slug: string, opts: { agent?: string; engaged?: boolean; daysAgo?: number; status?: 'completed' | 'failed' } = {}): string {
  const id = randomUUID();
  dbApi.createMission(id, opts.agent ?? 'evening.main', 'work');
  dbApi.setMissionMemoryProject(id, slug);
  if (opts.engaged ?? true) dbApi.markMissionUserEngaged(id);
  dbApi.finishMission(id, opts.status ?? 'completed', 0);
  db.prepare('UPDATE missions SET ended_at = ? WHERE id = ?').run(NOW - (opts.daysAgo ?? 1) * DAY, id);
  return id;
}

const MEMORY_ANSWER = '[{"action":"new","kind":"decision","text":"Always write the test first.","tier":"normal","rule_scope":"project"}]';
const DREAM_ANSWER = '[{"title":"Add a paywall","body":"Charge for the export.","rationale":"revenue","effort":"S","conviction":70}]';

// ── what the steps say ────────────────────────────────────────────────────────────

test('a memory pass that asked nothing shows no counter and says why', () => {
  const base = { busy: false, scopes: 0, tooFew: 0, notAllowed: 0, calls: 0, failed: 0, proposals: 0, projects: 0, stoppedEarly: false };
  assert.deepEqual(describeMemoryOutcome(base), { state: 'skipped', detail: 'no new facts', done: null, total: null });
  assert.equal(describeMemoryOutcome({ ...base, scopes: 2, tooFew: 2 }).detail, 'too few new facts');
  assert.match(describeMemoryOutcome({ ...base, scopes: 1, notAllowed: 1 }).detail, /^not allowed \(memory_synth/);
  assert.equal(describeMemoryOutcome({ ...base, scopes: 1, notAllowed: 1 }).state, 'skipped');
  assert.equal(describeMemoryOutcome({ ...base, busy: true }).state, 'skipped');
  const stopped = describeMemoryOutcome({ ...base, scopes: 3, stoppedEarly: true });
  assert.deepEqual([stopped.state, stopped.detail], ['timeout', 'time limit reached before the first call']);
  for (const o of [base, { ...base, scopes: 2, tooFew: 2 }, { ...base, scopes: 1, notAllowed: 1 }]) {
    const r = describeMemoryOutcome(o);
    assert.equal(r.total, null, 'no "0 of 0"');
  }
});

test('a memory pass counts what came out, and never calls a failed pass done', () => {
  const base = { busy: false, scopes: 3, tooFew: 1, notAllowed: 0, calls: 2, failed: 0, proposals: 3, projects: 2, stoppedEarly: false };
  assert.deepEqual(describeMemoryOutcome(base), { state: 'done', detail: '3 proposal(s) for 2 project(s)', done: 2, total: 2 });
  const none = describeMemoryOutcome({ ...base, proposals: 0, projects: 0 });
  assert.equal(none.detail, 'nothing to propose after 2 call(s)');
  const failed = describeMemoryOutcome({ ...base, failed: 2, proposals: 0, projects: 0 });
  assert.deepEqual([failed.state, failed.detail], ['failed', 'all 2 call(s) failed']);
  const some = describeMemoryOutcome({ ...base, failed: 1 });
  assert.deepEqual([some.state, some.detail], ['done', '3 proposal(s) for 2 project(s); 1 of 2 call(s) failed']);
  const cut = describeMemoryOutcome({ ...base, stoppedEarly: true });
  assert.deepEqual([cut.state, cut.detail], ['timeout', '3 proposal(s) for 2 project(s); time limit reached']);
});

test('a dream pass names each phase, the project basis and what it skipped', () => {
  const phase = (over: Partial<Parameters<typeof describeDreamOutcome>[0]['improve']> = {}) =>
    ({ skipped: null, basis: null, calls: 0, failed: 0, proposals: 0, projects: 0, planned: 0, ...over });
  const o = (improve = phase(), opportunity = phase(), extra = {}) => ({ busy: false, improve, opportunity, stoppedEarly: false, ...extra });
  assert.deepEqual(
    describeDreamOutcome(o(phase({ skipped: 'no_recent_work' }), phase({ skipped: 'objectives_missing' }))),
    { state: 'skipped', detail: 'improve: no recent work; opportunity: skipped, no objectives and no ideas to go on', done: null, total: null },
  );
  const done = describeDreamOutcome(o(
    phase({ basis: 'recent_work', calls: 2, proposals: 3, projects: 2, planned: 2 }),
    phase({ calls: 1, proposals: 1 }),
  ));
  assert.deepEqual([done.state, done.done, done.total], ['done', 2, 2]);
  assert.equal(done.detail, 'improve: 3 proposal(s) for 2 project(s); improve: projects chosen by work of the last 7 days; opportunity: 1 proposal(s)');
  const failed = describeDreamOutcome(o(phase({ calls: 2, failed: 2, planned: 2 }), phase({ calls: 1, failed: 1 })));
  assert.equal(failed.state, 'failed');
  assert.equal(failed.detail, 'improve: all 2 call(s) failed; opportunity: the call failed');
  assert.match(describeDreamOutcome(o(phase({ skipped: 'not_allowed' }), phase({ skipped: 'not_allowed' }))).detail, /^improve: not allowed.*opportunity: not allowed/);
  assert.equal(describeDreamOutcome(o(phase(), phase(), { busy: true })).state, 'skipped');
  assert.equal(describeDreamOutcome(o(phase(), phase(), { stoppedEarly: true })).state, 'timeout');
});

test('the reason of an idea ends at a sentence, or at least at a whole word', async () => {
  const { endAtSentence } = await import('./dreaming.js');
  assert.equal(endAtSentence('  Short.  ', 50), 'Short.');
  assert.equal(endAtSentence('First sentence here. Second one is far too long', 30), 'First sentence here.');
  assert.equal(endAtSentence('Version 4.5 of app.ts brings many useful things', 20), 'Version 4.5 of…');
  assert.equal(endAtSentence('Yes. Then a very long clause that never finds its end', 30), 'Yes. Then a very long clause…');
  const exact = 'Fits exactly here.';
  assert.equal(endAtSentence(`${exact} More`, exact.length), exact);
  assert.ok(endAtSentence('x'.repeat(50), 20).length <= 20);
});

// ── the memory pass ───────────────────────────────────────────────────────────────

test('memory: nothing allowed means no call, a refusal and a skipped step', async () => {
  project('m-one');
  fact('m-one');
  const result = await runEveningMemory({ stopped: () => false, spacingMs: 0 });
  assert.equal(launches, 0);
  assert.equal(result.state, 'skipped');
  assert.match(result.detail, /^not allowed \(memory_synth/);
  assert.equal(lastSuccessfulPass('memory'), null, 'a refused pass is no good pass');
});

test('memory: its own switch counts', async () => {
  allow('memory_synth');
  fact('m-one');
  configure({ TIMON_MEMORY_SYNTH_ENABLED: '0' });
  const result = await runEveningMemory({ stopped: () => false, spacingMs: 0 });
  assert.equal(launches, 0);
  assert.deepEqual([result.state, result.detail], ['skipped', 'switched off (TIMON_MEMORY_SYNTH_ENABLED)']);
});

test('memory: no new facts is a skipped step, and counts as a pass that is up to date', async () => {
  allow('memory_synth');
  const result = await runEveningMemory({ stopped: () => false, spacingMs: 0 });
  assert.deepEqual([result.state, result.detail], ['skipped', 'no new facts']);
  assert.ok(lastSuccessfulPass('memory') !== null);
});

test('memory: calls that all fail make a failed step, not a done one', async () => {
  allow('memory_synth');
  fact('m-one');
  answer = null;
  const result = await runEveningMemory({ stopped: () => false, spacingMs: 0 });
  assert.ok(launches > 0);
  assert.deepEqual([result.state, result.detail], ['failed', 'all 1 call(s) failed']);
  assert.equal(lastSuccessfulPass('memory'), null);
});

test('memory: an answered call is counted, proposed and stamped as the last good pass', async () => {
  allow('memory_synth');
  fact('m-one');
  answer = MEMORY_ANSWER;
  const progress: Array<[number, number]> = [];
  const result = await runEveningMemory({ stopped: () => false, spacingMs: 0, onProgress: (d, t) => progress.push([d, t]) });
  assert.deepEqual([result.state, result.detail, result.done, result.total], ['done', '1 proposal(s) for 1 project(s)', 1, 1]);
  assert.deepEqual(progress, [[1, 1]]);
  assert.ok(lastSuccessfulPass('memory') !== null);
});

test('memory: a cancel or the time limit ends the pass before the next call', async () => {
  allow('memory_synth');
  project('m-a'); project('m-b'); project('m-c');
  fact('m-a'); fact('m-b'); fact('m-c');
  answer = MEMORY_ANSWER;
  let stop = false;
  const outcome = await runSynthesisPassDetailed('background', {
    spacingMs: 0,
    stopped: () => stop,
    onProgress: () => { stop = true; },
  });
  assert.equal(launches, 1, 'one call, then the pass saw the stop');
  assert.equal(outcome.stoppedEarly, true);
  assert.equal(outcome.calls, 1);
  assert.equal(lastSuccessfulPass('memory'), null, 'a pass cut short is no good pass');
  const result = describeMemoryOutcome(outcome);
  assert.equal(result.state, 'timeout');
});

test('memory: a pass of the same job already running is not doubled', async () => {
  allow('memory_synth');
  fact('m-one');
  const release = holdNightlyJob('memory')!;
  const result = await runEveningMemory({ stopped: () => false, spacingMs: 0 });
  release();
  assert.equal(launches, 0);
  assert.deepEqual([result.state, result.detail], ['skipped', 'already running, started by its own timer']);
  assert.equal(holdNightlyJob('memory') !== null, true, 'released again');
});

// ── dreaming ─────────────────────────────────────────────────────────────────────

test('dream: projects with a score are chosen by score', () => {
  project('d-low', { revenue: 10, progress: 10 });
  project('d-high', { revenue: 90, progress: 90 });
  project('d-mid', { revenue: 40, progress: 50 });
  finishedMission('d-low');
  const chosen = chooseImproveProjects(NOW);
  assert.equal(chosen.basis, 'priority');
  assert.deepEqual(chosen.projects.map((p) => p.slug), ['d-high', 'd-mid']);
});

test('dream: with no score anywhere, the projects really worked on in the last 7 days are chosen', () => {
  for (const slug of ['w-mission', 'w-task', 'w-chat', 'w-old', 'w-failed', 'w-helper', 'w-archived', 'w-idle']) project(slug, { status: slug === 'w-archived' ? 'archived' : 'active' });
  // The main agent's own mission, no person wrote into it.
  finishedMission('w-mission', { daysAgo: 1, engaged: false });
  finishedMission('w-old', { daysAgo: 9 });
  finishedMission('w-failed', { status: 'failed' });
  finishedMission('w-helper', { agent: 'some.helper', engaged: false });
  finishedMission('w-archived');
  // A person took part in a mission of a helper agent: it counts.
  finishedMission('w-idle', { agent: 'some.helper', daysAgo: 3 });
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'a task', 'some.helper', { type: 'code' });
  dbApi.updateTaskStatus(taskId, 'DONE', { doneComment: 'done' });
  db.prepare('UPDATE tasks SET project = ?, updated_at = ? WHERE id = ?').run('w-task', NOW - 2 * DAY, taskId);
  const chatId = finishedMission('', { daysAgo: 4 });
  dbApi.linkProjectConversation('w-chat', chatId);
  const slugs = recentlyWorkedProjects(NOW, 7, 'evening.main').map((w) => w.slug);
  assert.deepEqual(slugs, ['w-mission', 'w-task', 'w-idle', 'w-chat'], 'newest first; old, failed, helper-only and archived are out');
  const scoresBefore = db.prepare('SELECT slug, revenue_potential, progress, status FROM projects ORDER BY slug').all();
  configure({ TIMON_DREAM_IMPROVE_TOP_N: '3' });
  const chosen = chooseImproveProjects(NOW);
  configure({ TIMON_DREAM_IMPROVE_TOP_N: '2' });
  assert.equal(chosen.basis, 'recent_work');
  // The main agent is not seated in this test: its missions count only where it is named (above).
  assert.deepEqual(chosen.projects.map((p) => p.slug), ['w-task', 'w-idle', 'w-chat'], 'at most TIMON_DREAM_IMPROVE_TOP_N');
  assert.deepEqual(db.prepare('SELECT slug, revenue_potential, progress, status FROM projects ORDER BY slug').all(), scoresBefore, 'nothing scored or changed');
});

test('dream: no recent work means no call, and says so', async () => {
  allow('dream_improve', 'dream_opportunity');
  project('quiet');
  const result = await runEveningDream({ stopped: () => false, spacingMs: 0 });
  assert.equal(launches, 0);
  assert.equal(result.state, 'skipped');
  assert.match(result.detail, /^improve: no recent work/);
});

test('dream: the opportunity hunt is skipped on placeholder objectives and an empty ideas folder', async () => {
  allow('dream_improve', 'dream_opportunity');
  project('busy-project');
  finishedMission('busy-project');
  answer = DREAM_ANSWER;
  const result = await runEveningDream({ stopped: () => false, spacingMs: 0 });
  assert.equal(launches, 1, 'only the improve call');
  assert.equal(result.state, 'done');
  assert.equal(result.detail, 'improve: 1 proposal(s) for 1 project(s); improve: projects chosen by work of the last 7 days; opportunity: skipped, no objectives and no ideas to go on');
  assert.equal(dbApi.countActiveDreams(), 1);
  assert.ok(lastSuccessfulPass('dream') !== null);
});

test('dream: with an idea in the ideas folder the opportunity hunt runs', async () => {
  allow('dream_improve', 'dream_opportunity');
  const ideas = join(VAULT, 'wiki', 'idees');
  mkdirSync(ideas, { recursive: true });
  writeFileSync(join(ideas, 'idea.md'), 'A small tool for tidy invoices.\n');
  project('busy-project');
  finishedMission('busy-project');
  answer = DREAM_ANSWER;
  const outcome = await runDreamPassDetailed({ requestedBy: 'background', spacingMs: 0 });
  assert.equal(launches, 2);
  assert.equal(outcome.opportunity.skipped, null);
  assert.equal(outcome.opportunity.calls, 1);
});

test('dream: permission missing means no call and a skipped step', async () => {
  project('busy-project');
  finishedMission('busy-project');
  const result = await runEveningDream({ stopped: () => false, spacingMs: 0 });
  assert.equal(launches, 0);
  assert.equal(result.state, 'skipped');
  assert.match(result.detail, /^improve: not allowed \(dream_improve/);
  assert.equal(lastSuccessfulPass('dream'), null);
});

test('dream: its own switches count', async () => {
  allow('dream_improve', 'dream_opportunity');
  project('busy-project');
  finishedMission('busy-project');
  configure({ TIMON_DREAM_ENABLED: '0' });
  const off = await runEveningDream({ stopped: () => false, spacingMs: 0 });
  assert.equal(off.state, 'skipped');
  assert.match(off.detail, /^switched off/);
  configure({ TIMON_DREAM_ENABLED: '1' });
  setDreamEnabled(false);
  const toggled = await runEveningDream({ stopped: () => false, spacingMs: 0 });
  assert.equal(toggled.state, 'skipped');
  assert.equal(launches, 0);
});

test('dream: calls that all fail make a failed step', async () => {
  allow('dream_improve', 'dream_opportunity');
  project('busy-project');
  finishedMission('busy-project');
  answer = null;
  const result = await runEveningDream({ stopped: () => false, spacingMs: 0 });
  assert.ok(launches > 0);
  assert.equal(result.state, 'failed');
  assert.match(result.detail, /^improve: all 1 call\(s\) failed/);
  assert.equal(lastSuccessfulPass('dream'), null);
});

test('dream: a stop between two projects ends the pass before the next call', async () => {
  allow('dream_improve', 'dream_opportunity');
  for (const slug of ['s-a', 's-b']) { project(slug); finishedMission(slug); }
  answer = DREAM_ANSWER;
  let stop = false;
  const outcome = await runDreamPassDetailed({
    requestedBy: 'background',
    spacingMs: 0,
    stopped: () => {
      // The first call has been made once a launch is counted.
      if (launches >= 1) stop = true;
      return stop;
    },
  });
  assert.equal(launches, 1);
  assert.equal(outcome.stoppedEarly, true);
  assert.equal(outcome.opportunity.calls, 0);
  assert.equal(lastSuccessfulPass('dream'), null);
});

test('dream: a pass of the same job already running is not doubled', async () => {
  allow('dream_improve');
  project('busy-project');
  finishedMission('busy-project');
  const release = holdNightlyJob('dream')!;
  const result = await runEveningDream({ stopped: () => false, spacingMs: 0 });
  release();
  assert.equal(launches, 0);
  assert.equal(result.detail, 'already running, started by its own timer');
});

// ── catch-up ──────────────────────────────────────────────────────────────────────

const quiet = { missionRuns: () => false, lastPersonWrite: () => null, eveningRunActive: () => false };
const DAY_KEY = '2026-12-17';

test('catch-up: late, no mission, quiet person, no evening run, no try today: due', () => {
  assert.equal(catchUpDue('memory', NOW, DAY_KEY, quiet), true, 'no pass ever');
  markPassSucceeded('memory', NOW - CATCH_UP_AFTER_MS - 60_000);
  assert.equal(catchUpDue('memory', NOW, DAY_KEY, quiet), true);
});

test('catch-up: each condition alone holds it back', () => {
  markPassSucceeded('dream', NOW - CATCH_UP_AFTER_MS - 60_000);
  assert.equal(catchUpDue('dream', NOW, DAY_KEY, { ...quiet, missionRuns: () => true }), false, 'a mission runs');
  assert.equal(catchUpDue('dream', NOW, DAY_KEY, { ...quiet, lastPersonWrite: () => NOW - 29 * 60_000 }), false, 'a person wrote 29 minutes ago');
  assert.equal(catchUpDue('dream', NOW, DAY_KEY, { ...quiet, lastPersonWrite: () => NOW - 31 * 60_000 }), true, '31 minutes ago is quiet enough');
  assert.equal(catchUpDue('dream', NOW, DAY_KEY, { ...quiet, eveningRunActive: () => true }), false, 'an evening run is on');
  markPassSucceeded('dream', NOW - CATCH_UP_AFTER_MS + 60_000);
  assert.equal(catchUpDue('dream', NOW, DAY_KEY, quiet), false, 'the last good pass is less than 36 hours ago');
  markPassSucceeded('dream', NOW - CATCH_UP_AFTER_MS - 60_000);
  markPassAttempt('dream', DAY_KEY);
  assert.equal(catchUpDue('dream', NOW, DAY_KEY, quiet), false, 'already tried today');
  assert.equal(catchUpDue('dream', NOW, '2026-12-18', quiet), true, 'a new day');
});

test('catch-up: the evening run hold is read from the real hold by default', () => {
  const probes = { missionRuns: () => false, lastPersonWrite: () => null };
  assert.equal(catchUpDue('memory', NOW, DAY_KEY, probes), true);
  setWorkdayEndDispatchHold(true);
  assert.equal(catchUpDue('memory', NOW, DAY_KEY, probes), false);
});

test('catch-up: the last good pass and the last try are kept in the database, so a restart keeps them', () => {
  markPassSucceeded('memory', 1234);
  markPassAttempt('memory', DAY_KEY);
  const rows = db.prepare(`SELECT key, value FROM settings WHERE key LIKE 'nightly_pass.memory.%' ORDER BY key`).all();
  assert.deepEqual(rows, [
    { key: 'nightly_pass.memory.last_attempt_day', value: DAY_KEY },
    { key: 'nightly_pass.memory.last_success', value: '1234' },
  ]);
  resetNightlyPassesForTest();
  assert.equal(lastSuccessfulPass('memory'), 1234);
  assert.equal(lastAttemptDay('memory'), DAY_KEY);
});

/** A timer on a fake clock at `at`, outside the night window (the jobs run at night, the clock says 14:00). */
function timer(start: (deps: Parameters<typeof startMemorySynthesizer>[0]) => () => void, at: Date, probes: typeof quiet) {
  const ticks: Array<() => void> = [];
  const stop = start({
    now: () => at,
    setInterval: (fn: () => void) => { ticks.push(fn); return 0 as unknown as ReturnType<typeof setInterval>; },
    clearInterval: () => undefined,
    catchUp: probes,
  });
  return { tick: () => ticks.forEach((t) => t()), stop };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
}

test('catch-up: a timer outside its night window starts a late pass once, then not again the same day', async () => {
  configure({ TIMON_MEMORY_SYNTH_HOUR: '3', TIMON_MEMORY_SYNTH_WINDOW_H: '4', TIMON_DREAM_HOUR: '6', TIMON_DREAM_WINDOW_H: '1' });
  allow('memory_synth');
  fact('m-one');
  answer = MEMORY_ANSWER;
  const afternoon = new Date(2026, 11, 17, 14, 0, 0);
  const t = timer(startMemorySynthesizer, afternoon, quiet);
  t.tick();
  await settle();
  assert.equal(launches, 1, 'the late pass ran in the afternoon');
  assert.equal(lastAttemptDay('memory'), afternoon.toISOString().slice(0, 10));
  fact('m-one');
  t.tick();
  await settle();
  assert.equal(launches, 1, 'one try a day');
  t.stop();
});

test('catch-up: a timer stays quiet when a mission runs, a person wrote, or the last pass is recent', async () => {
  configure({ TIMON_MEMORY_SYNTH_HOUR: '3', TIMON_MEMORY_SYNTH_WINDOW_H: '4' });
  allow('memory_synth');
  fact('m-one');
  answer = MEMORY_ANSWER;
  const afternoon = new Date(2026, 11, 17, 14, 0, 0);
  for (const probes of [
    { ...quiet, missionRuns: () => true },
    { ...quiet, lastPersonWrite: () => afternoon.getTime() - 60_000 },
    { ...quiet, eveningRunActive: () => true },
  ]) {
    const t = timer(startMemorySynthesizer, afternoon, probes);
    t.tick();
    await settle();
    t.stop();
  }
  assert.equal(launches, 0);
  markPassSucceeded('memory', afternoon.getTime() - 3_600_000);
  const t = timer(startMemorySynthesizer, afternoon, quiet);
  t.tick();
  await settle();
  t.stop();
  assert.equal(launches, 0, 'a pass one hour ago is recent');
});

test('catch-up: the dream timer catches up too, and respects its switch', async () => {
  configure({ TIMON_DREAM_HOUR: '6', TIMON_DREAM_WINDOW_H: '1' });
  allow('dream_improve');
  project('busy-project');
  finishedMission('busy-project');
  answer = DREAM_ANSWER;
  const afternoon = new Date(2026, 11, 17, 14, 0, 0);
  setDreamEnabled(false);
  const off = timer(startDreamer, afternoon, quiet);
  off.tick();
  await settle();
  off.stop();
  assert.equal(launches, 0, 'the Dreams switch is off');
  setDreamEnabled(true);
  const on = timer(startDreamer, afternoon, quiet);
  on.tick();
  await settle();
  on.stop();
  assert.equal(launches, 1);
});

test('a timer pass and an evening pass of one job never overlap', async () => {
  allow('memory_synth');
  fact('m-one');
  answer = MEMORY_ANSWER;
  const first = runSynthesisPassDetailed('background', { spacingMs: 0 });
  const second = await runSynthesisPassDetailed('background', { spacingMs: 0 });
  assert.equal(second.busy, true);
  assert.equal((await first).busy, false);
  assert.equal(launches, 1);
});

/* ---------------- nothing new left open ---------------- */

const proposalNotes = (): number => dbApi.listActiveNotificationsByAnchorPrefix('/memory?run=', 'report').length;

test('memory: no "rules wait" note while the evening adviser looks at them the same night', async () => {
  const before = proposalNotes();
  allow('memory_synth', 'evaluation_judge');
  configure({ TIMON_EVALUATION_DAILY_MODEL_CALLS: '10' });
  process.env.TIMON_WORKDAY_END_TASK = 'TestGuard';
  fact('quiet-app');
  answer = '[{"action":"new","kind":"pitfall","text":"Quiet rule.","tier":"normal","rule_scope":"project"}]';
  await runEveningMemory({ stopped: () => false, spacingMs: 0 });
  assert.ok(dbApi.listPendingProposals().length > 0, 'the proposal is stored');
  assert.equal(proposalNotes(), before, 'no note about it');
  delete process.env.TIMON_WORKDAY_END_TASK;
});

test('opportunities (business ideas) are off unless the person switches them on', () => {
  db.prepare(`DELETE FROM settings WHERE key = 'TIMON_DREAM_OPP_MAX'`).run();
  invalidateSettingsCache();
  assert.equal(settingNum('TIMON_DREAM_OPP_MAX'), 0);
  configure({ TIMON_DREAM_OPP_MAX: '1' });
  assert.equal(settingNum('TIMON_DREAM_OPP_MAX'), 1);
});
