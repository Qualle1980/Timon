import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import express from 'express';

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-project-delete-')));
process.env.TIMON_HOME = join(root, 'home');
mkdirSync(process.env.TIMON_HOME);
process.env.TIMON_AGENT_TRASH_ENABLED = '1';
const { db, dbApi } = await import('./db.js');
const { upsertAgent, getAgent } = await import('./agent.js');
const { listAgentTrash } = await import('./agent-trash.js');
const { setMainAgentName } = await import('./main-agent.js');
const { requestProjectDelete, PROJECT_DELETE_TOOL } = await import('./general-project-delete.js');
const { buildProtectionContext, requestPathDelete } = await import('./general-path-delete.js');
const { nodeDisk } = await import('./path-delete-rules.js');
const { listPending, resolvePermission, PERSON_ONLY_TOOLS, replaysLateAnswer } = await import('./permissions.js');
const { personOnlyReason } = await import('./general/person-only.js');
const { generalRouteAllowed } = await import('./general/guard.js');
const { registerProjectDeleteRoutes } = await import('./plugins-bundled/general/project-delete-routes.js');
const { resetTrashGuardForTest } = await import('./trash-guard.js');

// A loss stops its drive until the daemon restarts: no test inherits the stop of another.
beforeEach(() => resetTrashGuardForTest());

const agent = 'Jarvis';
upsertAgent({ name: agent, system_prompt: 'General', config: { backend: 'grok', model: 'grok-4.6', role: 'orchestrator' } });
setMainAgentName(agent);
const missionId = randomUUID();
dbApi.createMission(missionId, agent, 'the General');
const general = { agent, missionId };
const pending = () => listPending(missionId).filter((card) => card.tool_name === PROJECT_DELETE_TOOL);

function context(asking?: Parameters<typeof buildProtectionContext>[0], ownProject?: string) {
  return { ...buildProtectionContext(asking, ownProject), env: {}, home: join(root, 'users', 'test-user') };
}

function fixture(slug: string, cwd: string | null = null): string {
  dbApi.upsertProject(slug, { name: `Project ${slug}`, cwd });
  return slug;
}

async function reply(id: string, behavior: 'allow' | 'deny'): Promise<string> {
  const prior = new Set(answers());
  assert.ok(resolvePermission(id, { behavior }, 'user'));
  for (let i = 0; i < 250; i++) {
    const next = answers().find((answer) => !prior.has(answer));
    if (next) return next;
    await setTimeout(30);
  }
  assert.fail('The General did not receive a result.');
}

function answers(): string[] {
  return dbApi.listMessagesForMission(missionId).map((m) => String(m.payload)).filter((body) => body.includes('PROJECT-DELETE-ANSWER'));
}

async function withRoute(run: (call: (body: object, mission?: string) => Promise<Response>) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = req.header('X-Test-Mission');
    if (id === 'daemon') req.auth = { kind: 'daemon-token', user: null, isSuperadmin: true };
    else if (id) req.auth = {
      kind: 'api-token', user: null, actorId: 'owner', isSuperadmin: true, missionId: id, permissions: ['kanban:write'],
    } as typeof req.auth;
    next();
  });
  registerProjectDeleteRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    await run((body, mission) => fetch(`http://127.0.0.1:${port}/api/general/project-delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(mission ? { 'X-Test-Mission': mission } : {}) },
      body: JSON.stringify(body),
    }));
  } finally { server.close(); }
}

test('one person-only card removes 24 projects and trashes 68 agents with their folders and lessons kept', async () => {
  assert.ok(PERSON_ONLY_TOOLS.has(PROJECT_DELETE_TOOL));
  assert.equal(personOnlyReason(PROJECT_DELETE_TOOL, {}), 'delete');
  assert.equal(replaysLateAnswer(PROJECT_DELETE_TOOL), false);
  assert.ok(generalRouteAllowed('POST', '/api/general/project-delete'));
  const folders = Array.from({ length: 24 }, (_, i) => mkdtempSync(join(root, `folder-${i}-`)));
  const slugs = folders.map((cwd, i) => fixture(`bulk-${i}`, cwd));
  const names = Array.from({ length: 68 }, (_, i) => {
    const name = `helper-${i}`;
    upsertAgent({ name, system_prompt: 'Helper', config: { backend: 'grok', model: 'grok-4.6', project: slugs[i % slugs.length], role: 'coder' } });
    return name;
  });
  dbApi.insertLearning({ project: slugs[0], kind: 'observation', text: 'Keep this learning.' });
  db.prepare(`INSERT INTO lesson_candidates (key, event, task_id, project, facts, state, tier, created_at, updated_at)
    VALUES ('keep-this', 'review', 'task', ?, '{}', 'written', 'observed', 1, 1)`).run(slugs[0]);
  const worker = randomUUID();
  dbApi.createMission(worker, 'unrelated-worker', 'worker');
  await withRoute(async (call) => {
    const body = { slugs, reason: 'Finished test work' };
    assert.equal((await call(body)).status, 401);
    assert.equal((await call(body, 'daemon')).status, 403);
    assert.equal((await call(body, worker)).status, 403);
    assert.equal((await call({ ...body, force: true }, missionId)).status, 400);
    const response = await call(body, missionId);
    assert.equal(response.status, 202);
    const [card] = pending();
    assert.equal(pending().length, 1);
    const input = card.input as { items: { agents: number; state: string }[] };
    assert.equal(input.items.length, 24);
    assert.equal(input.items.reduce((total, item) => total + item.agents, 0), 68);
    assert.ok(input.items.every((item) => item.state === 'keep'));
    assert.equal((await requestProjectDelete(general, [...slugs].reverse(), false, 'duplicate')).status, 'waiting_for_person');
    assert.equal(pending().length, 1);
    assert.ok(slugs.every((slug) => dbApi.getProjectRow(slug)));
    assert.match(await reply(card.id, 'allow'), /bulk-23: removed/);
  });
  assert.ok(slugs.every((slug) => !dbApi.getProjectRow(slug)));
  assert.ok(folders.every((folder) => existsSync(folder)));
  assert.ok(names.every((name) => !getAgent(name)));
  const trashed = new Set(listAgentTrash().map((entry) => entry.name));
  assert.ok(names.every((name) => trashed.has(name)));
  assert.equal(dbApi.listRawLearnings(slugs[0]).length, 1);
  assert.ok(db.prepare("SELECT 1 FROM lesson_candidates WHERE key = 'keep-this'").get());
  const audit = dbApi.listAuditLog();
  assert.ok(audit.some(({ action }) => action === 'project_delete.requested'));
  assert.equal(audit.filter(({ action }) => action === 'project_delete.removed').length, 24);
});

test('folder moves happen before unregistering and failures or false success leave that project listed', async () => {
  const ok = mkdtempSync(join(root, 'ok-'));
  const bad = mkdtempSync(join(root, 'bad-'));
  const lying = mkdtempSync(join(root, 'lying-'));
  const gone = join(root, 'missing-before-review');
  const slugs = [fixture('move-ok', ok), fixture('move-fails', bad), fixture('move-lies', lying), fixture('already-missing', gone)];
  const moves: string[] = [];
  const deps: NonNullable<Parameters<typeof requestProjectDelete>[4]> = {
    context,
    git: async () => ['dubiousOwnership'],
    preflight: async (items) => items.map(({ path }) => ({ path, ok: true })),
    trash: async ([item]) => {
      moves.push(item.path);
      if (item.path === bad) return [{ path: bad, ok: false, error: 'Recycle Bin rejected it' }];
      if (item.path === ok) {
        assert.ok(dbApi.getProjectRow(slugs[0]));
        renameSync(ok, join(root, 'fake-recycle-bin'));
      }
      return [{ path: item.path, ok: true }];
    },
  };
  const result = await requestProjectDelete(general, slugs, true, 'Recycle these folders', deps);
  assert.equal(result.status, 'waiting_for_person', JSON.stringify(result));
  assert.deepEqual(moves, []);
  assert.match(JSON.stringify(pending()[0].input), /dubiousOwnership/);
  const answer = await reply(result.request_id, 'allow');
  assert.match(answer, /move-fails: Recycle Bin rejected it/);
  assert.match(answer, /move-lies: .*could not be verified gone/);
  assert.match(answer, /already-missing: removed.*already missing/);
  assert.deepEqual(moves, [ok, bad, lying]);
  assert.ok(!dbApi.getProjectRow(slugs[0]) && !dbApi.getProjectRow(slugs[3]));
  assert.ok(dbApi.getProjectRow(slugs[1]) && dbApi.getProjectRow(slugs[2]));
});

test('a working folder that vanished without a record keeps its project listed and reaches the person (Wrong: the project is removed as if its folder lay in the Recycle Bin)', async () => {
  const folder = mkdtempSync(join(root, 'vanishes-'));
  const slug = fixture('move-loses', folder);
  const result = await requestProjectDelete(general, [slug], true, 'Recycle this folder', {
    context,
    git: async () => [],
    preflight: async (items) => items.map(({ path }) => ({ path, ok: true })),
    trash: async ([item]) => {
      rmSync(item.path, { recursive: true, force: true });
      return [{ path: item.path, ok: false, lost: true as const, error: 'the path is gone but the Recycle Bin holds no record of it: it may have been deleted for good' }];
    },
  });
  assert.equal(result.status, 'waiting_for_person', JSON.stringify(result));
  const answer = await reply(result.request_id, 'allow');
  assert.match(answer, /move-loses: THE WORKING FOLDER IS GONE WITHOUT A RECORD IN THE RECYCLE BIN/);
  assert.match(answer, /tell the person now/);
  assert.ok(dbApi.getProjectRow(slug), 'the project stays listed');
  const alert = dbApi.listNotifications({ limit: 200 }).find((n) => n.source === 'trash' && (n.body ?? '').includes(folder));
  assert.ok(alert, 'the person is told');
  assert.equal(alert.urgent, 1);
});

test('a decline leaves a missing-folder project registered and a disconnected drive is identified', async () => {
  const stored = fixture('declined', join(root, 'unplugged'));
  const review = await requestProjectDelete(general, [stored], false, 'Check decline');
  assert.equal(review.status, 'waiting_for_person');
  assert.match(await reply(review.request_id, 'deny'), /declined/);
  assert.ok(dbApi.getProjectRow(stored));
  const ctx = { ...buildProtectionContext(general), platform: 'win32' as const };
  const drive = await requestProjectDelete(general, ['usb'], true, 'Check drive', {
    context: () => ctx,
    project: () => ({ slug: 'usb', name: 'USB project', cwd: 'X:\\usb', created_at: 1 }),
    disk: { ...nodeDisk, lstat: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } },
  });
  assert.equal(drive.status, 'refused');
  assert.match(drive.refused[0].reason, /drive is unavailable/i);
});

test('Timon, the main agent, running missions, running tasks and nested registered projects are protected', async () => {
  const cwd = mkdtempSync(join(root, 'parent-'));
  const child = join(cwd, 'child');
  mkdirSync(child);
  fixture('parent', cwd);
  fixture('child', child);
  fixture('timon');
  fixture('seat-project');
  fixture('mission-project');
  fixture('task-project');
  upsertAgent({ name: agent, system_prompt: 'General', config: { backend: 'grok', model: 'grok-4.6', role: 'orchestrator', project: 'seat-project' } });
  const worker = randomUUID();
  dbApi.createMission(worker, 'other-worker', 'Running mission');
  dbApi.setMissionMemoryProject(worker, 'mission-project');
  const task = randomUUID();
  dbApi.createTask(task, 'Running task', 'other-worker', { project: 'task-project' });
  dbApi.setTaskStatusOnly(task, 'IN_PROGRESS');
  const deps = { context, git: async () => [], preflight: async () => [] };
  const ordinary = await requestPathDelete(general, [child], 'Attempt ordinary delete', deps);
  assert.equal(ordinary.status, 'refused');
  assert.match(ordinary.refused[0].reason, /project_delete/);
  const result = await requestProjectDelete(general, ['timon', 'seat-project', 'mission-project', 'task-project', 'parent'], true, 'Check protections', deps);
  assert.equal(result.status, 'refused');
  assert.deepEqual(result.refused.map(({ slug }) => slug), ['timon', 'seat-project', 'mission-project', 'task-project', 'parent']);
  assert.match(result.refused[1].reason, /main agent/);
  assert.match(result.refused[2].reason, /running/);
  assert.match(result.refused[3].reason, /running/);
  assert.match(result.refused[4].reason, /holds a registered Timon project/);
  assert.equal(pending().length, 0);
});

test('work and protected content added after approval was requested prevent removal', async () => {
  const a = mkdtempSync(join(root, 'new-work-'));
  const b = mkdtempSync(join(root, 'new-repo-'));
  const slugs = [fixture('new-work', a), fixture('new-repo', b)];
  let moves = 0;
  const result = await requestProjectDelete(general, slugs, true, 'Review them', {
    context,
    git: async () => [],
    preflight: async (items) => items.map(({ path }) => ({ path, ok: true })),
    trash: async () => { moves++; return []; },
  });
  assert.equal(result.status, 'waiting_for_person', JSON.stringify(result));
  const task = randomUUID();
  dbApi.createTask(task, 'Started while awaiting approval', 'other-worker', { project: slugs[0] });
  dbApi.setTaskStatusOnly(task, 'IN_PROGRESS');
  mkdirSync(join(b, '.git'));
  writeFileSync(join(b, '.git', 'HEAD'), 'ref: refs/heads/main');
  const resultText = await reply(result.request_id, 'allow');
  assert.match(resultText, /new-work: .*running/);
  assert.match(resultText, /new-repo: .*holds something now/);
  assert.equal(moves, 0);
  assert.ok(slugs.every((slug) => dbApi.getProjectRow(slug)));
});

test('the General removes the project its own conversation is opened on, not one another conversation works in', async () => {
  fixture('own-chat');
  dbApi.setMissionMemoryProject(missionId, 'own-chat');
  const result = await requestProjectDelete(general, ['own-chat'], false, 'From its own chat');
  assert.equal(result.status, 'waiting_for_person', JSON.stringify(result));
  assert.match(await reply(result.request_id, 'allow'), /own-chat: removed/);
  assert.equal(dbApi.getProjectRow('own-chat'), undefined);
  fixture('other-chat');
  const other = randomUUID();
  dbApi.createMission(other, agent, 'Another conversation');
  dbApi.setMissionMemoryProject(other, 'other-chat');
  assert.equal((await requestProjectDelete(general, ['other-chat'], false, 'Busy elsewhere')).status, 'refused');
});

test('a project folder goes with its own repository, but not a linked worktree, a shared or a nested repository', async () => {
  const make = (slug: string, build: (dir: string) => void): string => {
    const dir = mkdtempSync(join(root, `${slug}-`));
    build(dir);
    return fixture(slug, dir);
  };
  const repo = (dir: string) => { mkdirSync(join(dir, '.git')); writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main'); };
  const own = make('own-repo', repo);
  const linked = make('linked-tree', (dir) => writeFileSync(join(dir, '.git'), 'gitdir: elsewhere'));
  const shared = make('shared-repo', (dir) => { repo(dir); mkdirSync(join(dir, '.git', 'worktrees', 'part'), { recursive: true }); });
  const nested = make('nested-repo', (dir) => { mkdirSync(join(dir, 'inner')); repo(join(dir, 'inner')); });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const deps = {
    context,
    git: async () => ['localCommits' as const],
    preflight: async (items: { path: string }[]) => items.map(({ path }) => ({ path, ok: true })),
    trash: async (items: { path: string }[]) => items.map(({ path }, i) => { renameSync(path, join(bin, `moved-${i}`)); return { path, ok: true }; }),
  };
  const refused = await requestProjectDelete(general, [linked, shared, nested], true, 'Folders too', deps);
  assert.equal(refused.status, 'refused');
  assert.equal(refused.refused.length, 3);
  assert.match(refused.refused[0].reason, /linked git worktree/);
  assert.match(refused.refused[1].reason, /other git worktrees still use/);
  assert.match(refused.refused[2].reason, /holds a git repository/);
  const folder = dbApi.getProjectRow(own)!.cwd!;
  assert.equal((await requestPathDelete(general, [folder], 'Ordinary delete', deps)).status, 'refused');
  const asked = await requestProjectDelete(general, [own], true, 'Folder too', deps);
  assert.equal(asked.status, 'waiting_for_person', JSON.stringify(asked));
  assert.match(await reply(asked.request_id, 'allow'), /own-repo: removed.*verified gone/);
  assert.equal(existsSync(folder), false);
  assert.equal(dbApi.getProjectRow(own), undefined);
});
