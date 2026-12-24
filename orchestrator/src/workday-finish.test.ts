/**
 * What the evening closes by itself: only old leftovers of projects that are certainly gone or marked
 * as test, with what was there before kept. Temporary TIMON_HOME.
 *
 * `npm test -- src/workday-finish.test.ts`
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';

const { db, dbApi } = await import('./db.js');
const { closeOld, runEveningFinish, projectBackupDir, STALE_AFTER_MS } = await import('./workday-finish.js');
const { finishSince } = await import('./workday-finish-log.js');
const { topSections } = await import('./briefing-top.js');

const NOW = Date.now();
const OLD = NOW - STALE_AFTER_MS - 60_000;

function project(slug: string, kind = 'product'): void {
  dbApi.upsertProject(slug, { kind, status: 'active', speech: 'x' });
}
function removed(slug: string): void {
  dbApi.insertAuditLog({ actor: 'daemon', action: 'project_delete.removed', target: `job-1 ${slug}: removed from Timon; 0 agent(s) moved to agent trash; working folder kept` });
}
function task(id: string, projectSlug: string | null, at = OLD, deps: string[] = []): void {
  dbApi.createTask(id, `Task ${id}`, 'worker', { project: projectSlug, deps });
  db.prepare(`UPDATE tasks SET status = 'BLOCKED', blocked_reason = 'why', done_comment = 'agent words', updated_at = ?, created_at = ? WHERE id = ?`).run(at, at, id);
}
function plan(id: string, projectSlug: string, at = OLD): void {
  db.prepare(`INSERT INTO plans (id, project, title, state, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?)`).run(id, projectSlug, `Plan ${id}`, at, at);
}
function incident(id: string, group: string, at = OLD): void {
  db.prepare(`INSERT INTO supervision_incidents (id, signal, owner_user_id, group_key, state, started_at, updated_at) VALUES (?, 'S1', 'u', ?, 'active', ?, ?)`).run(id, group, at, at);
}
const statusOf = (id: string): string => dbApi.getTask(id)!.status;
const planState = (id: string): string => (db.prepare('SELECT state FROM plans WHERE id = ?').get(id) as { state: string }).state;
const incidentState = (id: string): string => (db.prepare('SELECT state FROM supervision_incidents WHERE id = ?').get(id) as { state: string }).state;

beforeEach(() => {
  db.exec(`DELETE FROM tasks; DELETE FROM plans; DELETE FROM supervision_incidents; DELETE FROM projects; DELETE FROM audit_log; DELETE FROM workday_finish_log; DELETE FROM project_todo`);
});

test('old locks, plans and incidents of removed and test projects are closed, with a note and what was there before', () => {
  removed('gone-app');
  project('try-app', 'test');
  task('a', 'gone-app');
  task('b', 'try-app');
  plan('p', 'gone-app');
  incident('i', 'task:a|verification_cap');
  const closed = closeOld(NOW);
  assert.deepEqual([statusOf('a'), statusOf('b'), planState('p'), incidentState('i')], ['DONE', 'DONE', 'closed', 'resolved']);
  assert.equal(closed.length, 4);
  assert.match(dbApi.getTask('a')!.done_comment!, /agent words[\s\S]*Closed by the evening run/);
  const entry = finishSince(0).find((e) => e.subject === 'a')!;
  assert.deepEqual(entry.before, { status: 'BLOCKED', blocked_reason: 'why', done_comment: 'agent words' });
  assert.ok((db.prepare(`SELECT report_requested_at AS r FROM plans WHERE id = 'p'`).get() as { r: number | null }).r, 'the General is not woken for a report');
});

test('nothing is closed that is young, of a living project, of unknown origin or still awaited', () => {
  project('live-app');
  removed('back-again');
  project('back-again');
  removed('gone-app');
  task('young', 'gone-app', NOW - 60_000);
  task('live', 'live-app');
  task('recreated', 'back-again');
  task('unknown', 'never-heard-of');
  task('none', null);
  task('awaited', 'gone-app');
  task('waiting', 'live-app', OLD, ['awaited']);
  plan('lp', 'live-app');
  incident('li', 'task:live|verification_cap');
  incident('other', 'some.agent');
  assert.deepEqual(closeOld(NOW), []);
  for (const id of ['young', 'live', 'recreated', 'unknown', 'none', 'awaited']) assert.equal(statusOf(id), 'BLOCKED', id);
  assert.equal(planState('lp'), 'open');
  assert.equal(incidentState('li'), 'active');
  assert.equal(incidentState('other'), 'active');
});

test('unsaved work is copied, a paused project is not opened, and a failed half does not stop the other', async () => {
  const root = mkdtempSync(join(tmpdir(), 'timon-finish-'));
  const repo = (name: string): string => {
    const dir = join(root, name);
    execFileSync('git', ['init', '-q', dir]);
    writeFileSync(join(dir, 'a.txt'), name);
    return dir;
  };
  project('work');
  project('film');
  dbApi.insertProjectTodo({ project: 'film', text: 'The film (paused since today)' });
  const projects = () => [{ slug: 'work', cwd: repo('work') }, { slug: 'film', cwd: repo('film') }];
  const r = await runEveningFinish({ stopped: () => false, projects, sameDrive: () => false });
  assert.equal(r.state, 'done', r.detail);
  assert.match(r.detail, /1 project\(s\) secured/);
  assert.deepEqual(finishSince(0).map((e) => [e.kind, e.label]), [['secured', 'work'], ['not_secured', 'film']]);
  const bundles = readdirSync(projectBackupDir()).filter((f) => f.endsWith('.bundle'));
  assert.equal(bundles.length, 1);
  assert.ok(bundles[0]!.startsWith('work-'));
});

/** A repository in a fresh folder with one commit, everything of it only in this folder. */
function committed(root: string, name: string): string {
  const dir = join(root, name);
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, '.gitignore'), 'daten/\n.env\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return dir;
}

/** A clone holds nothing its remote does not. */
function cloned(root: string, name: string): string {
  const dir = join(root, name);
  execFileSync('git', ['clone', '-q', committed(root, `${name}-origin`), dir]);
  return dir;
}

test('a project that could not be copied is named with the reason, and only a clean one has no line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'timon-finish-why-'));
  const plain = join(root, 'plain');
  mkdirSync(plain);
  project('film');
  dbApi.insertProjectTodo({ project: 'film', text: 'The film (paused since today)' });
  const projects = () => [
    { slug: 'plain', cwd: plain }, { slug: 'gone', cwd: join(root, 'missing') },
    { slug: 'film', cwd: committed(root, 'film') }, { slug: 'clean', cwd: cloned(root, 'clean') },
  ];
  const r = await runEveningFinish({ stopped: () => false, projects, sameDrive: () => false });
  const lines = finishSince(0).map((e) => [e.kind, e.label, (e.before as { why?: string }).why]);
  assert.deepEqual(lines, [['not_secured', 'plain', 'no_git'], ['not_secured', 'gone', 'unreadable'], ['not_secured', 'film', 'paused']]);
  assert.match(r.detail, /3 project\(s\) not looked at/);
  const waiting = topSections([], 0).find((s) => s.key === 'night_waiting')!;
  assert.ok(waiting.structuredItems!.some((i) => i.type === 'night_waiting' && i.label === 'plain' && i.why === 'no_git'));
});

test('the line of a copy says how much is not in it, and counts every file left out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'timon-finish-left-'));
  const dir = committed(root, 'studio');
  mkdirSync(join(dir, 'daten'));
  writeFileSync(join(dir, 'daten', 'receipt.txt'), 'x');
  writeFileSync(join(dir, '.env'), 'A=1');
  for (let i = 0; i < 25; i++) writeFileSync(join(dir, `k${i}.pem`), 'x');
  await runEveningFinish({ stopped: () => false, projects: () => [{ slug: 'studio', cwd: dir }], sameDrive: () => false });
  const entry = finishSince(0)[0]!;
  assert.equal(entry.kind, 'secured');
  assert.deepEqual(entry.before, { unchanged: false, leftOut: 25, ignored: 2 });
  assert.equal(entry.reason.match(/\.pem/g)!.length, 20);
  const done = topSections([], 0).find((s) => s.key === 'night_done')!;
  assert.deepEqual(done.structuredItems, [{ type: 'night_done', what: 'secured', label: 'studio', leftOut: 25, ignored: 2 }]);
});

test('nothing of a paused project is closed', () => {
  project('paused-try', 'test');
  task('pt', 'paused-try');
  dbApi.insertProjectTodo({ project: 'paused-try', text: 'Everything here is paused' });
  assert.deepEqual(closeOld(NOW), []);
  assert.equal(statusOf('pt'), 'BLOCKED');
});

test('the briefing is refreshed even when its opening parts cannot be built', async () => {
  const { refreshBriefingSection, localDay, BRIEFING_LATEST_KEY } = await import('./daily-briefing.js');
  const broken = { key: 'mail', ok: true, count: 1, items: [], structuredItems: [null] };
  dbApi.setSetting(BRIEFING_LATEST_KEY, JSON.stringify({ day: localDay(NOW), createdAt: NOW, since: 0, sections: [broken] }));
  assert.equal(await refreshBriefingSection('jobs', NOW), true);
});

test('a task that is not blocked stays, even of a removed project', () => {
  removed('gone-app');
  task('runs', 'gone-app');
  db.prepare(`UPDATE tasks SET status = 'RUNNING' WHERE id = 'runs'`).run();
  assert.deepEqual(closeOld(NOW), []);
  assert.equal(statusOf('runs'), 'RUNNING');
});

test('plans and incidents younger than seven days stay', () => {
  removed('gone-app');
  task('t', 'gone-app', NOW - 60_000);
  plan('young', 'gone-app', NOW - STALE_AFTER_MS + 60_000);
  incident('fresh', 'task:t|verification_cap', NOW - STALE_AFTER_MS + 60_000);
  assert.deepEqual(closeOld(NOW), []);
  assert.equal(planState('young'), 'open');
  assert.equal(incidentState('fresh'), 'active');
});

test('what a plan and an incident were before is kept', () => {
  removed('gone-app');
  task('a', 'gone-app');
  plan('p', 'gone-app');
  incident('i', 'task:a|verification_cap');
  closeOld(NOW);
  const before = (subject: string) => finishSince(0).find((e) => e.subject === subject)!.before;
  assert.deepEqual(before('p'), { state: 'open', report: null, report_requested_at: null });
  assert.deepEqual(before('i'), { state: 'active' });
});

test('a half that fails does not cost the other', async () => {
  removed('gone-app');
  task('a', 'gone-app');
  project('work');
  const dir = mkdtempSync(join(tmpdir(), 'timon-half-'));
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, 'a.txt'), 'x');
  const work = () => [{ slug: 'work', cwd: dir }];
  db.exec(`CREATE TRIGGER fail_close BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'closing broke'); END`);
  try {
    const first = await runEveningFinish({ stopped: () => false, projects: work, sameDrive: () => false });
    assert.equal(first.state, 'failed');
    assert.match(first.detail, /1 project\(s\) secured.*closing broke/);
  } finally {
    db.exec('DROP TRIGGER fail_close');
  }
  const second = await runEveningFinish({ stopped: () => false, projects: () => { throw new Error('list broke'); }, sameDrive: () => false });
  assert.equal(second.state, 'failed');
  assert.match(second.detail, /1 old item\(s\).*list broke/);
  assert.equal(statusOf('a'), 'DONE');
});

test('repositories one folder below the project are copied and read, each under its own name', async () => {
  const root = mkdtempSync(join(tmpdir(), 'timon-finish-below-'));
  const shop = join(root, 'shop');
  mkdirSync(shop);
  committed(shop, 'Shop Backend');
  cloned(shop, 'web');
  mkdirSync(join(shop, 'notes'));
  const film = join(root, 'film');
  mkdirSync(film);
  committed(film, 'cut');
  project('shop');
  project('film');
  dbApi.insertProjectTodo({ project: 'film', text: 'The film (paused since today)' });
  const projects = () => [{ slug: 'shop', cwd: shop }, { slug: 'film', cwd: film }];
  await runEveningFinish({ stopped: () => false, projects, sameDrive: () => false });
  const lines = finishSince(0).map((e) => [e.kind, e.label, e.project]);
  assert.deepEqual(lines, [
    ['secured', 'shop/Shop Backend', 'shop'], ['secured', 'shop/web-origin', 'shop'], ['not_secured', 'film/cut', 'film'],
  ]);
  assert.ok(readdirSync(projectBackupDir()).some((f) => f.startsWith('shop-Shop-Backend-') && f.endsWith('.bundle')));
  const { readUnsavedWork } = await import('./unsaved-work.js');
  const read = await readUnsavedWork({ stopped: () => false, projects: () => [{ slug: 'shop', cwd: shop }] });
  assert.deepEqual([read.notGit, read.result.checked, read.result.clean], [0, 3, 1]);
  // A folder inside a repository is read as that repository: what lies below it is not looked for.
  mkdirSync(join(shop, 'web', 'lib'));
  committed(join(shop, 'web', 'lib'), 'nested');
  const { projectRepositories } = await import('./project-repositories.js');
  const lib = join(shop, 'web', 'lib');
  assert.deepEqual(projectRepositories([{ slug: 'lib', cwd: lib }]), [{ slug: 'lib', project: 'lib', cwd: lib }]);
});
