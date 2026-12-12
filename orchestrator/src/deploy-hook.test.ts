/**
 * P24 redesign: post-merge deploy is off by default and never rebuilds without
 * a person's approval. Build context comes from git objects (fixed profile).
 * No docker engine is required here — the deploy runner is injected.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { setImmediate as setImm } from 'node:timers';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { db, dbApi } from './db.js';
import { TIMON_HOME } from './paths.js';
import { invalidateSettingsCache, setSetting, settingBool, settingStr, SETTINGS } from './settings.js';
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
import { getHost } from './host/index.js';
import {
  bumpMergeGeneration,
  checkoutIsAt,
  composeArgs,
  composeDefaultImage,
  composeFile,
  composeImageRef,
  composeProjectName,
  currentMergeGeneration,
  contextTarFromGit,
  defaultAskPerson,
  deployChildEnv,
  deployProcess,
  deployServiceFromGit,
  gitChangedFiles,
  handleMergeDeploy,
  manualHint,
  parseContextTree,
  prepareDeployPlan,
  rebuildAfterApproval,
  rebuildServices,
  resetDeployHookStateForTests,
  runBinary,
  servicesForChanges,
  unsafeWindowsName,
  writeTar,
  type DeployHookPorts,
  type DeployPlan,
} from './deploy-hook.js';
import { setRedactionSource } from './secrets/redact.js';

const AGENT = 'deploy.witness';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OWNER = createTestAccount(dbApi, {
  email: `deploy-owner-${randomUUID()}@example.test`, name: 'Deploy Owner', passwordHash: 'x', isSuperadmin: true,
});

function seedAgent(cwd: string): void {
  // A General above the merge worker: without one, an unattended deploy_rebuild request is
  // refused at once (ticket 66) and opens no card, but these tests need the person's card.
  const generalDir = join(TIMON_HOME, 'agents', 'deploy.general');
  mkdirSync(generalDir, { recursive: true });
  writeFileSync(join(generalDir, 'config.json'), JSON.stringify({
    name: 'deploy.general', cwd, backend: 'claude', model: 'sonnet', role: 'orchestrator',
  }));
  dbApi.setSetting('orchestrator.main.agent', 'deploy.general');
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
    runtimeModel: Buffer.from('{"services":{}}', 'utf8'),
    generation: 1,
    composePath: '/repo/docker-compose.yml',
    ...over,
  };
}

/** Docker CLI args the deploy runner may spawn (never hit a real daemon in tests). */
function isDockerCliArgs(args: readonly string[]): boolean {
  return args[0] === 'buildx' || args[0] === 'tag' || args[0] === 'compose' || args[0] === 'image';
}

function isImageTagArgs(args: readonly string[]): boolean {
  return (args[0] === 'tag') || (args[0] === 'image' && args[1] === 'tag');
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
  setSetting('TIMON_COMPOSE_PROJECT', null);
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

test('a daemon token cannot change TIMON_COMPOSE_PROJECT; a person can', async () => {
  // Catches: TIMON_COMPOSE_PROJECT writable by daemon/mission token (same hole as the deploy-hook enable flag)
  dbApi.createSession({
    userId: OWNER.id, tokenHash: hashSessionToken('compose-proj-session'), expiresAt: Date.now() + 60_000,
  });
  const missionId = randomUUID();
  dbApi.createMission(missionId, AGENT, 'try project', undefined, OWNER.id);
  const raw = issueMissionApiToken(missionId);

  const app = express();
  app.use(createDaemonAuthMiddleware({ token: 'compose-proj-daemon', required: true }));
  app.use(express.json());
  registerSettingsRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const agent = await fetch(`${base}/api/settings/TIMON_COMPOSE_PROJECT`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${raw}` },
      body: JSON.stringify({ value: 'evil-project' }),
    });
    assert.equal(agent.status, 403);
    invalidateSettingsCache();
    assert.equal(settingStr('TIMON_COMPOSE_PROJECT'), '');

    const daemon = await fetch(`${base}/api/settings/TIMON_COMPOSE_PROJECT`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer compose-proj-daemon' },
      body: JSON.stringify({ value: 'evil-project' }),
    });
    assert.equal(daemon.status, 403);
    invalidateSettingsCache();
    assert.equal(settingStr('TIMON_COMPOSE_PROJECT'), '');

    const person = await fetch(`${base}/api/settings/TIMON_COMPOSE_PROJECT`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: `${SESSION_COOKIE}=compose-proj-session`,
      },
      body: JSON.stringify({ value: 'trusted-stack' }),
    });
    assert.equal(person.status, 200);
    invalidateSettingsCache();
    assert.equal(settingStr('TIMON_COMPOSE_PROJECT'), 'trusted-stack');
  } finally {
    server.close();
    setSetting('TIMON_COMPOSE_PROJECT', null);
    invalidateSettingsCache();
  }
});

test('production askPerson card shows the Compose project name', async () => {
  // Catches: approval card that omits project, so a person cannot see which -p the deploy will use
  const repo = join(TIMON_HOME, 'repos', `card-proj-${randomUUID().slice(0, 8)}`);
  const { missionId, taskId } = freshMerge(repo, OWNER.id);
  expirePendingForMission(missionId);
  const task = dbApi.getTaskByMission(missionId)!;
  assert.equal(task.id, taskId);

  const decisionP = defaultAskPerson({
    missionId,
    task,
    sha: SHA,
    services: ['app'],
    repoDir: repo,
    contextDigests: { app: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    runtimeDigest: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    project: 'trusted-stack',
  });
  await new Promise((r) => setImmediate(r));
  const card = listPending(missionId).find((p) => p.tool_name === 'deploy_rebuild');
  assert.ok(card, 'production askPerson must raise a deploy_rebuild card');
  assert.equal((card.input as { project?: string }).project, 'trusted-stack');
  assert.match(String((card.input as { message?: string }).message), /trusted-stack/);
  assert.equal(resolvePermission(card.id, { behavior: 'deny', message: 'no' }, 'chat_card'), true);
  assert.equal(await decisionP, false);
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

test('allowing the General\'s merge card replays no late answer: the daemon integrates and sends MERGE-ANSWER', async () => {
  const { INTEGRATE_TOOL } = await import('./general-integrate-approval.js');
  assert.equal(replaysLateAnswer(INTEGRATE_TOOL), false);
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

test('handleMergeDeploy forwards prepared project into askPerson', async () => {
  // Catches: preparePlan.project never passed to askPerson, so the production card cannot show -p
  const repo = join(TIMON_HOME, 'repos', `fwd-proj-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo, OWNER.id);
  let seen: string | undefined;
  const p = ports({
    isEnabled: () => true,
    askPerson: async (ctx) => {
      seen = ctx.project;
      return false;
    },
  });
  await handleMergeDeploy(missionId, p);
  assert.equal(seen, 'proj');
});

test('approved, but the checkout moved on since the merge: no build', async (t) => {
  // Catches: skipping the post-click checkoutIsAt check (or only failing the pre-card
  // check), so an approved deploy still starts after HEAD moved. The two pre-approval
  // calls alone must not satisfy this test — a checkout check after the approval click
  // is required, and the production deploy runner must never be invoked.
  const repo = join(TIMON_HOME, 'repos', `moved-${randomUUID().slice(0, 8)}`);
  const { missionId } = freshMerge(repo);
  let checksBeforeAsk = 0;
  let checksAfterAsk = 0;
  let asked = false;
  let deployRunnerCalled = false;
  const dockerish: string[][] = [];
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    if (isDockerCliArgs(args)) {
      dockerish.push([...args]);
      return fakeChild({ code: 0 });
    }
    return realSpawn(file, [...args], opts);
  });
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => { asked = true; return true; },
    checkoutIsAt: async () => {
      if (asked) {
        checksAfterAsk += 1;
        return false;
      }
      checksBeforeAsk += 1;
      return true;
    },
    // Production deploy runner — only docker/git ports are faked above.
    deployServices: (repoDir, task, plan, done) => {
      deployRunnerCalled = true;
      rebuildServices(repoDir, task, plan, done);
    },
  });
  await handleMergeDeploy(missionId, p);
  assert.equal(asked, true, 'person must see the card before the post-click check');
  assert.ok(checksBeforeAsk >= 1, `pre-approval checkout must run (before=${checksBeforeAsk})`);
  assert.ok(checksAfterAsk >= 1, `post-approval checkout must run after the click (after=${checksAfterAsk})`);
  assert.equal(deployRunnerCalled, false, 'production deploy runner must not start after moved checkout');
  assert.equal(dockerish.length, 0, `no docker deploy after moved checkout: ${dockerish.map((a) => a.join(' ')).join(' | ')}`);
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

test('container image id mismatch is reported as failure (no live build)', async (t) => {
  // Catches: an invalid verify command (or skipping the running≠built check) so a
  // mismatch is never reported, and a live `up -d --build` retry after verify fails.
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const plan: DeployPlan = {
    sha,
    project: composeProjectName(repo),
    services: ['app'],
    contextDigests: { app: built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      return { code: 0, stdout: 'cid-mismatch\n', stderr: '' };
    }
    if (args[0] === 'inspect' || args.includes('inspect')) {
      return { code: 0, stdout: 'sha256:other-running-iid\n', stderr: '' };
    }
    return realExec(file, args, opts as never);
  });

  const spawnArgs: string[][] = [];
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    const dockerish = isDockerCliArgs(args);
    if (!dockerish) return realSpawn(file, [...args], opts);
    spawnArgs.push([...args]);
    const child = fakeChild({ code: 0 });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const taskId = randomUUID();
  const task = {
    id: taskId,
    title: 'merge app',
    agent_name: AGENT,
    type: 'merge',
    status: 'DONE',
  } as ReturnType<typeof dbApi.getTaskByMission> & object;

  const logged: string[] = [];
  const log = console.log;
  const errLog = console.error;
  console.log = (...a: unknown[]) => { logged.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
  try {
    await new Promise<void>((done) => {
      rebuildServices(repo, task as never, plan, done);
    });
  } finally {
    console.log = log;
    console.error = errLog;
  }

  const notes = (db.prepare(
    `SELECT payload FROM agent_messages WHERE kind = 'notification' ORDER BY created_at DESC LIMIT 20`,
  ).all() as { payload: string }[])
    .map((r) => {
      try { return JSON.parse(r.payload) as { body?: string; task_id?: string }; }
      catch { return {}; }
    })
    .filter((p) => p.task_id === taskId)
    .map((p) => p.body ?? '');

  assert.ok(
    logged.some((l) => /does not match the built image id/i.test(l)),
    `expected mismatch from production runner: ${logged.join('\n')}`,
  );
  assert.ok(
    notes.some((b) => /not P24-verified/i.test(b)),
    `expected not P24-verified hint in notification: ${notes.join('\n')}`,
  );
  assert.equal(
    spawnArgs.some((a) => a.includes('up') && a.includes('--build')),
    false,
    'must not fall back to a live compose build',
  );
});

test('build failure never falls back to a live build; hint is not P24-verified', async (t) => {
  // Catches: retrying a failed buildx with a live `compose up -d --build`, or omitting
  // the not-P24-verified manual hint from the production failure path.
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const plan: DeployPlan = {
    sha,
    project: composeProjectName(repo),
    services: ['app'],
    contextDigests: { app: built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const spawnArgs: string[][] = [];
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    const dockerish = isDockerCliArgs(args);
    if (!dockerish) return realSpawn(file, [...args], opts);
    spawnArgs.push([...args]);
    if (args[0] === 'buildx') {
      return fakeChild({ code: 1, stderr: 'buildx: no space left on device\n' });
    }
    return fakeChild({ code: 0 });
  });

  const taskId = randomUUID();
  const task = {
    id: taskId,
    title: 'merge app',
    agent_name: AGENT,
    type: 'merge',
    status: 'DONE',
  } as ReturnType<typeof dbApi.getTaskByMission> & object;

  const logged: string[] = [];
  const log = console.log;
  const errLog = console.error;
  console.log = (...a: unknown[]) => { logged.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
  try {
    await new Promise<void>((done) => {
      rebuildServices(repo, task as never, plan, done);
    });
  } finally {
    console.log = log;
    console.error = errLog;
  }

  const notes = (db.prepare(
    `SELECT payload FROM agent_messages WHERE kind = 'notification' ORDER BY created_at DESC LIMIT 20`,
  ).all() as { payload: string }[])
    .map((r) => {
      try { return JSON.parse(r.payload) as { body?: string; task_id?: string }; }
      catch { return {}; }
    })
    .filter((p) => p.task_id === taskId)
    .map((p) => p.body ?? '');

  assert.ok(
    logged.some((l) => /build of app failed/i.test(l)),
    `expected production build failure: ${logged.join('\n')}`,
  );
  assert.ok(
    notes.some((b) => /not P24-verified/i.test(b)),
    `expected not P24-verified hint in notification: ${notes.join('\n')}`,
  );
  assert.equal(
    spawnArgs.some((a) => a.includes('up') && a.includes('--build')),
    false,
    'must not retry with a live compose build',
  );
  assert.equal(
    spawnArgs.filter((a) => a.includes('up')).length,
    0,
    'up must not run after buildx failure',
  );
});

test('buildx stderr with certificate not verified is a hard failure; later services skipped', async (t) => {
  // Catches: classifying any error matching /not verified/ as a soft verify miss, so a
  // buildx TLS failure continues the loop and deploys later services on old images.
  const { repo, sha } = appRepo();
  const configJson = '{"services":{"app":{},"telegram-poll":{}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const plan: DeployPlan = {
    sha,
    project: composeProjectName(repo),
    services: ['app', 'telegram-poll'],
    contextDigests: { app: built.digest, 'telegram-poll': built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const upServices: string[] = [];
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    const dockerish = isDockerCliArgs(args);
    if (!dockerish) return realSpawn(file, [...args], opts);
    if (args[0] === 'buildx') {
      return fakeChild({ code: 1, stderr: 'ERROR: failed to authorize: certificate not verified\n' });
    }
    const child = fakeChild({ code: 0 });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      if (args.includes('up')) upServices.push(args[args.length - 1]!);
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const taskId = randomUUID();
  const task = {
    id: taskId,
    title: 'merge app',
    agent_name: AGENT,
    type: 'merge',
    status: 'DONE',
  } as ReturnType<typeof dbApi.getTaskByMission> & object;

  const logged: string[] = [];
  const log = console.log;
  const errLog = console.error;
  console.log = (...a: unknown[]) => { logged.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
  try {
    await new Promise<void>((done) => {
      rebuildServices(repo, task as never, plan, done);
    });
  } finally {
    console.log = log;
    console.error = errLog;
  }

  const notes = (db.prepare(
    `SELECT payload FROM agent_messages WHERE kind = 'notification' ORDER BY created_at DESC LIMIT 20`,
  ).all() as { payload: string }[])
    .map((r) => {
      try { return JSON.parse(r.payload) as { title?: string; body?: string; task_id?: string }; }
      catch { return {}; }
    })
    .filter((p) => p.task_id === taskId);

  assert.equal(upServices.length, 0, `no up after buildx failure; got ${upServices.join(',')}`);
  assert.ok(
    logged.some((l) => /build of app failed/i.test(l) && /certificate not verified/i.test(l)),
    `expected hard build failure: ${logged.join('\n')}`,
  );
  assert.ok(
    logged.some((l) => /skipped after failure of app/i.test(l) && l.includes('telegram-poll')),
    `expected telegram-poll named as skipped: ${logged.join('\n')}`,
  );
  assert.ok(
    notes.some((n) => /Deploy failed:\s*app/i.test(n.title ?? '') || /Deploy failed:\s*app/i.test(n.body ?? '')),
    `expected Deploy failed notification, not soft verify: ${JSON.stringify(notes)}`,
  );
  assert.equal(
    notes.some((n) => /Deploy not verified/i.test(n.title ?? '') || /Deploy not verified/i.test(n.body ?? '')),
    false,
    `must not treat TLS stderr as soft verify: ${JSON.stringify(notes)}`,
  );
  assert.ok(
    notes.some((n) => /Skipped \(not attempted\):\s*telegram-poll/i.test(n.body ?? '')),
    `expected skipped service named in body: ${notes.map((n) => n.body).join('\n')}`,
  );
});

test('build stderr is redacted before the tail cut; presigned query values stay masked', async (t) => {
  // Catches: slicing stderr before redaction (secret straddling the cut stays visible)
  // and leaving signed query parameter values intact in the failure message.
  const secret = 'KNOWN_DEPLOY_SECRET_VALUE';
  assert.ok(secret.length >= 12);
  const overlap = 5; // chars of the secret that sit before slice(-1500)
  const urlPart = ' fetch https://cdn.example.com/artifact?X-Amz-Signature=presignSIG999&token=leakTok failed';
  const afterInWindow = secret.length - overlap;
  const afterLen = 1500 - afterInWindow;
  const after = `${'A'.repeat(Math.max(0, afterLen - urlPart.length))}${urlPart}`;
  const pad = 'P'.repeat(80);
  const stderr = `${pad}${secret}${after}`;
  const cutStart = stderr.length - 1500;
  assert.equal(cutStart, pad.length + overlap, 'control: cut falls inside the secret');
  const leakedSuffix = secret.slice(overlap);
  assert.ok(
    stderr.slice(-1500).includes(leakedSuffix),
    'control: a cut-then-redact path would still see a secret suffix',
  );
  assert.equal(stderr.slice(-1500).includes(secret), false, 'control: full secret is not in the cut window');

  const previous = setRedactionSource(() => [secret]);
  try {
    const { repo, sha } = appRepo();
    const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"}}}\n';
    const runtimeModel = Buffer.from(configJson, 'utf8');
    const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
    const built = await contextTarFromGit(repo, sha, 'app');
    assert.ok(typeof built === 'object', String(built));
    const generation = bumpMergeGeneration(repo);
    const plan: DeployPlan = {
      sha,
      project: composeProjectName(repo),
      services: ['app'],
      contextDigests: { app: built.digest },
      runtimeDigest,
      runtimeModel,
      generation,
      composePath: composeFile(repo)!,
    };

    const realSpawn = deployProcess.spawn.bind(deployProcess);
    t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
      const dockerish = isDockerCliArgs(args);
      if (!dockerish) return realSpawn(file, [...args], opts);
      if (args[0] === 'buildx') return fakeChild({ code: 1, stderr });
      return fakeChild({ code: 0 });
    });

    const err = await deployServiceFromGit(repo, 'app', plan);
    assert.equal(err.kind, 'failed', 'build must fail');
    assert.match(err.message, /build of app failed/);
    assert.equal(err.message.includes(secret), false, `secret leaked in: ${err.message}`);
    for (let i = 1; i < secret.length; i++) {
      assert.equal(
        err.message.includes(secret.slice(i)),
        false,
        `secret suffix from cut point leaked (${i}): ${err.message}`,
      );
    }
    assert.equal(err.message.includes('presignSIG999'), false, `signature leaked in: ${err.message}`);
    assert.equal(err.message.includes('leakTok'), false, `token leaked in: ${err.message}`);
    assert.match(err.message, /X-Amz-Signature=\*\*\*/);
  } finally {
    setRedactionSource(previous);
  }
});

test('lock is per repo: a second deploy while one is in flight is queued', async () => {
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
  let finishSecond: () => void = () => {};
  const secondDone = new Promise<void>((resolve) => { finishSecond = resolve; });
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
      finishSecond();
    },
  });
  try {
    const run1 = handleMergeDeploy(first.missionId, shared);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await handleMergeDeploy(missionId2, shared);
    assert.equal(started, 1, 'only one deploy runs while the repo lock is held');
    assert.ok(logged.some((l) => l.includes('queued newest')), logged.join('\n'));
    releaseFirst();
    await run1;
    await Promise.race([secondDone, new Promise((_, rej) => setTimeout(() => rej(new Error('queued deploy did not run')), 2000))]);
  } finally {
    console.log = log;
  }
  assert.equal(started, 2, 'queued approval runs after the lock is released');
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

/** Fake child for spawn mocks: optional stdin error code, records writes. */
function fakeChild(opts: {
  code?: number;
  stderr?: string;
  stdout?: string;
  onWrite?: (buf: Buffer) => void;
  stdinError?: string;
} = {}): ChildProcess {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: EventEmitter & {
      write: (buf: Buffer, cb?: (err?: Error | null) => void) => boolean;
      end: () => void;
    };
    kill: () => void;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const stdin = new EventEmitter() as typeof child.stdin;
  stdin.write = (buf: Buffer, cb?: (err?: Error | null) => void) => {
    opts.onWrite?.(buf);
    if (opts.stdinError) {
      const err = Object.assign(new Error(`write ${opts.stdinError}`), { code: opts.stdinError });
      setImm(() => {
        stdin.emit('error', err);
        cb?.(err);
        child.emit('close', opts.code ?? 1);
      });
      return true;
    }
    cb?.(null);
    return true;
  };
  stdin.end = () => {
    if (!opts.stdinError) {
      setImm(() => {
        if (opts.stdout) child.stdout.emit('data', Buffer.from(opts.stdout));
        if (opts.stderr) child.stderr.emit('data', Buffer.from(opts.stderr));
        child.emit('close', opts.code ?? 0);
      });
    }
  };
  child.stdin = stdin;
  child.kill = () => { child.emit('close', 124); };
  return child as unknown as ChildProcess;
}

test('runBinary: stdin EPIPE is a normal failure result', async (t) => {
  // Catches: no stdin error listener → uncaught EPIPE/ERR_STREAM_DESTROYED when buildx dies early
  t.mock.method(deployProcess, 'spawn', () => fakeChild({ stdinError: 'EPIPE', code: 1 }));
  const r = await runBinary('docker', ['buildx', 'build', '--load', '-'], {
    input: Buffer.alloc(64 * 1024, 0x61),
    timeoutMs: 5_000,
  });
  assert.equal(r.code, 1);
  assert.match(r.stderr.toString('utf8'), /EPIPE/);
});

test('runBinary: stdin ERR_STREAM_DESTROYED is a normal failure result', async (t) => {
  // Catches: only EPIPE handled, ERR_STREAM_DESTROYED still uncaught
  t.mock.method(deployProcess, 'spawn', () => fakeChild({ stdinError: 'ERR_STREAM_DESTROYED', code: 1 }));
  const r = await runBinary('docker', ['buildx', 'build', '-'], {
    input: Buffer.from('partial-tar'),
    timeoutMs: 5_000,
  });
  assert.equal(r.code, 1);
  assert.match(r.stderr.toString('utf8'), /ERR_STREAM_DESTROYED/);
});

test('deployServiceFromGit: up feeds hashed config bytes on stdin (-f -); COMPOSE_DISABLE_ENV_FILE=1; config and ps argv are exact', async (t) => {
  // Catches: up that re-reads live compose files after hashing; a later .env change would reach deploy
  // Catches: up that still loads the project .env (default dotenv) even though the hashed model is on stdin
  // Catches: docker compose ps -q --no-deps (flag does not exist → false image mismatch)
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const composePath = composeFile(repo)!;
  const project = composeProjectName(repo);
  const plan: DeployPlan = {
    sha,
    project,
    services: ['app'],
    contextDigests: { app: built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath,
  };

  const execCalls: string[][] = [];
  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      execCalls.push(['config', ...args]);
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      execCalls.push(['ps', ...args]);
      return { code: 0, stdout: 'container-id-app\n', stderr: '' };
    }
    if (args[0] === 'inspect' || args.includes('inspect')) {
      execCalls.push(['inspect', ...args]);
      return { code: 0, stdout: 'sha256:built-iid\n', stderr: '' };
    }
    return realExec(file, args, opts as never);
  });

  const spawnCalls: { args: string[]; stdin: Buffer; env?: NodeJS.ProcessEnv }[] = [];
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    const dockerish = isDockerCliArgs(args);
    if (!dockerish) return realSpawn(file, [...args], opts);
    let stdinBuf = Buffer.alloc(0);
    const child = fakeChild({
      code: 0,
      onWrite: (buf) => { stdinBuf = Buffer.concat([stdinBuf, buf]); },
    });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      spawnCalls.push({ args: [...args], stdin: stdinBuf, env: opts?.env as NodeJS.ProcessEnv | undefined });
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) {
        writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      }
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const err = await deployServiceFromGit(repo, 'app', plan);
  assert.equal(err.kind, 'ok', err.message);

  const configCall = execCalls.find((c) => c[0] === 'config');
  assert.ok(configCall, 'compose config was called');
  assert.ok(configCall!.includes('--format') && configCall!.includes('json'));

  const up = spawnCalls.find((c) => c.args.includes('up'));
  assert.ok(up, `up spawn missing; spawns=${spawnCalls.map((c) => c.args.join(' ')).join(' | ')}`);
  assert.ok(up!.args.includes('-f'), up!.args.join(' '));
  assert.equal(up!.args[up!.args.indexOf('-f') + 1], '-', 'up must read the model from stdin');
  assert.ok(up!.args.includes('--project-directory'), up!.args.join(' '));
  assert.equal(up!.args[up!.args.indexOf('--project-directory') + 1], repo);
  assert.ok(up!.args.includes('--no-build') && up!.args.includes('--pull') && up!.args.includes('never'));
  assert.ok(up!.args.includes('--no-deps'));
  assert.ok(up!.stdin.equals(runtimeModel), 'up stdin must be the exact hashed config bytes');
  assert.equal(up!.env?.COMPOSE_DISABLE_ENV_FILE, '1', 'up must disable default .env after scrub');
  assert.equal(up!.env?.COMPOSE_FILE, undefined, 'agent COMPOSE_* overrides stay scrubbed');
  assert.equal(up!.env?.GIT_NO_REPLACE_OBJECTS, '1');

  const ps = execCalls.find((c) => c[0] === 'ps');
  assert.ok(ps, 'compose ps was called');
  assert.equal(ps!.includes('--no-deps'), false, 'ps has no --no-deps (flag does not exist)');
  assert.ok(ps!.includes('-q'));
  // Catches: `ps -q` without `-a` skips a replica that exited before verification (p24codex12 #1).
  assert.ok(ps!.includes('-a'));
  assert.ok(ps!.includes('app'));
});

test('manualHint names the Compose project with -p', () => {
  // Catches: notification/manual command that omits -p and targets the checkout basename instead of TIMON_COMPOSE_PROJECT
  assert.match(manualHint('/repo', ['app', 'docs'], 'trusted-stack'), /docker compose -p trusted-stack up -d --build app docs/);
});

test('unread container id is not verified; remaining services still deploy', async (t) => {
  // Catches: unread id reported as mismatch; service loop stops and leaves later services on old images
  const { repo, sha } = appRepo();
  const configJson = '{"services":{"app":{},"telegram-poll":{}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const plan: DeployPlan = {
    sha,
    project: composeProjectName(repo),
    services: ['app', 'telegram-poll'],
    contextDigests: { app: built.digest, 'telegram-poll': built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  let psCount = 0;
  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      psCount += 1;
      if (psCount === 1) return { code: 1, stdout: '', stderr: 'cannot list' };
      return { code: 0, stdout: 'cid-poll\n', stderr: '' };
    }
    if (args[0] === 'inspect' || args.includes('inspect')) {
      return { code: 0, stdout: 'sha256:built-iid\n', stderr: '' };
    }
    return realExec(file, args, opts as never);
  });

  const upServices: string[] = [];
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    const dockerish = isDockerCliArgs(args);
    if (!dockerish) return realSpawn(file, [...args], opts);
    const child = fakeChild({ code: 0 });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      if (args.includes('up')) {
        upServices.push(args[args.length - 1]!);
      }
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const task = {
    id: randomUUID(),
    title: 'merge app',
    agent_name: AGENT,
    type: 'merge',
    status: 'DONE',
  } as ReturnType<typeof dbApi.getTaskByMission> & object;

  const logged: string[] = [];
  const log = console.log;
  const errLog = console.error;
  console.log = (...a: unknown[]) => { logged.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
  try {
    await new Promise<void>((done) => {
      rebuildServices(repo, task as never, plan, done);
    });
  } finally {
    console.log = log;
    console.error = errLog;
  }

  assert.deepEqual(upServices, ['app', 'telegram-poll'], 'both services reached up');
  assert.ok(
    logged.some((l) => /not verified/i.test(l) && l.includes('app')),
    `expected not verified for app: ${logged.join('\n')}`,
  );
  assert.ok(
    logged.some((l) => l.includes('telegram-poll') && /rebuilt|restarted/i.test(l)),
    `expected telegram-poll success: ${logged.join('\n')}`,
  );
});

test('contextTarFromGit ignores git replace refs: tar has original blob bytes', async () => {
  // Catches: type check / ls-tree / cat-file --batch honoring replacement refs so digests
  // match the recorded SHA while the tar carries substituted content.
  const { repo, sha, git } = appRepo();
  const origBlob = execFileSync('git', ['-C', repo, 'rev-parse', `${sha}:app/a.txt`], { encoding: 'utf8' }).trim();
  const origBytes = execFileSync('git', ['-C', repo, '--no-replace-objects', 'cat-file', 'blob', origBlob]);
  const repBlob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], {
    input: 'REPLACED-BY-git-replace\n',
    encoding: 'utf8',
  }).trim();
  git('replace', origBlob, repBlob);
  assert.equal(
    execFileSync('git', ['-C', repo, 'cat-file', 'blob', origBlob], { encoding: 'utf8' }),
    'REPLACED-BY-git-replace\n',
    'control: without scrubbing, replace is active',
  );
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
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
  assert.deepEqual(found, origBytes, 'tar payload is the original blob, not the replacement');
});

test('parseContextTree refuses directory-prefix case collisions and literal backslashes', () => {
  // Catches: comparing only full lowercase paths (Foo/a + foo/b accepted) and converting
  // backslashes before validation (a literal \ in a git path becomes a tar separator).
  const dirCollision =
    '100644 blob aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tapp/Dockerfile\0' +
    '100644 blob bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tapp/Foo/a\0' +
    '100644 blob cccccccccccccccccccccccccccccccccccccccc\tapp/foo/b\0';
  assert.match(String(parseContextTree(dirCollision, 'app')), /case collision/);
  const withBackslash =
    '100644 blob aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tapp/Dockerfile\0' +
    '100644 blob bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tapp/dir\\file.txt\0';
  const slashWhy = String(parseContextTree(withBackslash, 'app'));
  assert.match(slashWhy, /unsafe|backslash|\\\\/i);
  assert.ok(slashWhy.includes('dir\\file.txt') || /backslash/i.test(slashWhy), slashWhy);
});
test('deployChildEnv drops mixed-case Docker_Config and sets GIT_NO_REPLACE_OBJECTS', () => {
  // Catches: scrubber matching only uppercase keys so Docker_Config survives on Windows;
  // and forgetting to pin replacement refs off after scrubbing GIT_*.
  const env = deployChildEnv({
    PATH: '/usr/bin',
    Docker_Config: '/tmp/mixed-docker-config',
    docker_config: '/tmp/lower-docker-config',
    Git_Index_File: '/tmp/evil-index',
    COMPOSE_PROJECT_NAME: 'evil',
  });
  assert.equal(env.Docker_Config, undefined);
  assert.equal(env.docker_config, undefined);
  assert.equal(env.Git_Index_File, undefined);
  assert.equal(env.COMPOSE_PROJECT_NAME, undefined);
  assert.equal(env.GIT_NO_REPLACE_OBJECTS, '1');
  assert.equal(env.PATH, '/usr/bin');
});

test('checkoutIsAt ignores inherited GIT_INDEX_FILE', async () => {
  // Catches: checkout guard omitting deployChildEnv so an inherited GIT_INDEX_FILE makes
  // a dirty alternate index look like the live checkout.
  const repo = join(TIMON_HOME, 'repos', `idx-${randomUUID().slice(0, 8)}`);
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'tracked.txt'), 'clean\n');
  git('add', 'tracked.txt');
  git('commit', '-qm', 'clean');
  const sha = git('rev-parse', 'HEAD');
  assert.equal(await checkoutIsAt(repo, sha), true);

  // Alternate index lives outside the worktree so it cannot appear as `??` noise.
  const altIndex = join(TIMON_HOME, 'repos', `idx-alt-${randomUUID().slice(0, 8)}.index`);
  copyFileSync(join(repo, '.git', 'index'), altIndex);
  writeFileSync(join(repo, 'tracked.txt'), 'staged-in-alt\n');
  execFileSync('git', ['-C', repo, 'add', 'tracked.txt'], {
    encoding: 'utf8',
    env: { ...process.env, GIT_INDEX_FILE: altIndex },
  });
  writeFileSync(join(repo, 'tracked.txt'), 'clean\n');
  const dirtyUnderAlt = execFileSync('git', ['-C', repo, 'status', '--porcelain'], {
    encoding: 'utf8',
    env: { ...process.env, GIT_INDEX_FILE: altIndex },
  }).trim();
  assert.notEqual(dirtyUnderAlt, '', 'control: alternate index is dirty');
  assert.equal(git('status', '--porcelain'), '', 'control: real index + worktree are clean');

  const prev = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = altIndex;
  try {
    assert.equal(await checkoutIsAt(repo, sha), true, 'production checkout guard must scrub GIT_INDEX_FILE');
  } finally {
    if (prev === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = prev;
  }
});

test('gitChangedFiles ignores inherited GIT_DIR', async () => {
  // Catches: changed-file discovery omitting deployChildEnv so an inherited GIT_DIR
  // redirects diff/show away from the merge checkout.
  const repo = join(TIMON_HOME, 'repos', `chg-${randomUUID().slice(0, 8)}`);
  const decoy = join(TIMON_HOME, 'repos', `decoy-${randomUUID().slice(0, 8)}`);
  mkdirSync(join(repo, 'app'), { recursive: true });
  mkdirSync(decoy, { recursive: true });
  const gitRepo = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
  const gitDecoy = (...args: string[]) => execFileSync('git', ['-C', decoy, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
  gitRepo('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'app', 'a.txt'), 'one\n');
  gitRepo('add', '.');
  gitRepo('commit', '-qm', 'one');
  writeFileSync(join(repo, 'app', 'a.txt'), 'two\n');
  writeFileSync(join(repo, 'app', 'b.txt'), 'new\n');
  gitRepo('add', '.');
  gitRepo('commit', '-qm', 'two');
  const sha = gitRepo('rev-parse', 'HEAD');
  gitDecoy('init', '-q', '-b', 'main');
  writeFileSync(join(decoy, 'only-decoy.txt'), 'decoy\n');
  gitDecoy('add', '.');
  gitDecoy('commit', '-qm', 'decoy');

  const prev = process.env.GIT_DIR;
  process.env.GIT_DIR = join(decoy, '.git');
  try {
    const files = await gitChangedFiles(repo, sha);
    assert.ok(files.some((f) => f.includes('app/')), `expected app changes, got ${JSON.stringify(files)}`);
    assert.equal(files.some((f) => f.includes('only-decoy')), false);
  } finally {
    if (prev === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prev;
  }
});

test('no compose project setting: production preparePlan offers no card', async () => {
  // Catches: guessing Compose project from the checkout directory basename when
  // TIMON_COMPOSE_PROJECT is unset, so a card is offered against the wrong -p name.
  assert.equal(setSetting('TIMON_COMPOSE_PROJECT', null).ok, true);
  invalidateSettingsCache();
  const repo = join(TIMON_HOME, 'repos', `noproj-${randomUUID().slice(0, 8)}`);
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'docker-compose.yml'), 'services: {}\n');
  const why = await prepareDeployPlan(repo, SHA, ['app'], 1);
  assert.equal(typeof why, 'string', 'must refuse without a trusted project');
  assert.match(String(why), /compose project not configured/i);

  const { missionId } = freshMerge(repo);
  let asked = 0;
  const p = ports({
    isEnabled: () => true,
    askPerson: async () => { asked += 1; return true; },
    // Production preparePlan — do not inject a test copy of the callback.
    preparePlan: prepareDeployPlan,
  });
  await handleMergeDeploy(missionId, p);
  assert.equal(asked, 0, 'no permission card when project is not configured');
  assert.deepEqual(p.rebuilds, []);
});

test('generation bumped during checkout check: production deploy reaches no up', async (t) => {
  // Catches: generation only checked before the runtime/checkout awaits, so an older
  // approved deploy can still reach `up` after a newer merge bumps the generation.
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const plan: DeployPlan = {
    sha,
    project: 'proj',
    services: ['app'],
    contextDigests: { app: built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('status') && args.includes('--porcelain')) {
      // Bump during the checkout guard (after runtime digest recheck).
      bumpMergeGeneration(repo);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args.includes('rev-parse')) {
      return { code: 0, stdout: `${sha}\n`, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      return { code: 0, stdout: 'cid\n', stderr: '' };
    }
    if (args[0] === 'inspect' || args.includes('inspect')) {
      return { code: 0, stdout: 'sha256:built-iid\n', stderr: '' };
    }
    return realExec(file, args, opts as never);
  });

  const spawnCalls: string[][] = [];
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    const dockerish = isDockerCliArgs(args);
    if (!dockerish) return realSpawn(file, [...args], opts);
    const child = fakeChild({ code: 0 });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      spawnCalls.push([...args]);
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const err = await deployServiceFromGit(repo, 'app', plan);
  assert.equal(err.kind, 'failed', 'must abort before up');
  assert.match(err.message, /newer merge|aborted before up/i);
  assert.equal(spawnCalls.some((a) => a.includes('up')), false, 'up must not run after generation bump');
});

test('approval while deploy in flight: newest queued runs after lock', async () => {
  // Catches: repo lock dropping a newer approval with only a log entry, so the
  // newest approved merge never deploys after the in-flight one finishes.
  const repo = join(TIMON_HOME, 'repos', `queue-${randomUUID().slice(0, 8)}`);
  const first = freshMerge(repo, null, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  seedAgent(repo);

  const secondSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const thirdSha = 'cccccccccccccccccccccccccccccccccccccccc';
  function mergeAt(sha: string, title: string): string {
    const taskId = randomUUID();
    const missionId = randomUUID();
    dbApi.createTask(taskId, title, AGENT, { type: 'merge' });
    dbApi.setTaskMergedSha(taskId, sha);
    dbApi.updateTaskStatus(taskId, 'DONE');
    dbApi.createMission(missionId, AGENT, 'merge', undefined, null);
    dbApi.finishMission(missionId, 'completed', 0);
    linkTaskMission(taskId, missionId);
    return missionId;
  }
  const missionId2 = mergeAt(secondSha, 'merge second');
  const missionId3 = mergeAt(thirdSha, 'merge third');

  let releaseFirst: () => void = () => {};
  const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const started: string[] = [];
  let finishSecond: () => void = () => {};
  const secondDone = new Promise<void>((resolve) => { finishSecond = resolve; });

  const shared: DeployHookPorts = ports({
    isEnabled: () => true,
    askPerson: async () => true,
    changedFiles: async () => ['app/a.ts'],
    // Real generation: each card bumps it; only the lock/queue path is under test.
    mergeGeneration: currentMergeGeneration,
    preparePlan: async (_r, sha, services, generation) => fakePlan({
      sha,
      services,
      generation,
      contextDigests: Object.fromEntries(services.map((s) => [s, `ctx-${s}`])),
    }),
    deployServices: (_repo, _task, plan, done) => {
      started.push(plan.sha);
      if (started.length === 1) {
        void firstHeld.then(() => done());
        return;
      }
      done();
      if (plan.sha === thirdSha) finishSecond();
    },
  });

  const run1 = handleMergeDeploy(first.missionId, shared);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(started.length, 1, 'first deploy holds the lock');

  await handleMergeDeploy(missionId2, shared);
  await handleMergeDeploy(missionId3, shared);
  assert.equal(started.length, 1, 'queued approvals must not start while locked');

  releaseFirst();
  await run1;
  await Promise.race([secondDone, new Promise((_, rej) => setTimeout(() => rej(new Error('queued deploy did not run')), 2000))]);

  assert.deepEqual(started, [
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    thirdSha,
  ], 'only the newest queued approval runs after the lock');
});

test('slow older merge cannot bump past newer: B deploys, A does nothing', async () => {
  // Catches: bumping after await changedFiles without a checkout gate, so a slow A
  // resumes late, bumps past B's queued approval, and B aborts as stale when the lock drains.
  const repo = join(TIMON_HOME, 'repos', `slow-gen-${randomUUID().slice(0, 8)}`);
  const holdSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const shaA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const shaB = 'cccccccccccccccccccccccccccccccccccccccc';
  const hold = freshMerge(repo, null, holdSha);
  seedAgent(repo);

  function mergeAt(sha: string, title: string): string {
    const taskId = randomUUID();
    const missionId = randomUUID();
    dbApi.createTask(taskId, title, AGENT, { type: 'merge' });
    dbApi.setTaskMergedSha(taskId, sha);
    dbApi.updateTaskStatus(taskId, 'DONE');
    dbApi.createMission(missionId, AGENT, 'merge', undefined, null);
    dbApi.finishMission(missionId, 'completed', 0);
    linkTaskMission(taskId, missionId);
    return missionId;
  }
  const missionA = mergeAt(shaA, 'merge A slow');
  const missionB = mergeAt(shaB, 'merge B newer');

  let releaseHold: () => void = () => {};
  const holdGate = new Promise<void>((resolve) => { releaseHold = resolve; });
  let releaseAChanged: () => void = () => {};
  const aChangedGate = new Promise<void>((resolve) => { releaseAChanged = resolve; });
  let finishB: () => void = () => {};
  const bDone = new Promise<void>((resolve) => { finishB = resolve; });
  const started: string[] = [];
  // Whether each plan's generation was still current when its deploy began:
  // the production deploy step (deployServiceFromGit) aborts a stale one.
  const currentAtStart: Record<string, boolean> = {};

  const shared: DeployHookPorts = ports({
    isEnabled: () => true,
    askPerson: async () => true,
    // The checkout already moved on to B: the slow A fails its checkout check.
    checkoutIsAt: async (_repo, sha) => sha !== shaA,
    changedFiles: async (_repo, sha) => {
      if (sha === shaA) await aChangedGate;
      return ['app/a.ts'];
    },
    mergeGeneration: currentMergeGeneration,
    preparePlan: async (_r, sha, services, generation) => fakePlan({
      sha,
      services,
      generation,
      contextDigests: Object.fromEntries(services.map((s) => [s, `ctx-${s}`])),
    }),
    deployServices: (_repo, _task, plan, done) => {
      started.push(plan.sha);
      currentAtStart[plan.sha] = currentMergeGeneration(repo) === plan.generation;
      if (plan.sha === holdSha) {
        void holdGate.then(() => done());
        return;
      }
      done();
      if (plan.sha === shaB) finishB();
    },
  });

  const runHold = handleMergeDeploy(hold.missionId, shared);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(started.length, 1, 'hold deploy must own the lock');

  const runA = handleMergeDeploy(missionA, shared);
  await new Promise((r) => setImmediate(r));
  await handleMergeDeploy(missionB, shared);
  assert.equal(started.length, 1, 'A and B must not start while hold owns the lock');

  releaseAChanged();
  await runA;

  releaseHold();
  await runHold;
  await Promise.race([
    bDone,
    new Promise((_, rej) => setTimeout(() => rej(new Error('B queued approval did not deploy')), 2000)),
  ]);

  assert.deepEqual(started, [holdSha, shaB], 'B deploys after the lock; A must do nothing');
  assert.equal(started.includes(shaA), false, 'slow A must not deploy');
  assert.equal(currentAtStart[shaB], true, 'the slow A must not have made B stale before B ran');
});

test('late older merge after B opened a card: A bumps nothing, B still deploys', async () => {
  // Catches: bumpMergeGeneration on handler entry so A completing after B already opened
  // its card advances generation past B and B's valid approval is rejected as stale.
  const repo = join(TIMON_HOME, 'repos', `late-a-${randomUUID().slice(0, 8)}`);
  const shaA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const shaB = 'cccccccccccccccccccccccccccccccccccccccc';
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'docker-compose.yml'), 'services: {}\n');
  seedAgent(repo);

  function mergeAt(sha: string, title: string): string {
    const taskId = randomUUID();
    const missionId = randomUUID();
    dbApi.createTask(taskId, title, AGENT, { type: 'merge' });
    dbApi.setTaskMergedSha(taskId, sha);
    dbApi.updateTaskStatus(taskId, 'DONE');
    dbApi.createMission(missionId, AGENT, 'merge', undefined, null);
    dbApi.finishMission(missionId, 'completed', 0);
    linkTaskMission(taskId, missionId);
    return missionId;
  }
  const missionA = mergeAt(shaA, 'merge A late');
  const missionB = mergeAt(shaB, 'merge B first');

  const started: string[] = [];
  const cards: string[] = [];
  let finishB: () => void = () => {};
  const bDone = new Promise<void>((resolve) => { finishB = resolve; });
  // B's card stays open (approval pending) while the late A runs.
  let cardOpen: () => void = () => {};
  const bCardOpen = new Promise<void>((resolve) => { cardOpen = resolve; });
  let approveB: () => void = () => {};
  const bApproved = new Promise<void>((resolve) => { approveB = resolve; });

  const shared: DeployHookPorts = ports({
    isEnabled: () => true,
    askPerson: async (ctx) => {
      cards.push(ctx.sha);
      if (ctx.sha === shaB) {
        cardOpen();
        await bApproved;
      }
      return true;
    },
    // Checkout already at B when the late A runs.
    checkoutIsAt: async (_repo, sha) => sha === shaB,
    changedFiles: async () => ['app/a.ts'],
    mergeGeneration: currentMergeGeneration,
    preparePlan: async (_r, sha, services, generation) => fakePlan({
      sha,
      services,
      generation,
      contextDigests: Object.fromEntries(services.map((s) => [s, `ctx-${s}`])),
    }),
    deployServices: (_repo, _task, plan, done) => {
      started.push(plan.sha);
      done();
      if (plan.sha === shaB) finishB();
    },
  });

  const handlerB = handleMergeDeploy(missionB, shared);
  await bCardOpen;
  const genAfterB = currentMergeGeneration(repo);
  assert.equal(cards.includes(shaB), true, 'B must open its approval card');
  assert.deepEqual(started, [], 'B waits for its approval');
  assert.ok(genAfterB >= 1, 'B must have claimed a generation');

  await handleMergeDeploy(missionA, shared);

  assert.equal(currentMergeGeneration(repo), genAfterB, 'late A must not bump past B');
  assert.equal(cards.includes(shaA), false, 'late A must open no card');

  approveB();
  await handlerB;
  await Promise.race([
    bDone,
    new Promise((_, rej) => setTimeout(() => rej(new Error('B did not deploy after A')), 2000)),
  ]);
  assert.equal(started.includes(shaA), false, 'late A must not deploy');
  assert.deepEqual(started, [shaB], 'B remains the only deploy');
});

test('deployServiceFromGit: up pins iid via override; after verify retags compose image ref', async (t) => {
  // Catches: (a) retagging the compose default before/instead of the iid override so a
  // stale parallel build can reach a container; (b) skipping the post-verify
  // `docker image tag <iid> <compose ref>` so a TTS plugin restart rolls back to the old tag.
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const project = 'proj';
  const plan: DeployPlan = {
    sha,
    project,
    services: ['app'],
    contextDigests: { app: built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const execOrder: string[] = [];
  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      execOrder.push('ps');
      return { code: 0, stdout: 'cid-app\n', stderr: '' };
    }
    if (args[0] === 'inspect' || args.includes('inspect')) {
      execOrder.push('inspect');
      return { code: 0, stdout: 'sha256:built-iid\n', stderr: '' };
    }
    return realExec(file, args, opts as never);
  });

  const spawnCalls: { args: string[]; stdin: Buffer }[] = [];
  let overrideContent = '';
  let overridePathSeen = '';
  let overrideExistedAtUp = false;
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    const dockerish = isDockerCliArgs(args);
    if (!dockerish) return realSpawn(file, [...args], opts);
    let stdinBuf = Buffer.alloc(0);
    const child = fakeChild({
      code: 0,
      onWrite: (buf) => { stdinBuf = Buffer.concat([stdinBuf, buf]); },
    });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      spawnCalls.push({ args: [...args], stdin: stdinBuf });
      if (isImageTagArgs(args)) execOrder.push('tag');
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      if (args.includes('up')) {
        const fIdxs: number[] = [];
        for (let i = 0; i < args.length; i++) if (args[i] === '-f') fIdxs.push(i);
        if (fIdxs.length >= 2) {
          overridePathSeen = args[fIdxs[1]! + 1] ?? '';
          if (overridePathSeen && overridePathSeen !== '-') {
            overrideExistedAtUp = existsSync(overridePathSeen);
            if (overrideExistedAtUp) overrideContent = readFileSync(overridePathSeen, 'utf8');
          }
        }
      }
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const result = await deployServiceFromGit(repo, 'app', plan);
  assert.equal(result.kind, 'ok', result.message);

  const build = spawnCalls.find((c) => c.args[0] === 'buildx');
  assert.ok(build, 'buildx must run');
  assert.ok(build!.args.includes('--iidfile'), build!.args.join(' '));

  const up = spawnCalls.find((c) => c.args.includes('up'));
  assert.ok(up, 'up must run');
  const fPositions = up!.args.map((a, i) => (a === '-f' ? i : -1)).filter((i) => i >= 0);
  assert.equal(fPositions.length, 2, up!.args.join(' '));
  assert.equal(up!.args[fPositions[0]! + 1], '-', 'first -f must be stdin model');
  assert.notEqual(overridePathSeen, '-', 'second -f must be the generated override file');
  assert.notEqual(overridePathSeen, '', 'second -f path must be present');
  assert.equal(overrideExistedAtUp, true, `override must exist for up: ${overridePathSeen}`);
  assert.ok(up!.stdin.equals(runtimeModel), 'up stdin must stay the approved hashed model');
  assert.match(overrideContent, /image:\s*["']?sha256:built-iid["']?/);
  assert.match(overrideContent, /\bapp\b/);

  const tagCall = spawnCalls.find((c) => isImageTagArgs(c.args));
  assert.ok(tagCall, 'verified deploy must retag the compose image ref');
  const tagArgs = tagCall!.args;
  const iidIdx = tagArgs[0] === 'image' ? 2 : 1;
  const refIdx = iidIdx + 1;
  assert.equal(tagArgs[iidIdx], 'sha256:built-iid', tagArgs.join(' '));
  assert.equal(tagArgs[refIdx], composeImageRef(project, 'app', runtimeModel), tagArgs.join(' '));
  assert.equal(composeImageRef(project, 'app', runtimeModel), 'proj-app');
  const tagAt = execOrder.indexOf('tag');
  const inspectAt = execOrder.indexOf('inspect');
  assert.ok(inspectAt >= 0 && tagAt > inspectAt, `tag must run after inspect: ${execOrder.join(',')}`);
  const buildAt = spawnCalls.findIndex((c) => c.args[0] === 'buildx');
  const tagSpawnAt = spawnCalls.findIndex((c) => isImageTagArgs(c.args));
  assert.ok(buildAt >= 0 && tagSpawnAt > buildAt, 'tag must not run before build completes');
});

test('lock is per Compose project: two checkouts with the same project serialize', async () => {
  // Catches: lock keyed by checkout path so two checkouts sharing TIMON_COMPOSE_PROJECT
  // can race and one can start the other's image under the approved model of the first.
  const project = 'shared-stack';
  const repoA = join(TIMON_HOME, 'repos', `lock-a-${randomUUID().slice(0, 8)}`);
  const repoB = join(TIMON_HOME, 'repos', `lock-b-${randomUUID().slice(0, 8)}`);
  const agentA = 'deploy.lock.a';
  const agentB = 'deploy.lock.b';

  function seedNamed(name: string, cwd: string): void {
    const dir = join(TIMON_HOME, 'agents', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      name, cwd, backend: 'claude', model: 'sonnet',
    }));
  }
  function mergeOn(agent: string, repo: string, sha: string, title: string): string {
    seedNamed(agent, repo);
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'docker-compose.yml'), 'services: {}\n');
    const taskId = randomUUID();
    const missionId = randomUUID();
    dbApi.createTask(taskId, title, agent, { type: 'merge' });
    dbApi.setTaskMergedSha(taskId, sha);
    dbApi.updateTaskStatus(taskId, 'DONE');
    dbApi.createMission(missionId, agent, 'merge', undefined, null);
    dbApi.finishMission(missionId, 'completed', 0);
    linkTaskMission(taskId, missionId);
    return missionId;
  }

  const missionA = mergeOn(agentA, repoA, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'merge A');
  const missionB = mergeOn(agentB, repoB, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'merge B');

  let releaseFirst: () => void = () => {};
  const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let finishSecond: () => void = () => {};
  const secondDone = new Promise<void>((resolve) => { finishSecond = resolve; });
  const started: string[] = [];
  const logged: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { logged.push(args.join(' ')); };

  const shared: DeployHookPorts = ports({
    isEnabled: () => true,
    askPerson: async () => true,
    changedFiles: async () => ['app/a.ts'],
    mergeGeneration: () => 1,
    preparePlan: async (_r, sha, services) => fakePlan({
      sha,
      project,
      services,
      generation: 1,
      contextDigests: Object.fromEntries(services.map((s) => [s, `ctx-${s}`])),
    }),
    deployServices: (repoDir, _task, plan, done) => {
      started.push(`${plan.sha}@${repoDir}`);
      if (started.length === 1) {
        void firstHeld.then(() => done());
        return;
      }
      done();
      finishSecond();
    },
  });

  try {
    const run1 = handleMergeDeploy(missionA, shared);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(started.length, 1, 'first checkout holds the project lock');

    await handleMergeDeploy(missionB, shared);
    assert.equal(started.length, 1, 'second checkout must wait on the same project lock');
    assert.ok(logged.some((l) => l.includes('queued newest')), logged.join('\n'));

    releaseFirst();
    await run1;
    await Promise.race([
      secondDone,
      new Promise((_, rej) => setTimeout(() => rej(new Error('second checkout never ran')), 2000)),
    ]);
  } finally {
    console.log = log;
  }

  assert.equal(started.length, 2, 'queued checkout runs after the project lock releases');
  assert.ok(started[0]!.endsWith(repoA), started.join(' | '));
  assert.ok(started[1]!.endsWith(repoB), started.join(' | '));
});

test('newer merge during build: production path reaches no docker tag and no up', async (t) => {
  // Catches: retagging composeDefaultImage after buildx even when generation already moved,
  // so a stale build overwrites the stack tag before the abort before up.
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const plan: DeployPlan = {
    sha,
    project: 'proj',
    services: ['app'],
    contextDigests: { app: built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      return { code: 0, stdout: 'cid\n', stderr: '' };
    }
    if (args[0] === 'inspect' || args.includes('inspect')) {
      return { code: 0, stdout: 'sha256:built-iid\n', stderr: '' };
    }
    return realExec(file, args, opts as never);
  });

  const spawnCalls: string[][] = [];
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    const dockerish = isDockerCliArgs(args);
    if (!dockerish) return realSpawn(file, [...args], opts);
    const child = fakeChild({ code: 0 });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      spawnCalls.push([...args]);
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) {
        writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
        // Newer merge lands while this build finishes writing its iid.
        bumpMergeGeneration(repo);
      }
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const err = await deployServiceFromGit(repo, 'app', plan);
  assert.equal(err.kind, 'failed', 'must abort after stale build');
  assert.match(err.message, /newer merge|aborted/i);
  assert.equal(spawnCalls.some((a) => isImageTagArgs(a)), false, 'must not tag composeDefaultImage after a stale build');
  assert.equal(spawnCalls.some((a) => a.includes('up')), false, 'up must not run after a stale build');
});

test('containerImageId: two replicas with a mismatched second image fails verification', async (t) => {
  // Catches: verifying only the first ps -q container id so a second replica on another
  // image still reports the whole service as verified.
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const plan: DeployPlan = {
    sha,
    project: 'proj',
    services: ['app'],
    contextDigests: { app: built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      return { code: 0, stdout: 'cid-1\ncid-2\n', stderr: '' };
    }
    if (args[0] === 'inspect' || args.includes('inspect')) {
      const cid = args[args.length - 1]!;
      if (cid === 'cid-1') return { code: 0, stdout: 'sha256:built-iid\n', stderr: '' };
      return { code: 0, stdout: 'sha256:other-replica-iid\n', stderr: '' };
    }
    return realExec(file, args, opts as never);
  });

  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    const dockerish = isDockerCliArgs(args);
    if (!dockerish) return realSpawn(file, [...args], opts);
    const child = fakeChild({ code: 0 });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const err = await deployServiceFromGit(repo, 'app', plan);
  assert.equal(err.kind, 'failed', 'mismatched replica must fail the deploy');
  assert.match(err.message, /does not match the built image id|replica|image/i);
});

test('not_verified emits deploy_rebuild_not_verified with project and continuing services', async (t) => {
  // Catches: not_verified reusing deploy_rebuild_failed so the UI shows a failed rebuild,
  // drops -p <project>, and loses the continuing services after localization.
  const { repo, sha } = appRepo();
  const configJson = '{"services":{"app":{},"telegram-poll":{}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const project = 'timon-person-proj';
  const plan: DeployPlan = {
    sha,
    project,
    services: ['app', 'telegram-poll'],
    contextDigests: { app: built.digest, 'telegram-poll': built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      // Unreadable container id → production not_verified path.
      return { code: 0, stdout: '', stderr: '' };
    }
    return realExec(file, args, opts as never);
  });

  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    const dockerish = isDockerCliArgs(args);
    if (!dockerish) return realSpawn(file, [...args], opts);
    const child = fakeChild({ code: 0 });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const taskId = randomUUID();
  const task = {
    id: taskId,
    title: 'merge app',
    agent_name: AGENT,
    type: 'merge',
    status: 'DONE',
  } as ReturnType<typeof dbApi.getTaskByMission> & object;

  await new Promise<void>((done) => {
    rebuildServices(repo, task as never, plan, done);
  });

  const notes = (db.prepare(
    `SELECT payload FROM agent_messages WHERE kind = 'notification' ORDER BY created_at DESC LIMIT 20`,
  ).all() as { payload: string }[])
    .map((r) => {
      try {
        return JSON.parse(r.payload) as {
          title?: string; body?: string; task_id?: string; code?: string; params?: Record<string, string | number>;
        };
      } catch { return {}; }
    })
    .filter((p) => p.task_id === taskId);

  const softs = notes.filter((n) => n.code === 'deploy_rebuild_not_verified');
  assert.ok(softs.length >= 1, `expected deploy_rebuild_not_verified producer; got ${JSON.stringify(notes.map((n) => n.code))}`);
  const soft = softs.find((n) => n.params?.service === 'app');
  assert.ok(soft, `expected not_verified for app; got ${JSON.stringify(softs.map((n) => n.params))}`);
  assert.equal(soft!.params?.project, project, 'project must be a param for -p in the UI');
  assert.equal(soft!.params?.continuing, 'telegram-poll', 'continuing services must be a param');
  assert.match(soft!.title ?? '', /not verified/i);
  assert.equal(
    notes.some((n) => n.code === 'deploy_rebuild_failed'),
    false,
    'not_verified must not reuse deploy_rebuild_failed',
  );
});

test('deploy_rebuild_failed carries project and skipped services', async (t) => {
  // Catches: failed path omitting project/skipped params so localization drops -p and skipped names.
  const { repo, sha } = appRepo();
  const configJson = '{"services":{"app":{},"telegram-poll":{}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const project = 'timon-person-fail';
  const plan: DeployPlan = {
    sha,
    project,
    services: ['app', 'telegram-poll'],
    contextDigests: { app: built.digest, 'telegram-poll': built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    const dockerish = isDockerCliArgs(args);
    if (!dockerish) return realSpawn(file, [...args], opts);
    if (args[0] === 'buildx') return fakeChild({ code: 1, stderr: 'buildx: no space left on device\n' });
    return fakeChild({ code: 0 });
  });

  const taskId = randomUUID();
  const task = {
    id: taskId,
    title: 'merge app',
    agent_name: AGENT,
    type: 'merge',
    status: 'DONE',
  } as ReturnType<typeof dbApi.getTaskByMission> & object;

  await new Promise<void>((done) => {
    rebuildServices(repo, task as never, plan, done);
  });

  const notes = (db.prepare(
    `SELECT payload FROM agent_messages WHERE kind = 'notification' ORDER BY created_at DESC LIMIT 20`,
  ).all() as { payload: string }[])
    .map((r) => {
      try {
        return JSON.parse(r.payload) as {
          task_id?: string; code?: string; params?: Record<string, string | number>;
        };
      } catch { return {}; }
    })
    .filter((p) => p.task_id === taskId);

  const failed = notes.find((n) => n.code === 'deploy_rebuild_failed');
  assert.ok(failed, `expected deploy_rebuild_failed; got ${JSON.stringify(notes.map((n) => n.code))}`);
  assert.equal(failed!.params?.project, project);
  assert.equal(failed!.params?.skipped, 'telegram-poll');
});

test('composeImageRef: explicit image from approved model, else project-service default', () => {
  // Catches: guessing a hard-coded image name instead of the approved Compose model / default.
  assert.equal(
    composeImageRef('proj', 'tts', Buffer.from('{"services":{"tts":{"image":"custom-tts:1"}}}\n')),
    'custom-tts:1',
  );
  assert.equal(
    composeImageRef('proj', 'tts', Buffer.from('{"services":{"tts":{}}}\n')),
    composeDefaultImage('proj', 'tts'),
  );
  assert.equal(composeDefaultImage('proj', 'tts'), 'proj-tts');
});

test('replica mismatch wins over an unreadable replica; remaining services not started', async (t) => {
  // Catches: returning null/unreadable when any later inspect fails, hiding an earlier
  // confirmed image mismatch so the rollout continues with remaining services.
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"},"telegram-poll":{"image":"proj-poll"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const plan: DeployPlan = {
    sha,
    project: 'proj',
    services: ['app', 'telegram-poll'],
    contextDigests: { app: built.digest, 'telegram-poll': built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      return { code: 0, stdout: 'cid-1\ncid-2\n', stderr: '' };
    }
    if (args[0] === 'inspect' || args.includes('inspect')) {
      const cid = args[args.length - 1]!;
      if (cid === 'cid-1') return { code: 0, stdout: 'sha256:wrong-iid\n', stderr: '' };
      return { code: 1, stdout: '', stderr: 'removed' };
    }
    return realExec(file, args, opts as never);
  });

  const spawnCalls: string[][] = [];
  const upServices: string[] = [];
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    if (!isDockerCliArgs(args)) return realSpawn(file, [...args], opts);
    const child = fakeChild({ code: 0 });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      spawnCalls.push([...args]);
      if (args.includes('up')) upServices.push(args[args.length - 1]!);
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const taskId = randomUUID();
  const task = {
    id: taskId,
    title: 'merge app',
    agent_name: AGENT,
    type: 'merge',
    status: 'DONE',
  } as ReturnType<typeof dbApi.getTaskByMission> & object;

  const logged: string[] = [];
  const log = console.log;
  const errLog = console.error;
  console.log = (...a: unknown[]) => { logged.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
  try {
    await new Promise<void>((done) => {
      rebuildServices(repo, task as never, plan, done);
    });
  } finally {
    console.log = log;
    console.error = errLog;
  }

  assert.deepEqual(upServices, ['app'], 'mismatch must stop the rollout before telegram-poll');
  assert.ok(
    logged.some((l) => /does not match the built image id/i.test(l)),
    `expected mismatch failure: ${logged.join('\n')}`,
  );
  assert.equal(spawnCalls.some((a) => isImageTagArgs(a)), false, 'mismatch must not retag');
  assert.equal(
    logged.some((l) => /not verified/i.test(l) && l.includes('app')),
    false,
    'confirmed mismatch must not be reported as not_verified',
  );
});

test('a replica that exited right after up is not live: no retag, rollout stops (p24codex13 #1)', async (t) => {
  // Catches: `ps -a` returns the crashed container with the right image, the hook
  // checks only the image id, retags and announces "live" while the app is down.
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"},"telegram-poll":{"image":"proj-poll"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const plan: DeployPlan = {
    sha,
    project: 'proj',
    services: ['app', 'telegram-poll'],
    contextDigests: { app: built.digest, 'telegram-poll': built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      // All containers: cid-1. Running ones: none (it crashed after up).
      return { code: 0, stdout: args.includes('running') ? '' : 'cid-1\n', stderr: '' };
    }
    if (args[0] === 'inspect' || args.includes('inspect')) {
      return { code: 0, stdout: 'sha256:built-iid\n', stderr: '' };
    }
    return realExec(file, args, opts as never);
  });

  const spawnCalls: string[][] = [];
  const upServices: string[] = [];
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    if (!isDockerCliArgs(args)) return realSpawn(file, [...args], opts);
    const child = fakeChild({ code: 0 });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      spawnCalls.push([...args]);
      if (args.includes('up')) upServices.push(args[args.length - 1]!);
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const task = {
    id: randomUUID(),
    title: 'merge app',
    agent_name: AGENT,
    type: 'merge',
    status: 'DONE',
  } as ReturnType<typeof dbApi.getTaskByMission> & object;

  const logged: string[] = [];
  const log = console.log;
  const errLog = console.error;
  console.log = (...a: unknown[]) => { logged.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
  try {
    await new Promise<void>((done) => {
      rebuildServices(repo, task as never, plan, done);
    });
  } finally {
    console.log = log;
    console.error = errLog;
  }

  assert.deepEqual(upServices, ['app'], 'a dead replica must stop the rollout before telegram-poll');
  assert.ok(logged.some((l) => /not running after up/i.test(l)), `expected not-running failure: ${logged.join('\n')}`);
  assert.equal(spawnCalls.some((a) => isImageTagArgs(a)), false, 'a dead replica must not retag');
});

test('not_verified and mismatch paths never retag the compose image', async (t) => {
  // Catches: tagging the compose ref when verification failed or mismatched, so a restart
  // would advertise an unverified or wrong image as the stack default.
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));

  async function runCase(mode: 'unreadable' | 'mismatch'): Promise<string[][]> {
    const generation = bumpMergeGeneration(repo);
    const plan: DeployPlan = {
      sha,
      project: 'proj',
      services: ['app'],
      contextDigests: { app: built.digest },
      runtimeDigest,
      runtimeModel,
      generation,
      composePath: composeFile(repo)!,
    };
    const realExec = getHost().execAsync.bind(getHost());
    t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
      if (args.includes('config') && args.includes('--format')) {
        return { code: 0, stdout: configJson, stderr: '' };
      }
      if (args.includes('ps') && args.includes('-q')) {
        return mode === 'unreadable'
          ? { code: 1, stdout: '', stderr: 'cannot list' }
          : { code: 0, stdout: 'cid\n', stderr: '' };
      }
      if (args[0] === 'inspect' || args.includes('inspect')) {
        return { code: 0, stdout: 'sha256:other\n', stderr: '' };
      }
      return realExec(file, args, opts as never);
    });
    const spawnCalls: string[][] = [];
    const realSpawn = deployProcess.spawn.bind(deployProcess);
    t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
      if (!isDockerCliArgs(args)) return realSpawn(file, [...args], opts);
      const child = fakeChild({ code: 0 });
      const origEnd = child.stdin!.end.bind(child.stdin);
      child.stdin!.end = ((...endArgs: unknown[]) => {
        spawnCalls.push([...args]);
        const iidIdx = args.indexOf('--iidfile');
        if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
        return (origEnd as (...a: unknown[]) => void)(...endArgs);
      }) as typeof child.stdin.end;
      return child;
    });
    const result = await deployServiceFromGit(repo, 'app', plan);
    if (mode === 'unreadable') assert.equal(result.kind, 'not_verified', result.message);
    else assert.equal(result.kind, 'failed', result.message);
    return spawnCalls;
  }

  const unreadCalls = await runCase('unreadable');
  assert.equal(unreadCalls.some((a) => isImageTagArgs(a)), false, 'not_verified must not tag');
  const mismatchCalls = await runCase('mismatch');
  assert.equal(mismatchCalls.some((a) => isImageTagArgs(a)), false, 'mismatch must not tag');
});

test('generation moved after up: no compose image retag', async (t) => {
  // Catches: retagging the compose default after up even when a newer merge already
  // claimed the generation, so a stale verified iid overwrites the newer stack tag.
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const generation = bumpMergeGeneration(repo);
  const plan: DeployPlan = {
    sha,
    project: 'proj',
    services: ['app'],
    contextDigests: { app: built.digest },
    runtimeDigest,
    runtimeModel,
    generation,
    composePath: composeFile(repo)!,
  };

  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      return { code: 0, stdout: 'cid\n', stderr: '' };
    }
    if (args[0] === 'inspect' || args.includes('inspect')) {
      bumpMergeGeneration(repo);
      return { code: 0, stdout: 'sha256:built-iid\n', stderr: '' };
    }
    return realExec(file, args, opts as never);
  });

  const spawnCalls: string[][] = [];
  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    if (!isDockerCliArgs(args)) return realSpawn(file, [...args], opts);
    const child = fakeChild({ code: 0 });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      spawnCalls.push([...args]);
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  const err = await deployServiceFromGit(repo, 'app', plan);
  assert.equal(err.kind, 'failed', err.message);
  assert.match(err.message, /newer merge|aborted/i);
  assert.ok(spawnCalls.some((a) => a.includes('up')), 'up may have completed before generation moved');
  assert.equal(spawnCalls.some((a) => isImageTagArgs(a)), false, 'must not retag after generation moved');
});

test('failed compose image retag is not_verified and releases the project lock', async (t) => {
  // Catches: crashing or hard-failing on tag error (leaving the project lock held), or
  // treating a tag failure as ok so a restart still rolls back to the old compose tag.
  const { repo, sha } = appRepo();
  const configJson = '{"name":"proj","services":{"app":{"image":"proj-app"}}}\n';
  const runtimeModel = Buffer.from(configJson, 'utf8');
  const runtimeDigest = createHash('sha256').update(runtimeModel).digest('hex');
  const built = await contextTarFromGit(repo, sha, 'app');
  assert.ok(typeof built === 'object', String(built));
  const project = 'retag-lock-proj';

  function seedMerge(agent: string, cwd: string, mergeSha: string, title: string): string {
    const dir = join(TIMON_HOME, 'agents', agent);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      name: agent, cwd, backend: 'claude', model: 'sonnet',
    }));
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, 'docker-compose.yml'), 'services: {}\n');
    const taskId = randomUUID();
    const missionId = randomUUID();
    dbApi.createTask(taskId, title, agent, { type: 'merge' });
    dbApi.setTaskMergedSha(taskId, mergeSha);
    dbApi.updateTaskStatus(taskId, 'DONE');
    dbApi.createMission(missionId, agent, 'merge', undefined, null);
    dbApi.finishMission(missionId, 'completed', 0);
    linkTaskMission(taskId, missionId);
    return missionId;
  }

  const missionA = seedMerge('deploy.retag.a', repo, sha, 'merge A');
  const repoB = join(TIMON_HOME, 'repos', `retag-b-${randomUUID().slice(0, 8)}`);
  const missionB = seedMerge(
    'deploy.retag.b',
    repoB,
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    'merge B',
  );

  const realExec = getHost().execAsync.bind(getHost());
  t.mock.method(getHost(), 'execAsync', async (file: string, args: string[], opts?: object) => {
    if (args.includes('config') && args.includes('--format')) {
      return { code: 0, stdout: configJson, stderr: '' };
    }
    if (args.includes('ps') && args.includes('-q')) {
      return { code: 0, stdout: 'cid\n', stderr: '' };
    }
    if (args[0] === 'inspect' || args.includes('inspect')) {
      return { code: 0, stdout: 'sha256:built-iid\n', stderr: '' };
    }
    return realExec(file, args, opts as never);
  });

  const realSpawn = deployProcess.spawn.bind(deployProcess);
  t.mock.method(deployProcess, 'spawn', (file: string, args: readonly string[], opts?: SpawnOptions) => {
    if (!isDockerCliArgs(args)) return realSpawn(file, [...args], opts);
    if (isImageTagArgs(args)) {
      return fakeChild({ code: 1, stderr: 'tag failed: image in use\n' });
    }
    const child = fakeChild({ code: 0 });
    const origEnd = child.stdin!.end.bind(child.stdin);
    child.stdin!.end = ((...endArgs: unknown[]) => {
      const iidIdx = args.indexOf('--iidfile');
      if (iidIdx >= 0 && args[iidIdx + 1]) writeFileSync(args[iidIdx + 1]!, 'sha256:built-iid\n');
      return (origEnd as (...a: unknown[]) => void)(...endArgs);
    }) as typeof child.stdin.end;
    return child;
  });

  let secondStarted = false;
  let finishA: () => void = () => {};
  const aDone = new Promise<void>((resolve) => { finishA = resolve; });
  let finishSecond: () => void = () => {};
  const secondDone = new Promise<void>((resolve) => { finishSecond = resolve; });
  const logged: string[] = [];
  const log = console.log;
  const errLog = console.error;
  console.log = (...a: unknown[]) => { logged.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };

  const shared: DeployHookPorts = ports({
    isEnabled: () => true,
    askPerson: async () => true,
    // One rebuildable service so the production runner finishes promptly under the lock.
    changedFiles: async () => ['app/a.ts'],
    mergeGeneration: () => 1,
    preparePlan: async (_r, mergeSha, _services, generation) => fakePlan({
      sha: mergeSha,
      project,
      services: ['app'],
      generation,
      runtimeDigest,
      runtimeModel,
      contextDigests: { app: built.digest },
      composePath: composeFile(repo)!,
    }),
    runtimeDigestOf: async () => runtimeDigest,
    contextDigestsOf: async (_r, _s, services) => Object.fromEntries(services.map((s) => [s, built.digest])),
    deployServices: (repoDir, task, plan, done) => {
      if (plan.sha.startsWith('bbbb')) {
        secondStarted = true;
        done();
        finishSecond();
        return;
      }
      // Production runner, but only the prepared single-service plan (still rebuildServices).
      rebuildServices(repoDir, task, { ...plan, services: ['app'] }, () => {
        done();
        finishA();
      });
    },
  });

  try {
    const runA = handleMergeDeploy(missionA, shared);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const runB = handleMergeDeploy(missionB, shared);
    await Promise.race([
      aDone,
      new Promise((_, rej) => setTimeout(() => rej(new Error('first deploy never finished after tag failure')), 15_000)),
    ]);
    await Promise.race([
      secondDone,
      new Promise((_, rej) => setTimeout(() => rej(new Error('project lock not released after tag failure')), 5_000)),
    ]);
    await runA;
    await runB;
  } finally {
    console.log = log;
    console.error = errLog;
  }

  assert.equal(secondStarted, true, 'second deploy must run after tag-failure releases the lock');
  assert.ok(
    logged.some((l) => /could not be tagged/i.test(l)),
    `expected not_verified tag reason: ${logged.join('\n')}`,
  );
});
