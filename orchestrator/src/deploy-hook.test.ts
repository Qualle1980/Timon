/**
 * P24.3: post-merge deploy is off by default and never rebuilds without a
 * person's approval. No docker is started here — the rebuild runner is injected.
 * Real-path cases drive `requestPermission` / `resolvePermission` (not only an
 * injected askPerson stub).
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { getHost } from './host/index.js';
import { execFileSync } from 'node:child_process';
import { join, posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { db, dbApi } from './db.js';
import { TIMON_HOME } from './paths.js';
import { invalidateSettingsCache, setSetting, settingBool, SETTINGS } from './settings.js';
import { createTestAccount } from '../tests/helpers/accounts.js';
import '../tests/helpers/paid-license.js';
import { hashSessionToken, SESSION_COOKIE } from './users/session.js';
import { issueMissionApiToken } from './users/api-tokens.js';
import { createDaemonAuthMiddleware } from './plugins-bundled/http/auth.js';
import { registerRoutes as registerSettingsRoutes } from './plugins-bundled/settings/routes.js';
import {
  expirePendingForMission,
  listPending,
  replaysLateAnswer,
  requestPermission,
  resolvePermission,
} from './permissions.js';
import { rememberApproval } from './approval-rules.js';
import {
  readRegularFile,
  snapshotConfigArgs,
  snapshotProblem,
  checkoutIsAt,
  composeArgs,
  composeFile,
  snapshotFiles,
  specialEntryIn,
  prepareDeploySnapshot,
  type DeploySnapshot,
  handleMergeDeploy,
  rebuildAfterApproval,
  type DeployHookPorts,
} from './deploy-hook.js';

const AGENT = 'deploy.witness';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OWNER = createTestAccount(dbApi, {
  email: `deploy-owner-${randomUUID()}@example.test`, name: 'Deploy Owner', passwordHash: 'x', isSuperadmin: true,
});

function seedAgent(cwd: string): void {
  const dir = join(TIMON_HOME, 'agents', AGENT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    name: AGENT, cwd, backend: 'claude', model: 'sonnet',
  }));
}

function linkTaskMission(taskId: string, missionId: string): void {
  db.prepare(`UPDATE tasks SET mission_id = ? WHERE id = ?`).run(missionId, taskId);
  db.prepare(`UPDATE missions SET task_id = ? WHERE id = ?`).run(taskId, missionId);
}

function freshMerge(repoDir: string, ownerUserId?: string | null): { missionId: string; taskId: string } {
  seedAgent(repoDir);
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, 'docker-compose.yml'), 'services: {}\n');
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, 'merge app change', AGENT, { type: 'merge' });
  dbApi.setTaskMergedSha(taskId, SHA);
  dbApi.updateTaskStatus(taskId, 'DONE');
  dbApi.createMission(missionId, AGENT, 'merge', undefined, ownerUserId ?? null);
  dbApi.finishMission(missionId, 'completed', 0);
  linkTaskMission(taskId, missionId);
  return { missionId, taskId };
}

function ports(over: Partial<DeployHookPorts> = {}): DeployHookPorts & { rebuilds: string[]; disposed: () => number } {
  const rebuilds: string[] = [];
  let disposed = 0;
  const fakeSnapshot = (): DeploySnapshot => ({ dir: '/snap/tree', project: 'proj', inputs: 'inputs-a', dispose: () => { disposed += 1; } });
  return {
    rebuilds,
    disposed: () => disposed,
    isEnabled: () => false,
    askPerson: async () => false,
    changedFiles: async () => ['app/src/page.tsx'],
    rebuildService: (_repo, service, _task, _sha, _snap, done) => { rebuilds[rebuilds.length] = service; done(); },
    checkoutIsAt: async () => true,
    snapshot: async () => fakeSnapshot(),
    modelOf: async (snap) => snap.inputs,
    ...over,
  };
}

test.beforeEach(() => {
  setSetting('TIMON_DEPLOY_HOOK_ENABLED', null);
  invalidateSettingsCache();
});

test('rebuildAfterApproval: disabled starts no build', async () => {
  const rebuilds: string[] = [];
  await rebuildAfterApproval({
    enabled: false,
    services: ['app'],
    askPerson: async () => true,
    rebuild: (s) => { rebuilds.push(s); },
  });
  assert.deepEqual(rebuilds, []);
});

test('rebuildAfterApproval: enabled without approval starts no build', async () => {
  const rebuilds: string[] = [];
  await rebuildAfterApproval({
    enabled: true,
    services: ['app', 'channels'],
    askPerson: async () => false,
    rebuild: (s) => { rebuilds.push(s); },
  });
  assert.deepEqual(rebuilds, []);
});

test('rebuildAfterApproval: enabled and approved rebuilds each service', async () => {
  const rebuilds: string[] = [];
  await rebuildAfterApproval({
    enabled: true,
    services: ['app', 'remote'],
    askPerson: async () => true,
    rebuild: (s) => { rebuilds.push(s); },
  });
  assert.deepEqual(rebuilds, ['app', 'remote']);
});

test('a merge DONE starts no build while the deploy hook is off (default)', async () => {
  const repo = join(TIMON_HOME, 'repos', `off-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  const p = ports({ isEnabled: () => false, askPerson: async () => true });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, []);
});

test('enabled without a person approval starts no build', async () => {
  const repo = join(TIMON_HOME, 'repos', `deny-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => false,
  });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, []);
});

test('the restart notice does not wait for the answer to the rebuild card', async () => {
  const repo = join(TIMON_HOME, 'repos', `notice-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo, OWNER.id);
  const logged: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { logged.push(args.join(' ')); };
  let answer: (allow: boolean) => void = () => {};
  const asked = new Promise<void>((reached) => {
    void handleMergeDeploy(missionId, ports({
      isEnabled: () => true,
      changedFiles: async () => ['app/a.ts', 'orchestrator/b.ts'],
      askPerson: () => new Promise<boolean>((resolve) => { answer = resolve; reached(); }),
    }));
  });
  try {
    await asked;
    assert.ok(logged.some((line) => line.includes('orchestrator restart notice')), logged.join('\n'));
  } finally {
    console.log = log;
    answer(false);
  }
});

test('enabled and approved rebuilds the touched docker service once', async () => {
  const repo = join(TIMON_HOME, 'repos', `ok-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  let asked = 0;
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => { asked += 1; return true; },
  });
  await handleMergeDeploy(missionId, p);
  assert.equal(asked, 1);
  assert.deepEqual(p.rebuilds, ['app']);
});

test('TIMON_DEPLOY_HOOK_ENABLED defaults to false and is owned by kanban-code', () => {
  invalidateSettingsCache();
  assert.equal(settingBool('TIMON_DEPLOY_HOOK_ENABLED'), false);
  const def = SETTINGS.find((s) => s.key === 'TIMON_DEPLOY_HOOK_ENABLED');
  assert.equal(def?.owner, '@timon/kanban-code');
  assert.equal(def?.group, 'Infra');
});

test('an agent token cannot switch the deploy hook on', async () => {
  dbApi.createSession({
    userId: OWNER.id, tokenHash: hashSessionToken('deploy-admin-session'), expiresAt: Date.now() + 60_000,
  });
  const missionId = randomUUID();
  dbApi.createMission(missionId, AGENT, 'try enable', undefined, OWNER.id);
  const raw = issueMissionApiToken(missionId);

  const app = express();
  app.use(createDaemonAuthMiddleware({ token: 'deploy-daemon', required: true }));
  app.use(express.json());
  registerSettingsRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const agent = await fetch(`${base}/api/settings/TIMON_DEPLOY_HOOK_ENABLED`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${raw}` },
      body: JSON.stringify({ value: 'true' }),
    });
    assert.equal(agent.status, 403);
    invalidateSettingsCache();
    assert.equal(settingBool('TIMON_DEPLOY_HOOK_ENABLED'), false);

    const daemon = await fetch(`${base}/api/settings/TIMON_DEPLOY_HOOK_ENABLED`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer deploy-daemon' },
      body: JSON.stringify({ value: 'true' }),
    });
    assert.equal(daemon.status, 403);
    invalidateSettingsCache();
    assert.equal(settingBool('TIMON_DEPLOY_HOOK_ENABLED'), false);

    const person = await fetch(`${base}/api/settings/TIMON_DEPLOY_HOOK_ENABLED`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: `${SESSION_COOKIE}=deploy-admin-session`,
      },
      body: JSON.stringify({ value: 'true' }),
    });
    assert.equal(person.status, 200);
    invalidateSettingsCache();
    assert.equal(settingBool('TIMON_DEPLOY_HOOK_ENABLED'), true);
  } finally {
    server.close();
    setSetting('TIMON_DEPLOY_HOOK_ENABLED', null);
    invalidateSettingsCache();
  }
});

test('real path: after mission end the deploy_rebuild card stays answerable; only a person allow rebuilds', async () => {
  const repo = join(TIMON_HOME, 'repos', `real-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo, OWNER.id);
  // Same order as production: mission_complete expiry runs first; the deploy
  // hook asks afterwards. The card must still open and accept a person click.
  expirePendingForMission(missionId);

  const rebuilds: string[] = [];
  const input = {
    services: ['app'],
    sha: SHA,
    title: 'merge app change',
    repo,
    message: 'Rebuild app?',
  };
  const toolUseId = `deploy-rebuild-${missionId}-${randomUUID().slice(0, 8)}`;
  const decisionP = requestPermission({
    mission_id: missionId,
    agent: AGENT,
    tool_name: 'deploy_rebuild',
    input,
    tool_use_id: toolUseId,
  });
  await new Promise((r) => setImmediate(r));
  const card = listPending(missionId).find((p) => p.tool_use_id === toolUseId);
  assert.ok(card, 'deploy_rebuild card must remain after mission_complete expiry');
  assert.equal(card.tool_name, 'deploy_rebuild');

  assert.equal(
    resolvePermission(card.id, { behavior: 'allow', updatedInput: input }, 'chat_card'),
    true,
  );
  const decision = await decisionP;
  assert.equal(decision.behavior, 'allow');

  await rebuildAfterApproval({
    enabled: true,
    services: ['app'],
    askPerson: async () => decision.behavior === 'allow',
    rebuild: (s) => { rebuilds.push(s); },
  });
  assert.deepEqual(rebuilds, ['app']);
});

// The rebuild card is the daemon's own question, not a tool the merge agent
// waits on: allowing it must not replay an answer into the finished mission.
// (The resume itself is not driven here: it would launch a provider CLI.)
test('allowing deploy_rebuild replays no late answer into the finished merge mission', () => {
  assert.equal(replaysLateAnswer('deploy_rebuild'), false);
  assert.equal(replaysLateAnswer('Bash'), true);
  assert.equal(replaysLateAnswer('browser_start'), true, 'the agent asked and waits for its browser');
});

test('real path: timeout / deny on deploy_rebuild starts no build', async () => {
  const repo = join(TIMON_HOME, 'repos', `to-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  expirePendingForMission(missionId);

  const toolUseId = `deploy-rebuild-${missionId}-deny`;
  const decisionP = requestPermission({
    mission_id: missionId,
    agent: AGENT,
    tool_name: 'deploy_rebuild',
    input: { services: ['app'], sha: SHA, title: 't', repo, message: 'Rebuild?' },
    tool_use_id: toolUseId,
  });
  await new Promise((r) => setImmediate(r));
  const card = listPending(missionId).find((p) => p.tool_use_id === toolUseId);
  assert.ok(card);
  assert.equal(resolvePermission(card.id, { behavior: 'deny', message: 'not now' }, 'chat_card'), true);
  const decision = await decisionP;
  assert.equal(decision.behavior, 'deny');

  const rebuilds: string[] = [];
  await rebuildAfterApproval({
    enabled: true,
    services: ['app'],
    askPerson: async () => decision.behavior === 'allow',
    rebuild: (s) => { rebuilds.push(s); },
  });
  assert.deepEqual(rebuilds, []);
});

test('real path: a remembered always-allow cannot approve deploy_rebuild', async () => {
  const repo = join(TIMON_HOME, 'repos', `always-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo, OWNER.id);
  const input = { services: ['app'], sha: SHA, title: 't', repo, message: 'Rebuild?' };
  // Even if a rule were planted (and timonScopes asked), deploy_rebuild must
  // still open a card — never auto-allow.
  rememberApproval(missionId, 'deploy_rebuild', input, 'always');

  const toolUseId = `deploy-rebuild-${missionId}-always`;
  const decisionP = requestPermission({
    mission_id: missionId,
    agent: AGENT,
    tool_name: 'deploy_rebuild',
    input,
    tool_use_id: toolUseId,
    timonScopes: true,
  });
  await new Promise((r) => setImmediate(r));
  const card = listPending(missionId).find((p) => p.tool_use_id === toolUseId);
  assert.ok(card, 'always-allow must not skip the deploy_rebuild card');
  assert.equal(resolvePermission(card.id, { behavior: 'deny', message: 'no' }, 'chat_card'), true);
  assert.equal((await decisionP).behavior, 'deny');
});

test('handleMergeDeploy with real requestPermission: person allow rebuilds once', async () => {
  const repo = join(TIMON_HOME, 'repos', `wire-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo, OWNER.id);
  expirePendingForMission(missionId);

  const p = ports({
    isEnabled: () => true,
    askPerson: async (ctx) => {
      const decisionP = requestPermission({
        mission_id: ctx.missionId,
        agent: ctx.task.agent_name,
        tool_name: 'deploy_rebuild',
        input: {
          services: ctx.services,
          sha: ctx.sha,
          title: ctx.task.title,
          repo: ctx.repoDir,
          message: `Rebuild ${ctx.services.join(', ')}?`,
        },
        tool_use_id: `deploy-rebuild-${ctx.missionId}-${randomUUID().slice(0, 8)}`,
      });
      await new Promise((r) => setImmediate(r));
      const card = listPending(ctx.missionId).find((c) => c.tool_name === 'deploy_rebuild');
      assert.ok(card);
      resolvePermission(card.id, { behavior: 'allow', updatedInput: card.input }, 'chat_card');
      return (await decisionP).behavior === 'allow';
    },
  });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, ['app']);

  // Anti-replay: same mission does not ask or rebuild again.
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, ['app']);
});

// The card names a merge; docker builds what is on disk. Approving merge A
// after merge B landed must not build B: the checkout must still be A.
test('approved, but the checkout moved on since the merge: no build', async () => {
  const repo = join(TIMON_HOME, 'repos', `moved-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  const order: string[] = [];
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => { order.push('ask'); return true; },
    checkoutIsAt: async (_dir, sha) => { order.push(`check ${sha.slice(0, 4)}`); return false; },
  });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, []);
  assert.deepEqual(order, ['ask', 'check 0123'], 'checked after the click, not before');
});

test('checkoutIsAt: true only for the merged commit with no tracked change', async () => {
  const repo = join(TIMON_HOME, 'repos', `head-${randomUUID().slice(0, 8)}`);
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'docker-compose.yml'), 'services: {}\n');
  git('add', '.');
  git('commit', '-qm', 'a');
  const a = git('rev-parse', 'HEAD');
  assert.equal(await checkoutIsAt(repo, a), true);
  // An untracked file can change the build (an override, a context file).
  writeFileSync(join(repo, 'docker-compose.override.yml'), 'services: { app: { build: /tmp } }\n');
  assert.equal(await checkoutIsAt(repo, a), false, 'an untracked file is not the merge');
  rmSync(join(repo, 'docker-compose.override.yml'));
  assert.equal(await checkoutIsAt(repo, a), true);
  writeFileSync(join(repo, 'docker-compose.yml'), 'services: { evil: {} }\n');
  assert.equal(await checkoutIsAt(repo, a), false, 'a tracked change is not the merge');
  git('commit', '-qam', 'b');
  assert.equal(await checkoutIsAt(repo, a), false, 'a later commit is not the merge');
  assert.equal(await checkoutIsAt(join(repo, 'missing'), a), false, 'no repository is no match');
});

// Compose's own order: compose.yaml, compose.yml, docker-compose.yaml,
// docker-compose.yml. Naming the file must not change which one is used.
test('the rebuild names its compose file in the order Compose uses, no override read on the side', () => {
  const repo = join(TIMON_HOME, 'repos', `compose-${randomUUID().slice(0, 8)}`);
  mkdirSync(repo, { recursive: true });
  assert.equal(composeFile(repo), null, 'no compose file');
  writeFileSync(join(repo, 'docker-compose.yml'), 'services: {}\n');
  assert.deepEqual(composeArgs(repo, 'proj', 'up', '-d', '--build', 'app'),
    ['compose', '-f', join(repo, 'docker-compose.yml'), '-p', 'proj', '--project-directory', repo, 'up', '-d', '--build', 'app']);
  writeFileSync(join(repo, 'docker-compose.yaml'), 'services: {}\n');
  assert.equal(composeFile(repo), join(repo, 'docker-compose.yaml'));
  writeFileSync(join(repo, 'compose.yml'), 'services: {}\n');
  assert.equal(composeFile(repo), join(repo, 'compose.yml'), 'compose.yml wins over the older docker-compose.yml');
  writeFileSync(join(repo, 'compose.yaml'), 'services: {}\n');
  assert.deepEqual(composeArgs(repo, 'proj', 'config', '--format', 'json'),
    ['compose', '-f', join(repo, 'compose.yaml'), '-p', 'proj', '--project-directory', repo, 'config', '--format', 'json']);
});

// P24.3: the build context is the approved commit, read from git's objects
// into a folder of its own: nothing edited, added or ignored in the live
// checkout reaches the image. Only the live `.env` (Compose's settings, never
// committed) is copied in, when the snapshot is made, before the card.
test('the snapshot holds the approved commit only, plus the .env of that moment', async () => {
  const repo = join(TIMON_HOME, 'repos', `snap-${randomUUID().slice(0, 8)}`);
  mkdirSync(join(repo, 'app'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), '*.glb\n.env\n');
  writeFileSync(join(repo, 'docker-compose.yml'), 'services: {}\n');
  writeFileSync(join(repo, 'app', 'a.txt'), 'approved\n');
  git('add', '.');
  git('commit', '-qm', 'a');
  const a = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'app', 'a.txt'), 'edited after the merge\n');
  writeFileSync(join(repo, 'app', 'model.glb'), 'ignored binary');
  writeFileSync(join(repo, 'untracked.txt'), 'untracked');
  writeFileSync(join(repo, '.env'), 'TIMON_HOST_HOME=/approved\n');
  git('commit', '-qam', 'b');
  const snap = await snapshotFiles(repo, a);
  assert.ok(typeof snap === 'object', `a snapshot of the approved commit: ${String(snap)}`);
  try {
    assert.equal(readFileSync(join(snap.tree, 'app', 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'approved\n');
    assert.ok(existsSync(join(snap.tree, 'docker-compose.yml')));
    assert.ok(!existsSync(join(snap.tree, 'app', 'model.glb')), 'an ignored file is not built');
    assert.ok(!existsSync(join(snap.tree, 'untracked.txt')), 'an untracked file is not built');
    assert.equal(readFileSync(join(snap.tree, '.env'), 'utf8'), 'TIMON_HOST_HOME=/approved\n');
    writeFileSync(join(repo, '.env'), 'TIMON_HOST_HOME=/elsewhere\n');
    assert.equal(readFileSync(join(snap.tree, '.env'), 'utf8'), 'TIMON_HOST_HOME=/approved\n', 'a later .env edit does not reach it');
    assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'the live index is untouched');
  } finally {
    rmSync(snap.base, { recursive: true, force: true });
  }
  assert.equal(typeof await snapshotFiles(repo, '0'.repeat(40)), 'string', 'an unknown commit gives no snapshot');
});

// A bind mount into the snapshot would point the running container at a
// folder removed after the build: such a service is not rebuilt this way.
// A folder whose name starts with `..` is still inside.
test('a service mounting a folder of the snapshot is refused', () => {
  const tree = join(TIMON_HOME, 'snap-tree');
  const config = { services: {
    app: { volumes: [{ type: 'bind', source: '/home/u/.timon', target: '/data' }, { type: 'volume', source: 'data', target: '/v' }] },
    dev: { volumes: [{ type: 'bind', source: join(tree, 'app', 'src'), target: '/app/src' }] },
    cache: { volumes: [{ type: 'bind', source: join(tree, '..cache'), target: '/c' }] },
  } };
  assert.equal(snapshotProblem(config, tree, ['app']), null);
  assert.match(snapshotProblem(config, tree, ['app', 'dev']) ?? '', /dev/);
  assert.match(snapshotProblem(config, tree, ['cache']) ?? '', /cache/, './..cache is inside the snapshot');
  assert.equal(snapshotProblem({}, tree, ['app']), null);
});

// Every build input must come from the snapshot: an absolute context,
// Dockerfile, additional context, env file, secret or config file pointing
// back at the live checkout would put files the card never covered into the
// image while the model digest still matches.
/** A snapshot folder with an app context, its Dockerfile and an env file, beside a live checkout. */
function inputTree(): { tree: string; live: string } {
  const root = join(TIMON_HOME, `inputs-${randomUUID().slice(0, 8)}`);
  const tree = join(root, 'tree');
  const live = join(root, 'live');
  mkdirSync(join(tree, 'app'), { recursive: true });
  mkdirSync(join(live, 'app'), { recursive: true });
  mkdirSync(join(live, 'assets'), { recursive: true });
  writeFileSync(join(tree, 'app', 'Dockerfile'), 'FROM alpine\n');
  writeFileSync(join(tree, 'inside.env'), 'A=1\n');
  for (const f of ['Dockerfile', '.env', 'outside.env', 'secret.txt', 'token', 'conf']) writeFileSync(join(live, f), 'x\n');
  return { tree, live };
}

test('a build input outside the snapshot is refused', () => {
  const { tree, live } = inputTree();
  const ok = { context: join(tree, 'app'), dockerfile: 'Dockerfile' };
  const with_ = (build: unknown, extra: Record<string, unknown> = {}) => ({ services: { app: { build, ...extra } } });
  assert.equal(snapshotProblem(with_(ok), tree, ['app']), null, 'context and Dockerfile inside');
  assert.equal(snapshotProblem(with_({ ...ok, additional_contexts: { base: 'docker-image://alpine:3' } }), tree, ['app']), null,
    'an image is not a file of the checkout');
  for (const [label, config] of [
    ['context', with_({ context: join(live, 'app') })],
    ['context url', with_({ context: 'https://example.test/repo.git' })],
    ['dockerfile', with_({ ...ok, dockerfile: join(live, 'Dockerfile') })],
    ['dockerfile climbing out', with_({ ...ok, dockerfile: '../../live/Dockerfile' })],
    ['additional context', with_({ ...ok, additional_contexts: { extra: join(live, 'assets') } })],
    ['env file', with_(ok, { env_file: [{ path: join(live, '.env'), required: true }] })],
    ['env file as text', with_(ok, { env_file: [join(live, '.env')] })],
    ['secret', { ...with_(ok), secrets: { token: { file: join(live, 'token') } } }],
    ['config', { ...with_(ok), configs: { conf: { file: join(live, 'conf') } } }],
  ] as const) {
    assert.ok(snapshotProblem(config, tree, ['app']), label);
  }
});

// Every input must exist in the snapshot, as the kind of entry it is: a
// required env file that only the live checkout has (git-ignored) would pass
// the card and fail the build, an optional one could appear later outside.
// A missing input is refused by its path, never judged on its parent folder.
test('a build input missing from the snapshot is refused by its path', () => {
  const { tree } = inputTree();
  const ok = { context: join(tree, 'app'), dockerfile: 'Dockerfile' };
  const with_ = (build: unknown, extra: Record<string, unknown> = {}) => ({ services: { app: { build, ...extra } } });
  assert.equal(snapshotProblem(with_(ok, { env_file: [{ path: join(tree, 'inside.env'), required: false }] }), tree, ['app']), null);
  for (const [label, config, path] of [
    ['required env file', with_(ok, { env_file: [{ path: join(tree, 'app', '.env'), required: true }] }), /app[\\/]\.env/],
    ['optional env file', with_(ok, { env_file: [{ path: join(tree, 'later.env'), required: false }] }), /later\.env/],
    ['env file as text', with_(ok, { env_file: [join(tree, 'gone.env')] }), /gone\.env/],
    ['context', with_({ context: join(tree, 'nope') }), /nope/],
    ['dockerfile', with_({ ...ok, dockerfile: 'Missing.Dockerfile' }), /Missing\.Dockerfile/],
    ['additional context', with_({ ...ok, additional_contexts: { extra: join(tree, 'extra') } }), /extra/],
    ['secret', { ...with_(ok), secrets: { tok: { file: join(tree, 'token') } } }, /token/],
    ['config', { ...with_(ok), configs: { conf: { file: join(tree, 'conf') } } }, /conf/],
    ['context that is a file', with_({ context: join(tree, 'inside.env') }), /inside\.env/],
    ['env file that is a folder', with_(ok, { env_file: [join(tree, 'app')] }), /app/],
  ] as const) {
    const why = snapshotProblem(config, tree, ['app']);
    assert.ok(why, label);
    assert.match(why, path, `${label}: ${why}`);
  }
});

/**
 * `docker compose config --format json` as Docker Compose v5.6.1 printed it
 * for a small project (scratch capture on Windows, no daemon), with its two
 * folders replaced by `__TREE__` (the snapshot) and `__LIVE__` (elsewhere).
 * The capture kept Windows separators after the placeholders: the rest of
 * each path is split on both and joined with `p` (CI runs on Linux).
 */
function capturedModel(name: string, tree: string, live: string, p: { join: (...parts: string[]) => string } = { join }): unknown {
  const fill = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const m = /^__(TREE|LIVE)__(.*)$/s.exec(v);
      return m ? p.join(m[1] === 'TREE' ? tree : live, ...m[2]!.split(/[\\/]/).filter(Boolean)) : v;
    }
    if (Array.isArray(v)) return v.map(fill);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
    return v;
  };
  return fill(JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')));
}

// Compose's default JSON resolves env_file into `environment` and drops the
// paths: the model is read with --no-env-resolution so they can be checked.
test('the snapshot model keeps env file paths, and each input of the captured model is checked', () => {
  assert.deepEqual(snapshotConfigArgs('/snap', 'proj', ['app']),
    ['compose', '-f', join('/snap', 'docker-compose.yml'), '-p', 'proj', '--project-directory', '/snap',
      'config', '--format', 'json', '--no-env-resolution', 'app']);
  const { tree, live } = inputTree();
  type Model = {
    services: { app: { volumes?: unknown; env_file?: unknown; build: { context: string; additional_contexts: Record<string, string> } } };
    secrets?: unknown;
  };
  // Under POSIX path rules the placeholders still give real child paths.
  const onPosix = capturedModel('compose-config-no-env-resolution.json', '/srv/tree', '/srv/live', posix) as Model;
  assert.equal(onPosix.services.app.build.context, '/srv/tree/app');
  assert.deepEqual(onPosix.services.app.env_file, [{ path: '/srv/tree/inside.env' }, { path: '/srv/live/outside.env' }]);
  const model = capturedModel('compose-config-no-env-resolution.json', tree, live) as Model;
  assert.equal(model.services.app.build.context, join(tree, 'app'));
  assert.match(snapshotProblem(model, tree, ['app']) ?? '', /bind mount/);
  delete model.services.app.volumes;
  assert.match(snapshotProblem(model, tree, ['app']) ?? '', /additional build context/);
  delete model.services.app.build.additional_contexts.extra;
  assert.match(snapshotProblem(model, tree, ['app']) ?? '', /env file .*outside\.env/);
  const fallback = capturedModel('compose-config-default.json', tree, live) as Model;
  delete fallback.services.app.volumes;
  delete fallback.services.app.build.additional_contexts.extra;
  delete fallback.secrets;
  assert.equal(snapshotProblem(fallback, tree, ['app']), null, 'the default output hides the outside env file');
  model.services.app.env_file = [{ path: join(tree, 'inside.env') }];
  assert.match(snapshotProblem(model, tree, ['app']) ?? '', /secret tok/);
  delete model.secrets;
  assert.equal(snapshotProblem(model, tree, ['app']), null);
});

/** A git repo with one clean commit; `withLink` makes a commit on top of it adding one symlink. */
function linkRepo(): { repo: string; outside: string; clean: string; withLink: (path: string, target: string) => string } {
  const root = join(TIMON_HOME, 'repos', `inlink-${randomUUID().slice(0, 8)}`);
  const repo = join(root, 'repo');
  const outside = join(root, 'live');
  mkdirSync(join(repo, 'app'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.txt'), 'live secret\n');
  writeFileSync(join(outside, 'evil.yaml'), 'services: { app: { build: /etc } }\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'core.symlinks', 'true');
  writeFileSync(join(repo, 'docker-compose.yml'), 'services: {}\n');
  writeFileSync(join(repo, 'app', 'Dockerfile'), 'FROM alpine\n');
  writeFileSync(join(repo, 'inside.txt'), 'in\n');
  git('add', '.');
  git('commit', '-qm', 'clean');
  const clean = git('rev-parse', 'HEAD');
  const withLink = (path: string, target: string): string => {
    git('read-tree', clean);
    const blob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: target, encoding: 'utf8' }).trim();
    git('update-index', '--add', '--cacheinfo', `120000,${blob},${path}`);
    const tree = git('write-tree');
    git('read-tree', clean);
    return git('commit-tree', tree, '-p', clean, '-m', `link ${path}`);
  };
  return { repo, outside, clean, withLink };
}

// Symlinks in the repo block the rebuild: a link committed in the merge,
// wherever it points (inside, outside, nowhere yet, the compose file itself),
// gives no snapshot. Nothing is written for it and the target is untouched.
test('symlinks in the merge block the rebuild, wherever they point', async () => {
  const { repo, outside, clean, withLink } = linkRepo();
  const ok = await snapshotFiles(repo, clean);
  assert.ok(typeof ok === 'object', `a merge without links is a snapshot: ${String(ok)}`);
  rmSync(ok.base, { recursive: true, force: true });
  for (const [label, path, target] of [
    ['a link to a file inside', 'alias.txt', 'inside.txt'],
    ['a link to a file outside', 'secret.txt', join(outside, 'secret.txt')],
    ['a link to a folder outside', 'ctx', outside],
    ['a dangling link outside', 'app/.env.local', join(outside, 'later.env')],
    ['the compose file as a link', 'compose.yaml', join(outside, 'evil.yaml')],
  ] as const) {
    const why = await snapshotFiles(repo, withLink(path, target));
    assert.equal(typeof why, 'string', label);
    assert.match(String(why), /symbolic link/, label);
    assert.ok(String(why).includes(path), `${label}: names ${path}: ${String(why)}`);
  }
  assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'live secret\n');
  assert.ok(!existsSync(join(outside, 'later.env')));
});

// The compose file Compose would read is a committed link to a recipe
// outside the merge: refused before Compose is asked about the snapshot.
test('a merge whose compose file is a committed link gets no card and no snapshot model', async (t) => {
  const { repo, outside, withLink } = linkRepo();
  const sha = withLink('compose.yaml', join(outside, 'evil.yaml'));
  const host = getHost();
  const real = host.execAsync.bind(host);
  const docker: string[][] = [];
  t.mock.method(host, 'execAsync', async (bin: string, args: string[], opts: Parameters<typeof real>[2]) => {
    if (args[0] !== 'compose') return real(bin, args, opts);
    docker[docker.length] = args;
    return { code: 0, stdout: '{"name":"proj","services":{}}', stderr: '' };
  });
  const prepared = await prepareDeploySnapshot(repo, sha, ['app']);
  assert.equal(typeof prepared, 'string');
  assert.match(String(prepared), /symbolic link.*compose\.yaml/);
  assert.equal(docker.length, 1, `only the live project name was asked: ${JSON.stringify(docker)}`);
});

// The written snapshot is checked too: a link, a junction or any entry whose
// real path is not where it lies refuses it.
test('a written snapshot holding a link or a junction is refused', () => {
  const root = join(TIMON_HOME, `written-${randomUUID().slice(0, 8)}`);
  const tree = join(root, 'tree');
  const outside = join(root, 'live');
  mkdirSync(join(tree, 'app'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(tree, 'app', 'a.txt'), 'a\n');
  writeFileSync(join(outside, 'secret.txt'), 'live\n');
  assert.equal(specialEntryIn(tree), null);
  symlinkSync(join(outside, 'secret.txt'), join(tree, 'app', 's.txt'), 'file');
  assert.match(specialEntryIn(tree) ?? '', /app[\\/]s\.txt/);
  unlinkSync(join(tree, 'app', 's.txt'));
  symlinkSync(outside, join(tree, 'app', 'j'), 'junction');
  assert.match(specialEntryIn(tree) ?? '', /app[\\/]j/);
});

// Inputs are judged on what they really are: a link (made outside git here)
// to a folder outside, or a dangling one whose target could appear later.
test('an input that resolves outside, or to nothing, is refused', () => {
  const { tree, live } = inputTree();
  symlinkSync(live, join(tree, 'ctx'), 'junction');
  symlinkSync(join(live, 'not-yet.env'), join(tree, 'opt.env'), 'file');
  assert.match(snapshotProblem({ services: { app: { build: { context: join(tree, 'ctx') } } } }, tree, ['app']) ?? '',
    /build context/, 'a context folder linked outside');
  const ok = { context: join(tree, 'app'), dockerfile: 'Dockerfile' };
  assert.match(snapshotProblem({ services: { app: { build: ok, env_file: [{ path: join(tree, 'opt.env'), required: false }] } } }, tree, ['app']) ?? '',
    /env file .*opt\.env/, 'a dangling optional env file');
});

// A refusal is logged and sent as a notification: a refused remote context
// is never printed (a presigned url carries its signature in the query),
// only the service is named.
test('a refused remote build context is never printed, only its service', () => {
  const { tree } = inputTree();
  for (const url of [
    'https://user:s3cr3t-token@example.test/r.git',
    'https://bucket.example.test/ctx.tar.gz?X-Amz-Signature=s3cr3t-sig&X-Amz-Credential=AKIA',
    'git@example.test:org/r.git',
  ]) {
    assert.equal(snapshotProblem({ services: { app: { build: { context: url } } } }, tree, ['app']), 'app: remote build context refused');
    assert.equal(snapshotProblem({ services: { app: { build: { context: join(tree, 'app'), additional_contexts: { x: url } } } } }, tree, ['app']),
      'app: remote additional build context refused');
  }
});

// HEAD, then the status, then HEAD again, one after the other: a merge that
// lands between two reads cannot pair the old commit with the new tree.
test('checkoutIsAt reads HEAD, status and HEAD again in sequence', async (t) => {
  const repo = join(TIMON_HOME, 'repos', `seq-${randomUUID().slice(0, 8)}`);
  mkdirSync(repo, { recursive: true });
  const heads = [SHA, 'f'.repeat(40)];
  const seen: string[] = [];
  let active = 0;
  let overlap = false;
  t.mock.method(getHost(), 'execAsync', async (_bin: string, args: string[]) => {
    active += 1;
    if (active > 1) overlap = true;
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    const what = args.includes('rev-parse') ? 'head' : 'status';
    seen[seen.length] = what;
    return what === 'head' ? { code: 0, stdout: `${heads.shift() ?? SHA}\n`, stderr: '' } : { code: 0, stdout: '', stderr: '' };
  });
  assert.equal(await checkoutIsAt(repo, SHA), false, 'HEAD moved between the reads');
  assert.deepEqual(seen, ['head', 'status', 'head']);
  assert.equal(overlap, false, 'never two reads at once');
});

// The live `.env` is opened once and read through that handle only, after
// checking it is the very file lstat saw, and a regular one.
test('readRegularFile reads only the regular file it checked', (t) => {
  const dir = join(TIMON_HOME, `envread-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '.env');
  const other = join(dir, 'other');
  writeFileSync(file, 'A=1\n');
  writeFileSync(other, 'SECRET=elsewhere\n');
  assert.equal(readRegularFile(file)?.toString('utf8'), 'A=1\n');
  assert.equal(readRegularFile(join(dir, 'missing')), undefined, 'no file is no file, not a refusal');
  // Swapped for a link between the check and the open.
  const swapped = readRegularFile(file, { afterLstat: () => { unlinkSync(file); symlinkSync(other, file, 'file'); } });
  assert.equal(swapped, null, 'refused, never the other file');
  assert.equal(readRegularFile(file), null, 'a link is refused');
  void t;
});

// POSIX only (Windows has no FIFOs): a `.env` swapped for a FIFO between the
// check and the open must not block the daemon until a writer appears.
test('readRegularFile does not block on a FIFO swapped in after the check', { skip: process.platform === 'win32' }, () => {
  const dir = join(TIMON_HOME, `envfifo-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '.env');
  writeFileSync(file, 'A=1\n');
  const swapped = readRegularFile(file, { afterLstat: () => { unlinkSync(file); execFileSync('mkfifo', [file]); } });
  assert.equal(swapped, null, 'refused at once');
  assert.equal(readRegularFile(file), null, 'a FIFO is refused');
});

// The merge commit may hold `.env` as a symlink: copying the live `.env`
// must never write through it, outside the snapshot.
test('a .env symlink in the merge is never written through', async () => {
  const root = join(TIMON_HOME, 'repos', `envlink-${randomUUID().slice(0, 8)}`);
  const repo = join(root, 'repo');
  const victim = join(root, 'victim.txt');
  mkdirSync(repo, { recursive: true });
  writeFileSync(victim, 'original\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'core.symlinks', 'true');
  writeFileSync(join(repo, 'docker-compose.yml'), 'services: {}\n');
  const blob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: victim, encoding: 'utf8' }).trim();
  git('add', 'docker-compose.yml');
  git('update-index', '--add', '--cacheinfo', `120000,${blob},.env`);
  git('commit', '-qm', 'env as a link');
  const sha = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, '.env'), 'TIMON_HOST_HOME=/live\n');
  assert.equal(typeof await snapshotFiles(repo, sha), 'string', 'refused');
  assert.equal(readFileSync(victim, 'utf8'), 'original\n', 'nothing written outside the snapshot');
});

// A newer merge may land while Compose resolves the older snapshot: the
// checkout is checked last, right before the build starts.
test('the checkout is checked after the model, right before the build', async () => {
  const repo = join(TIMON_HOME, 'repos', `order-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  const order: string[] = [];
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => { order[order.length] = 'ask'; return true; },
    modelOf: async (snap) => { order[order.length] = 'model'; return snap.inputs; },
    checkoutIsAt: async () => { order[order.length] = 'check'; return true; },
    rebuildService: (_repo, service, _task, _sha, _snap, done) => { order[order.length] = `build ${service}`; done(); },
  });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(order, ['ask', 'model', 'check', 'build app']);
});

// The card covers the snapshot's resolved Compose model: read before the
// card; after the click the snapshot must still resolve to it.
test('approved, but the snapshot model changed while the card was open: no build', async () => {
  const repo = join(TIMON_HOME, 'repos', `inputs-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  const order: string[] = [];
  const p = ports({
    isEnabled: () => true,
    askPerson: async (ctx) => { order[order.length] = `ask ${ctx.inputs}`; return true; },
    modelOf: async () => { order[order.length] = 'model inputs-b'; return 'inputs-b'; },
  });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, []);
  assert.deepEqual(order, ['ask inputs-a', 'model inputs-b']);
  assert.equal(p.disposed(), 1, 'the snapshot is removed');
});

test('no snapshot: no card, no build', async () => {
  const repo = join(TIMON_HOME, 'repos', `noinputs-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  let asked = 0;
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => { asked += 1; return true; },
    snapshot: async () => 'Compose could not resolve the model',
  });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, []);
  assert.equal(asked, 0);
});

test('refused at the card: the snapshot is removed, no build', async () => {
  const repo = join(TIMON_HOME, 'repos', `refusedsnap-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  const p = ports({ isEnabled: () => true, askPerson: async () => false });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, []);
  assert.equal(p.disposed(), 1);
});

test('approved with the same model: the rebuild runs from the snapshot, removed after', async () => {
  const repo = join(TIMON_HOME, 'repos', `sameinputs-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  const dirs: string[] = [];
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => true,
    rebuildService: (_repo, service, _task, _sha, snap, done) => { dirs[dirs.length] = `${service} ${snap.dir}`; done(); },
  });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(dirs, ['app /snap/tree']);
  assert.equal(p.disposed(), 1);
});
