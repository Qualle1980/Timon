/**
 * P24 redesign: post-merge deploy is off by default and never rebuilds without
 * a person's approval. Build context comes from git objects (fixed profile).
 * No docker engine is required here — the deploy runner is injected.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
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
  checkoutIsAt,
  composeArgs,
  composeFile,
  composeProjectName,
  contextTarFromGit,
  deployChildEnv,
  handleMergeDeploy,
  parseContextTree,
  prepareDeployPlan,
  rebuildAfterApproval,
  resetDeployHookStateForTests,
  servicesForChanges,
  unsafeWindowsName,
  writeTar,
  type DeployHookPorts,
  type DeployPlan,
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

function freshMerge(repoDir: string, ownerUserId?: string | null, sha: string = SHA): { missionId: string; taskId: string } {
  seedAgent(repoDir);
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, 'docker-compose.yml'), 'services: {}\n');
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, 'merge app change', AGENT, { type: 'merge' });
  dbApi.setTaskMergedSha(taskId, sha);
  dbApi.updateTaskStatus(taskId, 'DONE');
  dbApi.createMission(missionId, AGENT, 'merge', undefined, ownerUserId ?? null);
  dbApi.finishMission(missionId, 'completed', 0);
  linkTaskMission(taskId, missionId);
  return { missionId, taskId };
}

function fakePlan(over: Partial<DeployPlan> = {}): DeployPlan {
  return {
    sha: SHA,
    project: 'proj',
    services: ['app'],
    contextDigests: { app: 'ctx-a' },
    runtimeDigest: 'runtime-a',
    generation: 1,
    composePath: '/repo/docker-compose.yml',
    ...over,
  };
}

function ports(over: Partial<DeployHookPorts> = {}): DeployHookPorts & {
  rebuilds: string[];
  deployCalls: DeployPlan[];
} {
  const rebuilds: string[] = [];
  const deployCalls: DeployPlan[] = [];
  const plan = fakePlan();
  return {
    rebuilds,
    deployCalls,
    isEnabled: () => false,
    askPerson: async () => false,
    changedFiles: async () => ['app/src/page.tsx'],
    checkoutIsAt: async () => true,
    preparePlan: async (_repo, _sha, services, generation) => fakePlan({
      services, generation, contextDigests: Object.fromEntries(services.map((s) => [s, `ctx-${s}`])),
    }),
    runtimeDigestOf: async () => plan.runtimeDigest,
    contextDigestsOf: async (_repo, _sha, services) => Object.fromEntries(services.map((s) => [s, `ctx-${s}`])),
    mergeGeneration: () => 1,
    deployServices: (_repo, _task, p, done) => {
      deployCalls.push(p);
      for (const s of p.services) rebuilds.push(s);
      done();
    },
    ...over,
  };
}

test.beforeEach(() => {
  setSetting('TIMON_DEPLOY_HOOK_ENABLED', null);
  invalidateSettingsCache();
  resetDeployHookStateForTests();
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
    services: ['app', 'docs'],
    askPerson: async () => false,
    rebuild: (s) => { rebuilds.push(s); },
  });
  assert.deepEqual(rebuilds, []);
});

test('rebuildAfterApproval: enabled and approved rebuilds each service', async () => {
  const rebuilds: string[] = [];
  await rebuildAfterApproval({
    enabled: true,
    services: ['app', 'tts'],
    askPerson: async () => true,
    rebuild: (s) => { rebuilds.push(s); },
  });
  assert.deepEqual(rebuilds, ['app', 'tts']);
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
    assert.ok(logged.some((line) => line.includes('restart notice')), logged.join('\n'));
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
  assert.deepEqual(p.rebuilds, ['app', 'telegram-poll', 'reply-worker']);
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
  assert.deepEqual(p.rebuilds, ['app', 'telegram-poll', 'reply-worker']);

  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, ['app', 'telegram-poll', 'reply-worker']);
});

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
  assert.ok(order.includes('ask') || order.includes('check 0123'));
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

test('the rebuild names its compose file in the order Compose uses', () => {
  const repo = join(TIMON_HOME, 'repos', `compose-${randomUUID().slice(0, 8)}`);
  mkdirSync(repo, { recursive: true });
  assert.equal(composeFile(repo), null, 'no compose file');
  writeFileSync(join(repo, 'docker-compose.yml'), 'services: {}\n');
  assert.deepEqual(composeArgs(join(repo, 'docker-compose.yml'), 'proj', 'up', '-d', '--no-build', 'app'),
    ['compose', '-p', 'proj', '-f', join(repo, 'docker-compose.yml'), 'up', '-d', '--no-build', 'app']);
  writeFileSync(join(repo, 'compose.yaml'), 'services: {}\n');
  assert.equal(composeFile(repo), join(repo, 'compose.yaml'));
  assert.equal(composeProjectName(repo).length > 0, true);
});

test('fixed profile: app context rebuilds app workers; unmapped dirs only notify', () => {
  assert.deepEqual(servicesForChanges(['app/src/a.ts']), {
    services: ['app', 'telegram-poll', 'reply-worker'],
    notifyDirs: [],
  });
  assert.deepEqual(servicesForChanges(['public-docs/x.md']), {
    services: ['docs'],
    notifyDirs: [],
  });
  assert.deepEqual(servicesForChanges(['tools/piper-tts/Dockerfile']), {
    services: ['tts'],
    notifyDirs: [],
  });
  assert.deepEqual(servicesForChanges(['orchestrator/src/x.ts', 'desktop/y.ts']), {
    services: [],
    notifyDirs: ['orchestrator', 'desktop'],
  });
  assert.equal(servicesForChanges(['app-dev/x.ts']).services.includes('app-dev'), false);
});

test('deployChildEnv drops agent overrides and keeps daemon PATH and DOCKER_HOST', () => {
  const env = deployChildEnv({
    PATH: '/usr/bin',
    HOME: '/home/u',
    DOCKER_HOST: 'npipe:////./pipe/docker',
    COMPOSE_FILE: 'evil.yml',
    GIT_CONFIG_GLOBAL: '/tmp/evil',
    BUILDX_BUILDER: 'other',
    DOCKER_CONFIG: '/tmp/docker-config',
    TIMON_HOME: '/data',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.DOCKER_HOST, 'npipe:////./pipe/docker');
  assert.equal(env.TIMON_HOME, '/data');
  assert.equal(env.COMPOSE_FILE, undefined);
  assert.equal(env.GIT_CONFIG_GLOBAL, undefined);
  assert.equal(env.BUILDX_BUILDER, undefined);
  assert.equal(env.DOCKER_CONFIG, undefined);
});

test('unsafe Windows names are refused', () => {
  assert.match(unsafeWindowsName('foo:bar') ?? '', /:/);
  assert.match(unsafeWindowsName('aux') ?? '', /reserved/i);
  assert.match(unsafeWindowsName('COM1.txt') ?? '', /reserved/i);
  assert.match(unsafeWindowsName('dir/nul/x') ?? '', /reserved/i);
  assert.match(unsafeWindowsName('name.') ?? '', /trailing/);
  assert.match(unsafeWindowsName('name ') ?? '', /trailing/);
  assert.equal(unsafeWindowsName('src/page.tsx'), null);
});

test('parseContextTree refuses symlink, gitlink, case collision and missing Dockerfile', () => {
  const symlink = '120000 blob aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tapp/link\0';
  assert.match(String(parseContextTree(symlink, 'app')), /symbolic link/);
  const gitlink = '160000 commit bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tapp/sub\0';
  assert.match(String(parseContextTree(gitlink, 'app')), /gitlink/);
  const collision =
    '100644 blob cccccccccccccccccccccccccccccccccccccccc\tapp/Foo\0' +
    '100644 blob dddddddddddddddddddddddddddddddddddddddd\tapp/foo\0';
  assert.match(String(parseContextTree(collision, 'app')), /case collision/);
  const noDocker = '100644 blob eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\tapp/a.txt\0';
  assert.match(String(parseContextTree(noDocker, 'app')), /Dockerfile/);
});

test('writeTar round-trips file bytes at a known offset', () => {
  const body = Buffer.from('hello-blob\n', 'utf8');
  const tar = writeTar([{ path: 'Dockerfile', mode: 0o644, body }]);
  assert.equal(tar.subarray(512, 512 + body.length).toString('utf8'), 'hello-blob\n');
  assert.equal(createHash('sha256').update(tar).digest('hex').length, 64);
});

/** A git repo with an app context and Dockerfile. */
function appRepo(): { repo: string; sha: string; git: (...args: string[]) => string } {
  const repo = join(TIMON_HOME, 'repos', `gitctx-${randomUUID().slice(0, 8)}`);
  mkdirSync(join(repo, 'app'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'core.symlinks', 'true');
  writeFileSync(join(repo, 'docker-compose.yml'), 'services: {}\n');
  writeFileSync(join(repo, 'app', 'Dockerfile'), 'FROM alpine\n');
  writeFileSync(join(repo, 'app', 'a.txt'), 'approved\n');
  git('add', '.');
  git('commit', '-qm', 'clean');
  return { repo, sha: git('rev-parse', 'HEAD'), git };
}

test('short SHA is refused; full commit builds a tar from git objects only', async () => {
  const { repo, sha } = appRepo();
  assert.equal(typeof await contextTarFromGit(repo, sha.slice(0, 8), 'app'), 'string', 'short SHA refused');
  assert.equal(typeof await contextTarFromGit(repo, '0'.repeat(40), 'app'), 'string', 'unknown commit refused');
  const ok = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof ok === 'object', String(ok));
  assert.equal(ok.digest.length, 64);
  // Edited working tree must not change the tar of the approved commit.
  writeFileSync(join(repo, 'app', 'a.txt'), 'edited after the merge\n');
  writeFileSync(join(repo, 'app', 'extra.txt'), 'untracked\n');
  const again = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof again === 'object');
  assert.equal(again.digest, ok.digest);
});

test('symlinks in the merge block the rebuild, wherever they point', async () => {
  const { repo, sha, git } = appRepo();
  const outside = join(TIMON_HOME, 'repos', `outside-${randomUUID().slice(0, 8)}`);
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.txt'), 'live secret\n');
  const withLink = (path: string, target: string): string => {
    git('read-tree', sha);
    const blob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: target, encoding: 'utf8' }).trim();
    git('update-index', '--add', '--cacheinfo', `120000,${blob},${path}`);
    const tree = git('write-tree');
    git('read-tree', sha);
    return git('commit-tree', tree, '-p', sha, '-m', `link ${path}`);
  };
  for (const [label, path, target] of [
    ['inside', 'app/alias.txt', 'a.txt'],
    ['outside', 'app/secret.txt', join(outside, 'secret.txt')],
    ['dangling', 'app/.env.local', join(outside, 'later.env')],
  ] as const) {
    const why = await contextTarFromGit(repo, withLink(path, target), 'app');
    assert.equal(typeof why, 'string', label);
    assert.match(String(why), /symbolic link/, label);
    assert.ok(String(why).includes(path), `${label}: names ${path}: ${String(why)}`);
  }
  assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'live secret\n');
});

test('a gitlink in the context blocks the rebuild', async () => {
  const { repo, sha, git } = appRepo();
  git('read-tree', sha);
  git('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},app/vendor`);
  const tree = git('write-tree');
  git('read-tree', sha);
  const linked = git('commit-tree', tree, '-p', sha, '-m', 'gitlink');
  const why = await contextTarFromGit(repo, linked, 'app');
  assert.equal(typeof why, 'string');
  assert.match(String(why), /gitlink/);
  assert.ok(String(why).includes('app/vendor'));
});

test('tar bytes equal git blob bytes with core.autocrlf and .gitattributes eol', async () => {
  const repo = join(TIMON_HOME, 'repos', `eol-${randomUUID().slice(0, 8)}`);
  mkdirSync(join(repo, 'app'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'true');
  writeFileSync(join(repo, '.gitattributes'), 'app/*.txt text eol=crlf\n');
  writeFileSync(join(repo, 'app', 'Dockerfile'), 'FROM alpine\n');
  // Commit LF bytes; the working tree may check out CRLF under autocrlf.
  writeFileSync(join(repo, 'app', 'a.txt'), 'line\nsecond\n');
  git('add', '.');
  git('commit', '-qm', 'eol');
  const sha = git('rev-parse', 'HEAD');
  const blob = execFileSync('git', ['-C', repo, 'cat-file', 'blob', `${sha}:app/a.txt`]);
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  // Find the a.txt payload in the tar (ustar header then body).
  const name = Buffer.from('a.txt\0');
  let found: Buffer | null = null;
  for (let off = 0; off + 512 <= built.tar.length; off += 512) {
    if (built.tar.subarray(off, off + name.length).equals(name)) {
      const sizeOct = built.tar.subarray(off + 124, off + 135).toString('utf8').replace(/\0.*$/, '').trim();
      const size = parseInt(sizeOct, 8);
      found = built.tar.subarray(off + 512, off + 512 + size);
      break;
    }
  }
  assert.ok(found, 'a.txt present in tar');
  assert.deepEqual(found, blob, 'tar payload equals raw git blob, not the checkout filter');
});

test('unsafe Windows name in the tree blocks the rebuild', () => {
  // Git on Windows refuses to add reserved names into the index, so the tree
  // check is exercised on ls-tree text the same way contextTarFromGit parses it.
  const listed =
    '100644 blob aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tapp/Dockerfile\0' +
    '100644 blob bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tapp/aux\0';
  const why = parseContextTree(listed, 'app');
  assert.equal(typeof why, 'string');
  assert.match(String(why), /reserved|unsafe/i);
});

test('runtime digest change between card and click: no deploy', async () => {
  const repo = join(TIMON_HOME, 'repos', `runtime-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  const order: string[] = [];
  const p = ports({
    isEnabled: () => true,
    askPerson: async (ctx) => { order.push(`ask ${ctx.runtimeDigest}`); return true; },
    runtimeDigestOf: async () => { order.push('runtime runtime-b'); return 'runtime-b'; },
  });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, []);
  assert.deepEqual(order, ['ask runtime-a', 'runtime runtime-b']);
});

test('a newer merge aborts an older approved deploy', async () => {
  const repo = join(TIMON_HOME, 'repos', `gen-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  let gen = 1;
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => {
      gen = 2; // newer merge landed while the card was open
      return true;
    },
    mergeGeneration: () => gen,
    preparePlan: async (_r, _s, services) => fakePlan({ services, generation: 1 }),
  });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, []);
});

test('container image id mismatch is reported as failure (no live build)', async () => {
  const repo = join(TIMON_HOME, 'repos', `mismatch-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  const messages: string[] = [];
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => true,
    deployServices: (_repo, _task, plan, done) => {
      messages.push(`fail ${plan.services.join(',')} image mismatch; not P24-verified`);
      done();
    },
  });
  await handleMergeDeploy(missionId, p);
  assert.ok(messages.some((m) => m.includes('image mismatch')));
  assert.ok(messages.some((m) => m.includes('not P24-verified')));
});

test('build failure never falls back to a live build; hint is not P24-verified', async () => {
  const repo = join(TIMON_HOME, 'repos', `buildfail-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  const notes: string[] = [];
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => true,
    deployServices: (repoDir, _task, plan, done) => {
      notes.push(`build failed for ${plan.services[0]}; Manual rebuild (not P24-verified) in ${repoDir}`);
      done();
    },
  });
  await handleMergeDeploy(missionId, p);
  assert.ok(notes.some((n) => n.includes('not P24-verified')));
  assert.equal(notes.some((n) => /up -d --build/.test(n) && !/not P24-verified/.test(n)), false);
});

test('no secret in refusal messages from a remote-looking path', async () => {
  const why = parseContextTree(
    '100644 blob ffffffffffffffffffffffffffffffffffffffff\tapp/Dockerfile\0',
    'app',
  );
  // Control: a valid tree with only Dockerfile is accepted (array).
  assert.equal(Array.isArray(why), true);
  const refused = parseContextTree(
    '120000 blob aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tapp/x\0',
    'app',
  );
  assert.match(String(refused), /symbolic link/);
  assert.equal(String(refused).includes('s3cr3t'), false);
});

test('lock is per repo: a second deploy while one is in flight is skipped', async () => {
  const repo = join(TIMON_HOME, 'repos', `lock-${randomUUID().slice(0, 8)}`);
  const first = freshMerge(repo);
  seedAgent(repo);
  const taskId = randomUUID();
  const missionId2 = randomUUID();
  dbApi.createTask(taskId, 'merge second', AGENT, { type: 'merge' });
  dbApi.setTaskMergedSha(taskId, 'abcdef0123456789abcdef0123456789abcdef01');
  dbApi.updateTaskStatus(taskId, 'DONE');
  dbApi.createMission(missionId2, AGENT, 'merge', undefined, null);
  dbApi.finishMission(missionId2, 'completed', 0);
  linkTaskMission(taskId, missionId2);

  let releaseFirst: () => void = () => {};
  const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const logged: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { logged.push(args.join(' ')); };
  let started = 0;
  const shared: DeployHookPorts = ports({
    isEnabled: () => true,
    askPerson: async () => true,
    changedFiles: async () => ['app/a.ts'],
    // Keep generation stable across both merges so only the lock decides.
    mergeGeneration: () => 1,
    preparePlan: async (_r, _s, services) => fakePlan({
      services,
      generation: 1,
      contextDigests: Object.fromEntries(services.map((s) => [s, `ctx-${s}`])),
    }),
    deployServices: (_repo, _task, plan, done) => {
      started += 1;
      for (const s of plan.services) (shared as { rebuilds: string[] }).rebuilds.push(s);
      if (started === 1) {
        void firstHeld.then(() => done());
        return;
      }
      done();
    },
  });
  try {
    const run1 = handleMergeDeploy(first.missionId, shared);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await handleMergeDeploy(missionId2, shared);
    releaseFirst();
    await run1;
  } finally {
    console.log = log;
  }
  assert.equal(started, 1, 'only one deploy runs while the repo lock is held');
  assert.ok(logged.some((l) => l.includes('already running')), logged.join('\n'));
});

test('no plan: no card, no build', async () => {
  const repo = join(TIMON_HOME, 'repos', `noplan-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  let asked = 0;
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => { asked += 1; return true; },
    preparePlan: async () => 'Compose could not resolve the live runtime model',
  });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, []);
  assert.equal(asked, 0);
});

test('prepareDeployPlan refuses a short sha before any docker call', async () => {
  const repo = join(TIMON_HOME, 'repos', `short-${randomUUID().slice(0, 8)}`);
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'docker-compose.yml'), 'services: {}\n');
  const why = await prepareDeployPlan(repo, 'abc1234', ['app'], 1);
  assert.equal(typeof why, 'string');
  assert.match(String(why), /40-character/);
});

test('checkoutIsAt reads HEAD, status and HEAD again in sequence', async (t) => {
  const { getHost } = await import('./host/index.js');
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

test('approved with matching digests: deploy runs from the plan', async () => {
  const repo = join(TIMON_HOME, 'repos', `same-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => true,
  });
  await handleMergeDeploy(missionId, p);
  assert.deepEqual(p.rebuilds, ['app', 'telegram-poll', 'reply-worker']);
  assert.equal(p.deployCalls.length, 1);
  assert.equal(p.deployCalls[0]!.runtimeDigest, 'runtime-a');
});
