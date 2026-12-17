/**
 * The evaluator's sweep: the last completed sweep survives a restart, a mission is read once for the
 * baselines, and the event loop gets turns while a sweep works. Temporary TIMON_HOME.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, beforeEach, mock, test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-sweep-start-home-'));
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { releaseBootWork, resetBootWorkForTests } = await import('./deferred-boot.js');
const {
  lastCompletedSweep, sweepEvaluations, sweepEvaluationsYielding, sweepStart, watchEvaluations,
} = await import('./evaluation.js');
const { readRunFacts } = await import('./evaluation-run-facts.js');
const { RUBRIC_VERSION } = await import('./evaluation-types.js');

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const GENERAL = 'general-sweepstart';
let people = 0;

before(() => {
  upsertAgent({
    name: GENERAL,
    system_prompt: 'general — does nothing.',
    config: { backend: 'claude', cwd: process.env.TIMON_HOME!, skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  setMainAgentName(GENERAL);
});

beforeEach(() => {
  db.exec(`DELETE FROM evaluations; DELETE FROM evaluation_sweep_state; DELETE FROM events; DELETE FROM missions; DELETE FROM tasks`);
  setSetting('TIMON_EVALUATION_ENABLED', 'true');
  invalidateSettingsCache();
});

function person(): string {
  people += 1;
  return createTestAccount(dbApi, { email: `sweep-start-${people}@example.test`, name: 'P', passwordHash: 'x' }).id;
}

/** An ended General run with one building helper; `lengthMin` and `firstHelperMin` vary the figures. */
function run(owner: string, startedAt: number, lengthMin: number, firstHelperMin: number): string {
  const id = randomUUID();
  dbApi.createMission(id, GENERAL, 'conversation', undefined, owner);
  const endedAt = startedAt + lengthMin * MIN;
  db.prepare(`UPDATE missions SET started_at = ?, ended_at = ?, status = 'completed' WHERE id = ?`).run(startedAt, endedAt, id);
  const add = (type: string, payload: unknown, at: number): void => {
    db.prepare(`INSERT INTO events (mission_id, type, timestamp, payload) VALUES (?, ?, ?, ?)`)
      .run(id, type, at, JSON.stringify(payload));
  };
  add('system', { subtype: 'task_started', task_id: 'h1', subagent_type: 'helfer', description: 'Work', is_backgrounded: true },
    startedAt + firstHelperMin * MIN);
  add('system', { subtype: 'task_notification', task_id: 'h1', status: 'completed', summary: 'ok' }, endedAt - MIN);
  add('assistant', { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } }, endedAt - 1000);
  return id;
}

/** Counts (and optionally slows) every read of a mission's events while `body` runs. */
async function withScanSpy<T>(
  body: (reads: Map<string, number>) => Promise<T>,
  busyMs = 0,
): Promise<T> {
  const reads = new Map<string, number>();
  const real = dbApi.scanMissionEvents.bind(dbApi);
  dbApi.scanMissionEvents = ((missionId: string, scan: Parameters<typeof real>[1]) => {
    reads.set(missionId, (reads.get(missionId) ?? 0) + 1);
    if (busyMs > 0) { const until = performance.now() + busyMs; while (performance.now() < until) { /* stand-in for a slow disk */ } }
    return real(missionId, scan);
  }) as typeof dbApi.scanMissionEvents;
  try {
    return await body(reads);
  } finally {
    dbApi.scanMissionEvents = real;
  }
}

const storedRunFacts = (): Map<string, { baseline: unknown; score: number | null }> => {
  const out = new Map<string, { baseline: unknown; score: number | null }>();
  for (const row of db.prepare(`SELECT subject_id, facts, score FROM evaluations WHERE subject_kind = 'run'`).all() as
    { subject_id: string; facts: string; score: number | null }[]) {
    out.set(row.subject_id, { baseline: (JSON.parse(row.facts) as { baseline: unknown }).baseline, score: row.score });
  }
  return out;
};

function medianOf(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

test('the sweep keeps the scores a mission-by-mission reading gives, and reads every mission only twice', async () => {
  const owner = person();
  const base = Date.now() - 5 * DAY;
  const ids: string[] = [];
  for (let i = 0; i < 8; i += 1) ids.push(run(owner, base + i * 3 * 60 * MIN, 20 + i * 7, 1 + (i % 4)));

  // Reference: each run's baseline by the definition (earlier ended runs of the owner, newest first,
  // the first figures of each, 30 at most), read one mission at a time without any cache.
  const reference = new Map<string, unknown>();
  for (const id of ids) {
    const facts = readRunFacts(id)!;
    const earlier = ids.slice(0, ids.indexOf(id)).reverse().map((e) => readRunFacts(e, { skipBaseline: true })!);
    const first = earlier.map((f) => f.msToFirstBuilder).filter((v): v is number => v != null);
    const total = earlier.map((f) => f.durationMs).filter((v): v is number => v != null);
    assert.deepEqual(facts.baseline, {
      medianMsToFirstBuilder: medianOf(first), samplesToFirstBuilder: first.length,
      medianMsTotal: medianOf(total), samplesTotal: total.length,
    });
    reference.set(id, facts.baseline);
  }

  const written = sweepEvaluations(0);
  assert.ok(written >= ids.length);
  const syncRows = storedRunFacts();
  for (const id of ids) assert.deepEqual(syncRows.get(id)?.baseline, reference.get(id), 'the stored baseline is the definition');

  db.exec(`DELETE FROM evaluations`);
  const reads = await withScanSpy(async (seen) => {
    const outcome = await sweepEvaluationsYielding(0);
    assert.equal(outcome.complete, true);
    assert.equal(outcome.failed, 0);
    assert.equal(outcome.written, written);
    return seen;
  });
  const yieldedRows = storedRunFacts();
  for (const id of ids) {
    assert.deepEqual(yieldedRows.get(id), syncRows.get(id), 'same baseline and same score as before');
    assert.equal(reads.get(id), 2, 'one look at whether it was a run, one full reading; no baseline reread');
  }
});

test('the event loop gets turns during a sweep over many runs', async () => {
  const owner = person();
  const base = Date.now() - 6 * DAY;
  for (let i = 0; i < 30; i += 1) run(owner, base + i * 2 * 60 * MIN, 30, 2);

  let turns = 0;
  let longest = 0;
  let last = performance.now();
  let running = true;
  const ticker = (): void => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    turns += 1;
    if (running) setImmediate(ticker);
  };
  setImmediate(ticker);
  const outcome = await withScanSpy(() => sweepEvaluationsYielding(0), 2);
  running = false;
  assert.equal(outcome.complete, true);
  assert.ok(turns >= 5, `the loop turned ${turns} times`);
  assert.ok(longest < 200, `the longest block was ${Math.round(longest)} ms`);
});

test('a second sweep while one runs does nothing', async () => {
  const owner = person();
  run(owner, Date.now() - DAY, 30, 2);
  await withScanSpy(async () => {
    // Slow reads: the first sweep gives the loop a turn before it ends, and the second call comes in there.
    const first = sweepEvaluationsYielding(0);
    const second = await sweepEvaluationsYielding(0);
    assert.equal(second.complete, false);
    assert.equal(second.written, 0);
    assert.equal((await first).complete, true);
  }, 20);
});

test('sweepStart: two weeks without a record, a little before the last completed sweep with one', () => {
  const now = Date.now();
  assert.equal(sweepStart(now), now - 14 * DAY);
  db.prepare(`INSERT INTO evaluation_sweep_state (key, value) VALUES ('completed_at', ?), ('rubric_version', ?)`)
    .run(now - 2 * 60 * MIN, RUBRIC_VERSION);
  assert.equal(lastCompletedSweep(), now - 2 * 60 * MIN);
  assert.equal(sweepStart(now), now - 3 * 60 * MIN);
  assert.equal(sweepStart(now, now - 20 * MIN), now - 80 * MIN, 'the in-memory time wins');
  db.prepare(`UPDATE evaluation_sweep_state SET value = ? WHERE key = 'completed_at'`).run(now - 30 * DAY);
  assert.equal(sweepStart(now), now - 14 * DAY, 'never further back than two weeks');
  db.prepare(`UPDATE evaluation_sweep_state SET value = ? WHERE key = 'rubric_version'`).run(RUBRIC_VERSION + 1);
  db.prepare(`UPDATE evaluation_sweep_state SET value = ? WHERE key = 'completed_at'`).run(now - MIN);
  assert.equal(lastCompletedSweep(), null, 'new rules score the last days again');
});

/** Waits until the watch's tick has swept and asked. */
async function tickAndWait(ms: number): Promise<void> {
  const done = new Promise<void>((resolve) => { resolveAsked = resolve; });
  mock.timers.tick(ms);
  await done;
}
let resolveAsked: () => void = () => {};

test('a restart does not read the old runs again; a failed unit is tried again after it', async () => {
  const owner = person();
  const old = [run(owner, Date.now() - 4 * DAY, 30, 2), run(owner, Date.now() - 3 * DAY, 30, 2)];
  const fresh = run(owner, Date.now() - 50 * MIN, 30, 2);
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  resetBootWorkForTests();
  releaseBootWork();
  const start = (): (() => void) => watchEvaluations({ ask: async () => { resolveAsked(); } });
  try {
    // First boot: nothing recorded, the two weeks are read; one unit fails, so nothing is recorded.
    const real = dbApi.scanMissionEvents.bind(dbApi);
    dbApi.scanMissionEvents = ((missionId: string, scan: Parameters<typeof real>[1]) => {
      if (missionId === old[0]) throw new Error('disk hiccup');
      return real(missionId, scan);
    }) as typeof dbApi.scanMissionEvents;
    const logged = mock.method(console, 'error', () => {});
    let stop = start();
    await tickAndWait(30_000);
    stop();
    logged.mock.restore();
    dbApi.scanMissionEvents = real;
    assert.equal(lastCompletedSweep(), null, 'a sweep with a failed unit is not recorded');

    // Second boot: reads everything again (the failed one included) and records.
    await withScanSpy(async (reads) => {
      stop = start();
      await tickAndWait(30_000);
      stop();
      for (const id of [...old, fresh]) assert.ok((reads.get(id) ?? 0) >= 2, 'every run was listed and read again');
    });
    assert.ok(lastCompletedSweep() !== null);
    assert.ok(storedRunFacts().has(old[0]!), 'the unit that failed was scored by the next boot');

    // Third boot: only what ended since the record (minus its overlap) is looked at.
    await withScanSpy(async (reads) => {
      stop = start();
      await tickAndWait(30_000);
      stop();
      // An old run is no longer listed or scored; it is read at most once, as one of the fresh run's baseline samples.
      for (const id of old) assert.ok((reads.get(id) ?? 0) <= 1, `an old run was read ${reads.get(id)} times after a restart`);
      assert.ok((reads.get(fresh) ?? 0) >= 1, 'a run inside the overlap still is');
    });
  } finally {
    mock.timers.reset();
  }
});

test('nothing sweeps before the boot work is allowed, and a stopped watch cuts a sweep off unrecorded', async () => {
  const owner = person();
  for (let i = 0; i < 12; i += 1) run(owner, Date.now() - (i + 2) * 60 * MIN, 30, 2);
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  resetBootWorkForTests();
  const turns = async (n: number): Promise<void> => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  try {
    let asked = 0;
    const stop = watchEvaluations({ ask: async () => { asked += 1; } });
    mock.timers.tick(60 * 60_000);
    await turns(3);
    assert.equal(asked, 0);
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM evaluations`).get() as { n: number }).n, 0, 'the first view is not competed with');
    await withScanSpy(async () => {
      releaseBootWork();
      mock.timers.tick(30_000); // the sweep starts and, its reads being slow, gives the loop a turn
      stop();
      await turns(100);
    }, 20);
    assert.equal(lastCompletedSweep(), null, 'a cut-off sweep is not recorded');
    assert.equal(asked, 0, 'and asks no model');
  } finally {
    mock.timers.reset();
    resetBootWorkForTests();
    releaseBootWork();
  }
});
