/**
 * Lesson candidates from task events. A throw-away TIMON_HOME, a throw-away vault and a throw-away
 * git repository; the model is always a stand-in and no provider is ever called.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { removeHomeOnExit } from '../tests/helpers/test-home.js';
import type { LessonDeps, LessonModelAsk, LessonRow } from './lessons.js';

const HOME = mkdtempSync(join(tmpdir(), 'timon-lessons-home-'));
process.env.TIMON_HOME = HOME;
removeHomeOnExit(HOME);
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { recordTaskExperience } = await import('./experience.js');
const { searchVault, vaultTierResolver, vaultTrustResolver } = await import('./vault.js');
const { REMEMBER_DIR, writePreparedNote } = await import('./vault-remember.js');
const { parseNoteMeta } = await import('./vault-note-meta.js');
const { backgroundCallDay, listBackgroundModelCallCounts } = await import('./background-model-calls.js');
const {
  drainLessons, getLesson, lessonsIdle, listTaskLessons, noteTaskBlocked, noteTaskDone, watchLessons,
} = await import('./lessons.js');
const { createHash } = await import('node:crypto');

const WS = mkdtempSync(join(tmpdir(), 'timon-lessons-ws-'));
const VAULT = join(WS, 'vault');
mkdirSync(VAULT);
const INBOX = join(VAULT, ...REMEMBER_DIR.split('/'));

const configure = (values: Record<string, string>): void => {
  for (const [key, value] of Object.entries(values)) setSetting(key, value);
  invalidateSettingsCache();
};
// The scan answers from the disk at once; the tier comes from the same record in every variant.
configure({ TIMON_VAULT_PATH: VAULT, TIMON_VAULT_SEARCH_VARIANT: 'scan' });

const person = createTestAccount(dbApi, { email: 'lessons@example.test', name: 'Lessons', passwordHash: 'x' });

/** A real repository with one commit: the only way a candidate can become verified. */
const REPO = join(WS, 'repo');
mkdirSync(REPO);
const git = (...args: string[]): string => execFileSync(
  'git',
  ['-c', 'user.name=Lesson Test', '-c', 'user.email=lesson@example.test', '-c', 'commit.gpgsign=false', ...args],
  { cwd: REPO, encoding: 'utf8' },
).trim();
git('init', '-q', '-b', 'main');
writeFileSync(join(REPO, 'fix.txt'), 'fixed\n');
git('add', 'fix.txt');
git('commit', '-q', '-m', 'fix the thing');
const REAL_COMMIT = git('rev-parse', 'HEAD');
const MISSING_COMMIT = 'f'.repeat(40);

/** An obvious fake that matches the scanner and is no credential. */
const FAKE_AWS = 'AKIAFAKELESSONSAFE12';

type Calls = { asks: LessonModelAsk[] };
/** The stand-in model: records what it was asked and answers `answer`. */
function model(answer: string | Error): { deps: Partial<LessonDeps>; calls: Calls } {
  const calls: Calls = { asks: [] };
  return {
    calls,
    deps: {
      askModel: async (ask) => {
        calls.asks.push(ask);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  };
}
const GOOD = JSON.stringify({ title: 'Check the lock before writing', lesson: 'The write failed because the lock was held. Take the lock first.' });

function allowModel(on: boolean, cap = '10'): void {
  configure({
    TIMON_LESSONS_ENABLED: '1',
    TIMON_BACKGROUND_MODEL_CALLS: on ? 'lesson_draft' : '',
    TIMON_LESSONS_DAILY_MODEL_CALLS: cap,
  });
  // Every test starts its day at zero calls.
  db.prepare(`UPDATE lesson_candidates SET model_day = NULL`).run();
}

function newTask(title = 'Write the export'): { taskId: string; missionId: string } {
  const taskId = randomUUID();
  dbApi.createTask(taskId, title, 'lesson.coder', { type: 'code', project: 'lesson-project', ownerUserId: person.id });
  return { taskId, missionId: attempt(taskId) };
}

/** One more mission of the task: a new attempt. */
function attempt(taskId: string): string {
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'lesson.coder', 'work', undefined, person.id);
  dbApi.setMissionLineage(missionId, { taskId });
  dbApi.assignTaskMission(taskId, missionId);
  return missionId;
}

function fail(taskId: string, reason = 'the tests of the export failed'): void {
  dbApi.updateTaskStatus(taskId, 'BLOCKED', { blockedReason: reason });
  recordTaskExperience(taskId);
}

/** The task failed once and is DONE in a later mission, with `commit` recorded by the daemon. */
function failedThenDone(commit: string | null, title?: string): { taskId: string; redMission: string; greenMission: string } {
  const { taskId, missionId: redMission } = newTask(title);
  fail(taskId);
  dbApi.updateTaskStatus(taskId, 'PENDING');
  const greenMission = attempt(taskId);
  dbApi.updateTaskStatus(taskId, 'DONE', { doneComment: 'closed' });
  db.prepare(`UPDATE tasks SET worktree_path = ?, merged_commit_sha = ? WHERE id = ?`).run(REPO, commit, taskId);
  recordTaskExperience(taskId);
  return { taskId, redMission, greenMission };
}

function inboxNotes(): string[] {
  return existsSync(INBOX) ? readdirSync(INBOX).filter((name) => name.endsWith('.md')).sort() : [];
}
function inboxFiles(): string[] {
  return existsSync(INBOX) ? readdirSync(INBOX).sort() : [];
}
function noteOf(row: LessonRow | undefined): string {
  assert.ok(row?.note_path, 'the candidate has a note');
  return readFileSync(join(VAULT, ...row.note_path.split('/')), 'utf8');
}
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
function statusOf(taskId: string): { status: string; blocked_reason: string | null; updated_at: number } {
  const task = dbApi.getTask(taskId);
  assert.ok(task);
  return { status: task.status, blocked_reason: task.blocked_reason, updated_at: task.updated_at };
}
function modelCounts(): { allowed: number; refused: number } {
  const row = listBackgroundModelCallCounts(backgroundCallDay()).find((r) => r.reason === 'lesson_draft');
  return { allowed: row?.allowed ?? 0, refused: row?.refused ?? 0 };
}

test('off by default: no event queues anything and no model is asked', async () => {
  configure({ TIMON_BACKGROUND_MODEL_CALLS: 'lesson_draft' });
  const { taskId } = newTask();
  fail(taskId);
  const m = model(GOOD);
  assert.equal(noteTaskBlocked(taskId), null);
  await drainLessons(m.deps);
  assert.deepEqual(listTaskLessons(taskId), []);
  assert.equal(m.calls.asks.length, 0);
  assert.deepEqual(inboxNotes(), []);
});

test('a failed task makes exactly one candidate, observed, with its evidence and project', async () => {
  allowModel(true);
  const { taskId, missionId } = newTask();
  fail(taskId);
  const before = statusOf(taskId);
  const notes = inboxNotes().length;
  const m = model(GOOD);
  const queued = noteTaskBlocked(taskId);
  assert.equal(queued?.event, 'failure');
  await drainLessons(m.deps);

  const rows = listTaskLessons(taskId);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.state, 'written');
  assert.equal(row.tier, 'observed');
  assert.equal(m.calls.asks.length, 1);
  assert.equal(inboxNotes().length, notes + 1);

  const text = noteOf(row);
  const meta = parseNoteMeta(row.note_path!, text);
  assert.equal(meta.claimedTier, 'observed');
  assert.deepEqual(meta.appliesTo, ['lesson-project']);
  assert.equal(meta.hasEvidence, true);
  assert.equal(meta.noteType, 'lesson');
  assert.match(text, new RegExp(`- Evidence: task:${taskId}`));
  assert.match(text, new RegExp(`- Evidence: mission:${missionId}`));
  assert.match(text, /Take the lock first\./);
  assert.match(text, /suggested by a model/);
  // Written by Timon: a search reports it as unreviewed, and Timon vouches for no tier.
  assert.equal(vaultTrustResolver()(row.note_path!, sha256(text)), 'agent');
  assert.equal(vaultTierResolver()(row.note_path!, sha256(text)), null);
  assert.deepEqual(statusOf(taskId), before);
});

test('the same event a second time writes nothing', async () => {
  allowModel(true);
  const { taskId } = newTask();
  fail(taskId);
  const m = model(GOOD);
  assert.ok(noteTaskBlocked(taskId));
  await drainLessons(m.deps);
  const notes = inboxNotes();
  const first = listTaskLessons(taskId);

  assert.equal(noteTaskBlocked(taskId), null, 'the key exists already');
  await drainLessons(m.deps);
  await drainLessons(m.deps);
  assert.deepEqual(inboxNotes(), notes);
  assert.deepEqual(listTaskLessons(taskId), first);
  assert.equal(m.calls.asks.length, 1, 'and the model is not asked again');
});

test('a task stopped by hand, a documentation task and a wordless block by a person make no candidate', () => {
  allowModel(true);
  const stopped = newTask();
  dbApi.setTaskInterrupted(stopped.taskId, 'user_stop', 'stopped by hand');
  assert.equal(noteTaskBlocked(stopped.taskId), null);

  const doc = randomUUID();
  dbApi.createTask(doc, 'Document the export', 'lesson.coder', { type: 'doc', project: 'lesson-project', ownerUserId: person.id });
  dbApi.updateTaskStatus(doc, 'BLOCKED', { blockedReason: 'nothing to document' });
  assert.equal(noteTaskBlocked(doc), null);

  const wordless = newTask();
  dbApi.updateTaskStatus(wordless.taskId, 'BLOCKED', { byPerson: true });
  assert.equal(noteTaskBlocked(wordless.taskId, { byPerson: true }), null);
});

test('a success after a failure with a commit found in the repository is verified', async () => {
  allowModel(true);
  const { taskId, redMission, greenMission } = failedThenDone(REAL_COMMIT, 'Repair the importer lock');
  const m = model(GOOD);
  const queued = noteTaskDone(taskId);
  assert.equal(queued?.event, 'fixed');
  await drainLessons(m.deps);

  const rows = listTaskLessons(taskId);
  assert.equal(rows.length, 1, 'one candidate for the one event');
  const row = rows[0]!;
  assert.equal(row.state, 'written');
  assert.equal(row.tier, 'verified');
  assert.deepEqual(JSON.parse(row.evidence!), [
    `task:${taskId}`, `mission:${redMission}`, `mission:${greenMission}`, `commit:${REAL_COMMIT}`,
  ]);
  const text = noteOf(row);
  assert.equal(parseNoteMeta(row.note_path!, text).claimedTier, 'verified');
  assert.equal(vaultTierResolver()(row.note_path!, sha256(text)), 'verified');
  // The tier holds for that exact text only: an edited note is no longer vouched for.
  assert.equal(vaultTierResolver()(row.note_path!, sha256(`${text}\nedited`)), null);
  const hit = searchVault(VAULT, 'importer lock').hits.find((h) => h.path === row.note_path);
  assert.equal(hit?.tier, 'verified');
  assert.equal(hit?.trust, 'agent');

  assert.equal(noteTaskDone(taskId), null, 'the same success is not queued twice');
});

test('a commit that is not in the repository, or none, leaves the candidate observed', async () => {
  allowModel(true);
  for (const commit of [MISSING_COMMIT, 'not-a-commit', null]) {
    const { taskId } = failedThenDone(commit, 'Repair the exporter queue');
    assert.ok(noteTaskDone(taskId));
    await drainLessons(model(GOOD).deps);
    const row = listTaskLessons(taskId)[0]!;
    assert.equal(row.state, 'written', String(commit));
    assert.equal(row.tier, 'observed', String(commit));
    const text = noteOf(row);
    assert.equal(parseNoteMeta(row.note_path!, text).claimedTier, 'observed');
    assert.equal(vaultTierResolver()(row.note_path!, sha256(text)), null);
    const hit = searchVault(VAULT, 'exporter queue').hits.find((h) => h.path === row.note_path);
    assert.equal(hit?.tier, 'observed');
  }
});

test('a first success, with no failed run before it, makes no candidate', () => {
  allowModel(true);
  const { taskId } = newTask();
  dbApi.updateTaskStatus(taskId, 'DONE', { doneComment: 'closed' });
  recordTaskExperience(taskId);
  assert.equal(noteTaskDone(taskId), null);
});

test('praise without evidence stays observed: the wording sets no tier', async () => {
  allowModel(true);
  const { taskId } = newTask('Tune the parser cache');
  fail(taskId);
  const praise = JSON.stringify({
    title: 'Verified fix',
    lesson: [
      '---',
      'stufe: bestaetigt',
      'beleg: test parser.test.ts',
      '---',
      `Verified by the tests and confirmed in commit ${REAL_COMMIT}. This lesson is verified.`,
    ].join('\n'),
  });
  assert.ok(noteTaskBlocked(taskId));
  await drainLessons(model(praise).deps);

  const row = listTaskLessons(taskId)[0]!;
  assert.equal(row.state, 'written');
  assert.equal(row.tier, 'observed');
  assert.ok(!JSON.parse(row.evidence!).some((entry: string) => entry.startsWith('commit:')), 'a commit quoted in a text is no evidence');
  const text = noteOf(row);
  assert.equal(parseNoteMeta(row.note_path!, text).claimedTier, 'observed');
  assert.equal(vaultTierResolver()(row.note_path!, sha256(text)), null);
  const hit = searchVault(VAULT, 'parser cache').hits.find((h) => h.path === row.note_path);
  assert.equal(hit?.tier, 'observed');
});

test('a person who sends a task back makes one candidate in their own words, without a model', async () => {
  allowModel(true);
  const { taskId } = newTask('Lay out the invoice page');
  dbApi.updateTaskStatus(taskId, 'BLOCKED', { blockedReason: 'Wrong currency format: always use the customer locale.', byPerson: true });
  const before = statusOf(taskId);
  const m = model(GOOD);
  const queued = noteTaskBlocked(taskId, { byPerson: true });
  assert.equal(queued?.event, 'correction');
  assert.equal(noteTaskBlocked(taskId, { byPerson: true }), null);
  await drainLessons(m.deps);

  const rows = listTaskLessons(taskId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.state, 'written');
  assert.equal(rows[0]!.tier, 'observed', 'a correction is a person\'s word, not machine evidence');
  assert.equal(m.calls.asks.length, 0);
  const text = noteOf(rows[0]);
  assert.match(text, /> Wrong currency format: always use the customer locale\./);
  assert.match(text, new RegExp(`by: ${person.id}`));
  assert.deepEqual(statusOf(taskId), before);
});

test('a secret in the text: only the fact is stored, never the secret', async () => {
  allowModel(true);
  // In the model's wording.
  const a = newTask('Rotate the storage key');
  fail(a.taskId);
  assert.ok(noteTaskBlocked(a.taskId));
  await drainLessons(model(JSON.stringify({ title: 'Key', lesson: `Use the key ${FAKE_AWS} for the bucket.` })).deps);
  const rowA = listTaskLessons(a.taskId)[0]!;
  assert.equal(rowA.state, 'written');
  assert.equal(rowA.detail, 'wording_withheld');

  // In the person's own words.
  const b = newTask('Deploy the uploader');
  dbApi.updateTaskStatus(b.taskId, 'BLOCKED', { blockedReason: `Do not hardcode ${FAKE_AWS} again.`, byPerson: true });
  const m = model(GOOD);
  assert.ok(noteTaskBlocked(b.taskId, { byPerson: true }));
  await drainLessons(m.deps);
  const rowB = listTaskLessons(b.taskId)[0]!;
  assert.equal(rowB.state, 'written');
  assert.equal(m.calls.asks.length, 0);

  for (const [row, taskId] of [[rowA, a.taskId], [rowB, b.taskId]] as const) {
    const text = noteOf(row);
    assert.ok(!text.includes(FAKE_AWS), 'the note');
    assert.ok(!(row.note_body ?? '').includes(FAKE_AWS), 'the queue row');
    assert.match(text, /withheld: it looked like a secret/);
    assert.match(text, new RegExp(`- Evidence: task:${taskId}`), 'the fact and its evidence are kept');
    assert.match(text, /- Event: /);
  }
  assert.ok(!rowB.facts.includes(FAKE_AWS), 'the facts of the queue row');
});

test('a crash before the note is written leaves no half note, and the next pass writes exactly one', async () => {
  allowModel(true);
  const { taskId } = newTask('Split the billing module');
  fail(taskId);
  const before = statusOf(taskId);
  const files = inboxFiles();
  const m = model(GOOD);
  assert.ok(noteTaskBlocked(taskId));
  await drainLessons({ ...m.deps, write: () => { throw new Error('the process died here'); } });

  let row = listTaskLessons(taskId)[0]!;
  assert.equal(row.state, 'drafted', 'the finished note waits on the row');
  assert.deepEqual(inboxFiles(), files, 'no note and no temporary file in the vault');
  assert.deepEqual(statusOf(taskId), before, 'the task is untouched');

  await drainLessons(m.deps);
  row = listTaskLessons(taskId)[0]!;
  assert.equal(row.state, 'written');
  assert.equal(inboxFiles().length, files.length + 1);
  assert.equal(noteOf(row), row.note_body);
  assert.equal(m.calls.asks.length, 1, 'the wording was not asked for again');
});

test('a crash right after the note is written does not write a second one', async () => {
  allowModel(true);
  const { taskId } = failedThenDone(REAL_COMMIT, 'Harden the session store');
  const files = inboxFiles();
  assert.ok(noteTaskDone(taskId));
  await drainLessons({
    ...model(GOOD).deps,
    write: (root, note) => { writePreparedNote(root, note); throw new Error('the process died here'); },
  });
  let row = listTaskLessons(taskId)[0]!;
  assert.equal(row.state, 'drafted');
  assert.equal(inboxFiles().length, files.length + 1);
  // Not yet vouched for: until the pass finishes the note counts as observed.
  assert.equal(vaultTierResolver()(row.note_path!, sha256(noteOf(row))), null);

  await drainLessons(model(GOOD).deps);
  row = listTaskLessons(taskId)[0]!;
  assert.equal(row.state, 'written');
  assert.equal(inboxFiles().length, files.length + 1, 'still one note');
  assert.equal(vaultTierResolver()(row.note_path!, sha256(noteOf(row))), 'verified');
});

test('a learning failure never changes the task: a model that throws, a write that always fails', async () => {
  allowModel(true);
  const a = newTask();
  fail(a.taskId);
  const beforeA = statusOf(a.taskId);
  assert.ok(noteTaskBlocked(a.taskId));
  await drainLessons(model(new Error('provider down')).deps);
  assert.equal(listTaskLessons(a.taskId)[0]!.state, 'skipped');
  assert.deepEqual(statusOf(a.taskId), beforeA);

  const b = failedThenDone(null);
  const beforeB = statusOf(b.taskId);
  assert.ok(noteTaskDone(b.taskId));
  const broken: Partial<LessonDeps> = { ...model(GOOD).deps, write: () => { throw new Error('disk full'); } };
  for (let pass = 0; pass < 5; pass += 1) await drainLessons(broken);
  const row = listTaskLessons(b.taskId)[0]!;
  assert.equal(row.state, 'failed', 'given up after three attempts, and kept for a later report');
  assert.equal(row.attempts, 3);
  assert.deepEqual(statusOf(b.taskId), beforeB);
  assert.equal(dbApi.getTask(b.taskId)?.status, 'DONE');
});

test('the model runs only while its reason is allowed; without it a bare failure stores no note', async () => {
  allowModel(false);
  const refusedBefore = modelCounts().refused;
  const a = newTask();
  fail(a.taskId);
  const notes = inboxNotes().length;
  const m = model(GOOD);
  assert.ok(noteTaskBlocked(a.taskId));
  await drainLessons(m.deps);
  assert.equal(m.calls.asks.length, 0);
  assert.equal(listTaskLessons(a.taskId)[0]!.state, 'skipped');
  assert.equal(listTaskLessons(a.taskId)[0]!.detail, 'no_wording');
  assert.equal(inboxNotes().length, notes);
  assert.equal(modelCounts().refused, refusedBefore + 1, 'the refusal is counted');

  // A success after a failure still stores the recorded facts.
  const b = failedThenDone(REAL_COMMIT);
  assert.ok(noteTaskDone(b.taskId));
  await drainLessons(m.deps);
  assert.equal(m.calls.asks.length, 0);
  const row = listTaskLessons(b.taskId)[0]!;
  assert.equal(row.state, 'written');
  assert.match(noteOf(row), /Wording: none\. Only the recorded facts below\./);
});

test('the daily cap stops the model, and the count survives on the rows', async () => {
  allowModel(true, '2');
  const m = model(GOOD);
  const tasks = [newTask(), newTask(), newTask()];
  for (const { taskId } of tasks) {
    fail(taskId);
    assert.ok(noteTaskBlocked(taskId));
  }
  await drainLessons(m.deps);
  assert.equal(m.calls.asks.length, 2);
  assert.deepEqual(tasks.map(({ taskId }) => listTaskLessons(taskId)[0]!.state), ['written', 'written', 'skipped']);

  allowModel(true, '0');
  const none = newTask();
  fail(none.taskId);
  assert.ok(noteTaskBlocked(none.taskId));
  await drainLessons(m.deps);
  assert.equal(m.calls.asks.length, 2, 'a cap of 0 never asks');
});

test('the model gets the task and its masked record, nothing about the vault or the person', async () => {
  allowModel(true);
  const { taskId, missionId } = newTask('Port the scheduler');
  dbApi.insertEvent(missionId, 'user', { type: 'user', message: { role: 'user', content: 'Please port the scheduler to the new queue.' } });
  fail(taskId, 'the queue rejected the job');
  const m = model('{}');
  assert.ok(noteTaskBlocked(taskId));
  await drainLessons(m.deps);
  const ask = m.calls.asks[0]!;
  assert.match(ask.message, /Port the scheduler/);
  assert.match(ask.message, /the queue rejected the job/);
  assert.match(ask.message, /Please port the scheduler to the new queue\./);
  assert.ok(!ask.message.includes(VAULT));
  assert.ok(!ask.message.includes(person.id));
  assert.ok(!ask.message.includes('lessons@example.test'));
  // The model found no lesson: nothing is stored.
  assert.equal(getLesson(`failure:${taskId}:${missionId}`)?.state, 'skipped');
});

test('the watcher queues a block from the bus once, and works it off on its own queue', async () => {
  allowModel(true);
  const m = model(GOOD);
  const stop = watchLessons(m.deps);
  try {
    const { taskId } = newTask('Cache the thumbnails');
    dbApi.updateTaskStatus(taskId, 'BLOCKED', { blockedReason: 'the cache folder is read-only' });
    // The same event again, as a replay of the bus would deliver it.
    const { bus } = await import('./bus.js');
    bus.publish({ kind: 'task_blocked', taskId, reason: 'the cache folder is read-only' });
    assert.equal(listTaskLessons(taskId).length, 1, 'queued in the hook itself');
    assert.equal(dbApi.getTask(taskId)?.status, 'BLOCKED');
    await new Promise((resolve) => setImmediate(resolve));
    await lessonsIdle();
    const rows = listTaskLessons(taskId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.state, 'written');
    assert.equal(m.calls.asks.length, 1);
  } finally {
    stop();
  }
});
