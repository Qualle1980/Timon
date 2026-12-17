/**
 * The `unsaved` step and the briefing's "continue" and "unsaved" sections: empty, normal and failing
 * sources, a repository with a hostile configuration, old stored runs.
 *
 * `npm test -- src/unsaved-work.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { gitUnsaved } = await import('./git.js');
const { describeUnsavedOutcome, readUnsavedWork } = await import('./unsaved-work.js');
const { readContinue } = await import('./project-continue.js');
const { collectBriefing, defaultBriefingSources } = await import('./daily-briefing.js');
const { db, dbApi } = await import('./db.js');
const { createWorkdayRun, saveWorkdayRun, getWorkdayRun } = await import('./workday-end-store.js');

type Read = NonNullable<Parameters<typeof readUnsavedWork>[0]['read']>;

const never = (): boolean => false;
const projects = (...slugs: string[]) => () => slugs.map((slug) => ({ slug, cwd: `/x/${slug}` }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'timon-unsaved-'));
}

test('no projects at all: skipped, with no counter', async () => {
  const out = describeUnsavedOutcome(await readUnsavedWork({ stopped: never, projects: () => [], read: async () => ({ state: 'not_git' }) }));
  assert.deepEqual([out.state, out.detail, out.done, out.total, out.result], ['skipped', 'no project is a git repository', null, null, null]);
});

test('projects that are no repository are left out and say so', async () => {
  const out = describeUnsavedOutcome(await readUnsavedWork({ stopped: never, projects: projects('a', 'b'), read: async () => ({ state: 'not_git' }) }));
  assert.equal(out.state, 'skipped');
});

test('normal: unsaved work, a missing remote and an unreadable project are each named', async () => {
  const answers: Record<string, Awaited<ReturnType<Read>>> = {
    '/x/clean': { state: 'ok', uncommitted: 0, unpushed: 0, noRemote: false },
    '/x/dirty': { state: 'ok', uncommitted: 3, unpushed: 2, noRemote: false },
    '/x/local': { state: 'ok', uncommitted: 0, unpushed: null, noRemote: true },
    '/x/broken': { state: 'unreadable', reason: 'timeout' },
  };
  const out = describeUnsavedOutcome(await readUnsavedWork({
    stopped: never, projects: projects('clean', 'dirty', 'local', 'broken'), read: async (cwd) => answers[cwd]!,
  }));
  assert.equal(out.state, 'done');
  assert.equal(out.detail, '1 of 4 project(s) with unsaved work; 1 project(s) without a remote; 1 project(s) could not be read');
  assert.deepEqual([out.done, out.total], [4, 4]);
  assert.deepEqual(out.result!.projects.map((p) => [p.slug, p.state]), [['dirty', 'unsaved'], ['broken', 'unreadable'], ['local', 'unsaved']]);
  assert.equal(out.result!.clean, 1);
});

test('everything saved says so', async () => {
  const out = describeUnsavedOutcome(await readUnsavedWork({
    stopped: never, projects: projects('a', 'b'), read: async () => ({ state: 'ok', uncommitted: 0, unpushed: 0, noRemote: false }),
  }));
  assert.deepEqual([out.state, out.detail], ['done', 'nothing unsaved in 2 project(s)']);
  assert.deepEqual(out.result!.projects, []);
});

test('failing: every repository unreadable is a failed step, never "all saved"; a throwing reader is one unreadable project', async () => {
  const out = describeUnsavedOutcome(await readUnsavedWork({
    stopped: never, projects: projects('a', 'b'), read: async () => { throw new Error('boom'); },
  }));
  assert.equal(out.state, 'failed');
  assert.equal(out.detail, '2 project(s) could not be read');
});

test('a stop ends the reading before the next project', async () => {
  let calls = 0;
  const out = describeUnsavedOutcome(await readUnsavedWork({
    stopped: () => calls >= 1,
    projects: projects('a', 'b', 'c'),
    read: async () => { calls += 1; return { state: 'ok', uncommitted: 1, unpushed: 0, noRemote: false }; },
  }));
  assert.equal(calls, 1);
  assert.equal(out.state, 'timeout');
  assert.match(out.detail, /time limit reached$/);
  assert.deepEqual([out.done, out.total], [1, 3]);
});

test('a stop before the first project says the time limit, not "no repository"', async () => {
  const out = describeUnsavedOutcome(await readUnsavedWork({ stopped: () => true, projects: projects('a'), read: async () => ({ state: 'not_git' }) }));
  assert.deepEqual([out.state, out.detail], ['timeout', 'time limit reached']);
});

test('real git: counts files and commits, no remote is said, nothing in the repository changes', async () => {
  const dir = scratch();
  const remote = scratch();
  try {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'a.txt'), 'one');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    assert.deepEqual(await gitUnsaved(repo), { state: 'ok', uncommitted: 0, unpushed: null, noRemote: true });
    git(remote, 'init', '-q', '--bare');
    git(repo, 'remote', 'add', 'origin', remote);
    // Not on the remote yet: the branch has no remote-tracking copy.
    assert.deepEqual(await gitUnsaved(repo), { state: 'ok', uncommitted: 0, unpushed: 1, noRemote: false });
    git(repo, 'push', '-q', 'origin', 'HEAD');
    git(repo, 'fetch', '-q', 'origin');
    assert.deepEqual(await gitUnsaved(repo), { state: 'ok', uncommitted: 0, unpushed: 0, noRemote: false });
    writeFileSync(join(repo, 'a.txt'), 'two');
    writeFileSync(join(repo, 'b.txt'), 'new');
    const before = git(repo, 'status', '--porcelain');
    assert.equal((await gitUnsaved(repo) as { uncommitted: number }).uncommitted, 2);
    assert.equal(git(repo, 'status', '--porcelain'), before);
    assert.equal(existsSync(join(repo, '.git', 'index.lock')), false);
    assert.deepEqual(await gitUnsaved(dir), { state: 'not_git' });
    assert.deepEqual(await gitUnsaved(join(dir, 'missing')), { state: 'unreadable', reason: 'folder' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
  }
});

test('real git: a repository whose configuration names a program to run never runs it', async () => {
  const dir = scratch();
  try {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'a.txt'), 'one');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    const marker = join(dir, 'ran.txt');
    const script = join(dir, 'mark.cjs');
    writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`);
    const command = `node ${script.replace(/\\/g, '/')}`;
    git(repo, 'config', 'core.fsmonitor', command);
    // Hooks of the repository too: any of them would leave the marker.
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
    for (const name of ['post-index-change', 'pre-commit', 'post-checkout', 'reference-transaction']) {
      writeFileSync(join(repo, '.git', 'hooks', name), `#!/bin/sh\nnode ${script.replace(/\\/g, '/')}\n`, { mode: 0o755 });
    }
    writeFileSync(join(repo, 'b.txt'), 'new');
    const got = await gitUnsaved(repo);
    assert.equal(existsSync(marker), false, 'the configured program was started');
    // Either read, or refused as unreadable: never a silent "clean".
    if (got.state === 'ok') assert.equal(got.uncommitted, 1);
    else assert.equal(got.state, 'unreadable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const DAY = 86_400_000;

function workedOn(slug: string, daysAgo = 1): void {
  dbApi.upsertProject(slug, { kind: 'product', status: 'active', speech: 'ship it' });
  const id = randomUUID();
  dbApi.createMission(id, 'cont.main', 'work');
  dbApi.setMissionMemoryProject(id, slug);
  dbApi.markMissionUserEngaged(id);
  dbApi.finishMission(id, 'completed', 0);
  db.prepare('UPDATE missions SET ended_at = ? WHERE id = ?').run(Date.now() - daysAgo * DAY, id);
}

function openIdea(slug: string, text: string, createdAt = Date.now() - 5 * DAY): number {
  const row = db.prepare(
    `INSERT INTO project_todo (text, project, status, created_at, updated_at) VALUES (?, ?, 'open', ?, ?)`,
  ).run(text, slug, createdAt, createdAt);
  return Number(row.lastInsertRowid);
}

test('continue: finished, open and the stored next step per project worked on lately; none stored says none', () => {
  const now = Date.now();
  workedOn('cont-plan');
  workedOn('cont-bare');
  workedOn('cont-idle', 30);
  const planId = randomUUID();
  db.prepare(`INSERT INTO plans (id, project, title, state, created_at, updated_at) VALUES (?, 'cont-plan', 'Plan', 'open', ?, ?)`)
    .run(planId, now - 3 * DAY, now - 3 * DAY);
  const second = openIdea('cont-plan', 'Second step\nwith detail');
  const first = openIdea('cont-plan', 'First step');
  db.prepare('UPDATE project_todo SET plan_id = ?, plan_pos = ? WHERE id = ?').run(planId, 2, second);
  db.prepare('UPDATE project_todo SET plan_id = ?, plan_pos = ? WHERE id = ?').run(planId, 1, first);
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'finished task', 'cont.main', { type: 'code' });
  dbApi.updateTaskStatus(taskId, 'DONE', { doneComment: 'done' });
  db.prepare('UPDATE tasks SET project = ?, updated_at = ? WHERE id = ?').run('cont-plan', now - DAY / 2, taskId);

  const read = readContinue(now - 2 * DAY, now);
  const plan = read.find((p) => p.slug === 'cont-plan')!;
  assert.deepEqual(plan, { slug: 'cont-plan', finished: 1, open: 2, next: 'First step' });
  assert.deepEqual(read.find((p) => p.slug === 'cont-bare'), { slug: 'cont-bare', finished: 0, open: 0, next: null });
  assert.equal(read.some((p) => p.slug === 'cont-idle'), false, 'nothing was done there for 30 days');
});

test('continue: with no recent work the section is empty, not unavailable', async () => {
  for (const table of ['project_conversations', 'tasks', 'missions']) db.prepare(`DELETE FROM ${table}`).run();
  const b = await collectBriefing(0, Date.now(), { ...defaultBriefingSources, approvals: async () => null, blocked: async () => null,
    missions: async () => null, projects: async () => null, upstream: async () => null, vault: async () => null, unsaved: async () => null });
  const section = b.sections.find((s) => s.key === 'continue')!;
  assert.deepEqual([section.ok, section.count, section.items], [true, 0, []]);
});

function runWithUnsaved(endedAt: number, step: Record<string, unknown>): void {
  const run = createWorkdayRun({ probe: false, startedAt: new Date(endedAt - 60_000).toISOString(), deadlineAt: new Date(endedAt + DAY).toISOString() });
  run.state = 'ready';
  run.endedAt = new Date(endedAt).toISOString();
  Object.assign(run.steps.find((s) => s.id === 'unsaved')!, step);
  saveWorkdayRun(run);
}

test('unsaved section: reads the last evening run; failed says not available; nothing from before the last briefing', async () => {
  const now = Date.now() + 10 * DAY;
  const only = { ...defaultBriefingSources };
  const others = { approvals: async () => null, blocked: async () => null, missions: async () => null, projects: async () => null,
    upstream: async () => null, vault: async () => null };
  const sections = async (since: number) => (await collectBriefing(since, now, { ...only, ...others })).sections.find((s) => s.key === 'unsaved');
  runWithUnsaved(now - DAY / 2, {
    state: 'done', detail: 'x',
    result: { unsaved: { checked: 3, clean: 1, unreadable: 1, noRemote: 1, projects: [
      { slug: 'p1', state: 'unsaved', uncommitted: 2, unpushed: 1, noRemote: false },
      { slug: 'p2', state: 'unreadable', uncommitted: 0, unpushed: null, noRemote: false, reason: 'timeout' },
      { slug: 'p3', state: 'unsaved', uncommitted: 0, unpushed: null, noRemote: true },
    ] } },
  });
  const normal = (await sections(now - DAY))!;
  assert.equal(normal.count, 3);
  assert.deepEqual(normal.structuredItems!.map((i) => i.type), ['unsaved_project', 'unsaved_project', 'unsaved_project']);
  assert.match(normal.items[1]!, /could not be read/);
  assert.equal(await sections(now), undefined, 'the run ended before this briefing period: nothing to report');
  runWithUnsaved(now - DAY / 4, { state: 'failed', detail: '2 project(s) could not be read' });
  const failed = (await sections(now - DAY))!;
  assert.deepEqual([failed.ok, failed.error], [false, '2 project(s) could not be read']);
  runWithUnsaved(now - DAY / 8, { state: 'skipped', detail: 'no project is a git repository' });
  assert.equal(await sections(now - DAY), undefined);
});

test('an old stored run without the unsaved step still loads', () => {
  const run = createWorkdayRun({ probe: false, startedAt: new Date(1_700_000_000_000).toISOString(), deadlineAt: new Date(1_700_007_200_000).toISOString() });
  run.steps = run.steps.filter((s) => s.id !== 'unsaved');
  saveWorkdayRun(run);
  const loaded = getWorkdayRun(run.id)!;
  assert.equal(loaded.steps.some((s) => s.id === 'unsaved'), false);
});

test('a stored unsaved result with junk is cleaned on load', () => {
  const run = createWorkdayRun({ probe: false, startedAt: new Date(1_700_100_000_000).toISOString(), deadlineAt: new Date(1_700_107_200_000).toISOString() });
  Object.assign(run.steps.find((s) => s.id === 'unsaved')!, {
    state: 'done',
    result: { unsaved: { checked: 'x', projects: [{ slug: 5 }, { slug: 'ok', state: 'unsaved', uncommitted: -4, unpushed: 'no', reason: 'evil' }, 'str'] } },
  });
  saveWorkdayRun(run);
  const got = getWorkdayRun(run.id)!.steps.find((s) => s.id === 'unsaved')!.result!.unsaved!;
  assert.equal(got.checked, 0);
  assert.deepEqual(got.projects, [{ slug: 'ok', state: 'unsaved', uncommitted: 0, unpushed: null, noRemote: false }]);
});
