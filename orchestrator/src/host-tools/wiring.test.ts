/**
 * P11 S7 — wiring of the host tools into the daemon, driven through the
 * production module (real db under a test home, real journal, registry, path
 * guard and effects). Each test names the wrong variant it catches.
 */
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

import '../test-home.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_HOST_TOOLS_ENABLED = '1';

const { dbApi } = await import('../db.js');
const { invalidateSettingsCache } = await import('../settings.js');
const journal = await import('./journal.js');
const {
  createHostToolRegistry, hostToolDescriptors, hostToolGitEnv, missionHostTools, sweepHostToolCallsOnBoot,
} = await import('./wiring.js');
import type { PermissionDecision, RequestInput } from '../permissions.js';
import type { HostToolCallRequest, HostToolDescriptor } from '../backends/types.js';

invalidateSettingsCache();

const temps: string[] = [];
after(() => {
  for (const dir of temps) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  delete process.env.TIMON_HOST_TOOLS_ENABLED;
  invalidateSettingsCache();
});

/** A mission whose root is a fresh folder holding `hello.txt` with `text`. */
function mission(text: string, opts: { channel?: string } = {}): { id: string; root: string } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'p11-s7-wiring-')));
  temps.push(root);
  fs.writeFileSync(path.join(root, 'hello.txt'), text);
  const id = randomUUID();
  dbApi.createMission(id, 'p11-wiring-witness', 'host tools', opts.channel ? { channel: opts.channel } : undefined);
  dbApi.setMissionCwdOverride(id, root);
  return { id, root };
}

const cards: RequestInput[] = [];
const requestPermission = async (input: RequestInput): Promise<PermissionDecision> => {
  cards.push(input);
  return { behavior: 'deny', message: 'test denies' };
};

function toolsFor(missionId: string, unattended = false) {
  return missionHostTools({ missionId, agentName: 'p11-wiring-witness', requestPermission, isUnattended: () => unattended });
}

function req(tools: readonly HostToolDescriptor[], name: string, callId: string, input: unknown): HostToolCallRequest {
  const d = tools.find((t) => t.name === name)!;
  return { callId, tool: d.name, version: d.version, schemaHash: d.schemaHash, input };
}

test('the registry offers the ten stage-1 tools at version 1, with the hash the executor checks', () => {
  // Wrong variant: a descriptor whose hash is not the registered one (every call would be schema_hash_mismatch).
  const registry = createHostToolRegistry();
  const descriptors = hostToolDescriptors(registry);
  assert.deepEqual(descriptors.map((d) => d.name).sort(), [
    'file_delete', 'file_list', 'file_read', 'file_write', 'git_add', 'git_commit', 'git_diff', 'git_log', 'git_status', 'status',
  ]);
  for (const d of descriptors) {
    assert.equal(d.version, 1);
    assert.equal(d.schemaHash, registry.get(d.name, 1)!.schemaHash);
    assert.equal(d.inputSchema.type, 'object');
  }
});

test('a mission never reaches another mission\'s journal rows, not even with the same call id', async () => {
  // Wrong variant: the wiring takes the mission from the request, or reuses a stored result across missions.
  const a = mission('from A');
  const b = mission('from B');
  const toolsA = toolsFor(a.id);
  const toolsB = toolsFor(b.id);

  const rb = await toolsB.callTool(req(toolsB.tools, 'file_read', 'same-id', { path: 'hello.txt' }));
  assert.equal(rb.ok, true);
  const ra = await toolsA.callTool(req(toolsA.tools, 'file_read', 'same-id', { path: 'hello.txt' }));
  assert.equal(ra.ok, true);
  assert.equal((ra as { output: { content: string } }).output.content, 'from A');

  // A request that names a mission is refused, and touches no row of either mission.
  const forged = { ...req(toolsA.tools, 'file_read', 'forged', { path: 'hello.txt' }), missionId: b.id } as HostToolCallRequest;
  const rf = await toolsA.callTool(forged);
  assert.equal(rf.ok, false);
  assert.equal((rf as { error: { code: string } }).error.code, 'invalid_input');

  assert.deepEqual(toolsA.history().map((r) => [r.mission_id, r.call_id]), [[a.id, 'same-id']]);
  assert.deepEqual(toolsB.history().map((r) => [r.mission_id, r.call_id]), [[b.id, 'same-id']]);
});

test('an ASK tool in a mission nobody watches is refused without a card', async () => {
  // Wrong variant: the card opens first and only then times out (an autonomous mission waits for nobody).
  const m = mission('x');
  const tools = toolsFor(m.id, true);
  const before = cards.length;
  const r = await tools.callTool(req(tools.tools, 'file_write', 'w1', { path: 'new.txt', content: 'y', expected: { kind: 'absent' } }));
  assert.equal(r.ok, false);
  assert.equal((r as { error: { code: string } }).error.code, 'unattended_denied');
  assert.equal(cards.length, before);
  assert.equal(fs.existsSync(path.join(m.root, 'new.txt')), false);
});

test('an ASK tool in a watched chat without a task worktree is refused without a card', async () => {
  // Wrong variant: a chat's working folder counted as a worktree for writes.
  const m = mission('x');
  const tools = toolsFor(m.id, false);
  const before = cards.length;
  const r = await tools.callTool(req(tools.tools, 'file_write', 'w2', { path: 'new.txt', content: 'y', expected: { kind: 'absent' } }));
  assert.equal((r as { error: { code: string } }).error.code, 'no_worktree');
  assert.equal(cards.length, before);
});

test('turning the switch off stops a session that is already open', async () => {
  // Wrong variant: the switch read only when the session opened.
  const m = mission('x');
  const tools = toolsFor(m.id);
  process.env.TIMON_HOST_TOOLS_ENABLED = '0';
  invalidateSettingsCache();
  try {
    const r = await tools.callTool(req(tools.tools, 'file_read', 'off-1', { path: 'hello.txt' }));
    assert.equal(r.ok, false);
    assert.deepEqual(tools.history(), []);
  } finally {
    process.env.TIMON_HOST_TOOLS_ENABLED = '1';
    invalidateSettingsCache();
  }
});

test('the daemon token is blocked for file_read and file_write under a root that contains TIMON_HOME', async () => {
  // Wrong variant caught: credential rules keyed on file names only — a chat
  // rooted at the operator's home reads `.timon/daemon-token` (superadmin bearer).
  const { TIMON_HOME, DAEMON_TOKEN_FILE } = await import('../paths.js');
  fs.writeFileSync(DAEMON_TOKEN_FILE, 'p11-daemon-token-must-not-leak');
  const root = fs.realpathSync.native(path.dirname(TIMON_HOME));
  const id = randomUUID();
  dbApi.createMission(id, 'p11-wiring-witness', 'host tools');
  dbApi.setMissionCwdOverride(id, root);
  const tools = toolsFor(id);
  const rel = path.join(path.basename(TIMON_HOME), 'daemon-token');
  const r = await tools.callTool(req(tools.tools, 'file_read', 'tok-1', { path: rel }));
  assert.equal(r.ok, false);
  assert.equal((r as { error: { code: string } }).error.code, 'blocked');
  assert.equal((r as { error: { ruleId?: string } }).error.ruleId, 'block.credential_file');
  assert.doesNotMatch(JSON.stringify(r), /p11-daemon-token-must-not-leak/);
  const w = await tools.callTool(req(tools.tools, 'file_write', 'tok-2', { path: rel, content: 'x', expected: { kind: 'absent' } }));
  assert.equal((w as { error: { code: string } }).error.code, 'blocked');
  assert.equal(fs.readFileSync(DAEMON_TOKEN_FILE, 'utf8'), 'p11-daemon-token-must-not-leak');
});

test('a chat rooted at TIMON_HOME/browser-profiles cannot file_read inside it (wrong: any TIMON_HOME root exemption)', async () => {
  // Wrong variant caught: classify exempted every root strictly below TIMON_HOME,
  // so a chat at browser-profiles could read Chromium profile files.
  const { TIMON_HOME } = await import('../paths.js');
  const profilesRaw = path.join(TIMON_HOME, 'browser-profiles');
  fs.mkdirSync(path.join(profilesRaw, 'Default'), { recursive: true });
  const profiles = fs.realpathSync.native(profilesRaw);
  temps.push(profiles);
  fs.writeFileSync(path.join(profiles, 'Default', 'History'), 'visited-urls-must-not-leak');
  const id = randomUUID();
  dbApi.createMission(id, 'p11-wiring-witness', 'host tools');
  dbApi.setMissionCwdOverride(id, profiles);
  const tools = toolsFor(id);
  const r = await tools.callTool(req(tools.tools, 'file_read', 'bp-1', { path: 'Default/History' }));
  assert.equal(r.ok, false);
  assert.equal((r as { error: { code: string } }).error.code, 'blocked');
  assert.equal((r as { error: { ruleId?: string } }).error.ruleId, 'block.credential_file');
  assert.doesNotMatch(JSON.stringify(r), /visited-urls-must-not-leak/);
});

test('default chat workspace TIMON_HOME/workspace/home can file_list and file_read (wrong: blocking the whole home)', async () => {
  // Wrong variant caught: the TIMON_HOME credential rule covered WORKSPACE_DIR too,
  // so the default agent cwd (~/.timon/workspace/home) could not read project files.
  const { WORKSPACE_DIR } = await import('../paths.js');
  const homeRaw = path.join(WORKSPACE_DIR, 'home');
  fs.mkdirSync(homeRaw, { recursive: true });
  const chatRoot = fs.realpathSync.native(homeRaw);
  temps.push(chatRoot);
  fs.writeFileSync(path.join(chatRoot, 'project.txt'), 'workspace-ok\n');
  const id = randomUUID();
  dbApi.createMission(id, 'p11-wiring-witness', 'host tools');
  dbApi.setMissionCwdOverride(id, chatRoot);
  const tools = toolsFor(id);
  const listed = await tools.callTool(req(tools.tools, 'file_list', 'ws-list', { path: '.' }));
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const read = await tools.callTool(req(tools.tools, 'file_read', 'ws-read', { path: 'project.txt' }));
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal((read as { output: { content: string } }).output.content, 'workspace-ok\n');
});

test('a task worktree under TIMON_HOME/worktrees still reads its own files', async () => {
  // Wrong variant caught: tightening the TIMON_HOME block so far that a real
  // task worktree under worktrees/ can no longer read its own sources.
  const { TIMON_HOME } = await import('../paths.js');
  const { db } = await import('../db.js');
  const wtRaw = path.join(TIMON_HOME, 'worktrees', randomUUID());
  fs.mkdirSync(wtRaw, { recursive: true });
  const wt = fs.realpathSync.native(wtRaw);
  temps.push(wt);
  fs.writeFileSync(path.join(wt, 'src.ts'), 'export const ok = 1;\n');
  const id = randomUUID();
  const taskId = randomUUID();
  dbApi.createMission(id, 'p11-wiring-witness', 'host tools');
  dbApi.createTask(taskId, 'p11 wt read', 'p11-wiring-witness', { type: 'code' });
  db.prepare('UPDATE tasks SET mission_id = ?, worktree_path = ? WHERE id = ?').run(id, wt, taskId);
  db.prepare('UPDATE missions SET task_id = ? WHERE id = ?').run(taskId, id);
  const tools = toolsFor(id);
  const r = await tools.callTool(req(tools.tools, 'file_read', 'wt-1', { path: 'src.ts' }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal((r as { output: { content: string } }).output.content, 'export const ok = 1;\n');
});

test('a dispatched task mission with its worktree is unattended: writes are refused without a card (design question)', async () => {
  // Documents the production combination, not a wish: `isAutonomousMission`
  // treats every mission with a task_id as unattended, and the write tools need
  // a task worktree, so a dispatched coding mission never reaches a write card.
  // Wrong variant caught: a test-only predicate that hides this combination.
  const { hostToolMissionUnattended } = await import('../agent.js');
  const { db } = await import('../db.js');
  const m = mission('x', { channel: 'dispatcher' });
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'p11 task', 'p11-wiring-witness', { type: 'code' });
  db.prepare('UPDATE tasks SET mission_id = ?, worktree_path = ? WHERE id = ?').run(m.id, m.root, taskId);
  db.prepare('UPDATE missions SET task_id = ? WHERE id = ?').run(taskId, m.id);
  assert.equal(hostToolMissionUnattended(m.id), true);
  const tools = missionHostTools({ missionId: m.id, agentName: 'p11-wiring-witness', requestPermission, isUnattended: hostToolMissionUnattended });
  const before = cards.length;
  const r = await tools.callTool(req(tools.tools, 'file_write', 'disp-1', { path: 'new.txt', content: 'y', expected: { kind: 'absent' } }));
  assert.equal((r as { error: { code: string } }).error.code, 'unattended_denied');
  assert.equal(cards.length, before);
  assert.equal(fs.existsSync(path.join(m.root, 'new.txt')), false);
});

test('git runs with the system allowlist, never the daemon\'s secrets', () => {
  // Wrong variant: the daemon's process.env handed to git.
  process.env.TIMON_VAPID_PRIVATE_KEY = 'p11-secret-must-not-pass';
  try {
    const env = hostToolGitEnv();
    assert.equal(Object.values(env).includes('p11-secret-must-not-pass'), false);
    assert.ok(Object.keys(env).some((k) => k.toUpperCase() === 'PATH'));
  } finally {
    delete process.env.TIMON_VAPID_PRIVATE_KEY;
  }
});

test('the boot sweep turns a call left running into unknown, and the boot runs it before reattaching', () => {
  // Wrong variant: no sweep at boot (a running row would block its call id forever), or one after reattach.
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'p11-wiring-witness', 'sweep');
  assert.equal(journal.record(missionId, 'c1', 'd1', { tool: 'file_read', version: 1, class: 'SAFE', rule: 'registered' }).ok, true);
  assert.equal(journal.transition(missionId, 'c1', 'received', 'approved', { approval_digest: 'd1', approved_by: 'class:SAFE' }), true);
  assert.equal(journal.redeem(missionId, 'c1', 'd1').ok, true);
  assert.equal(journal.get(missionId, 'c1')!.state, 'running');
  assert.ok(sweepHostToolCallsOnBoot() >= 1);
  const row = journal.get(missionId, 'c1')!;
  assert.equal(row.state, 'unknown');
  assert.equal(row.error_code, 'outcome_unknown');

  const boot = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'kernel-boot.ts'), 'utf8');
  const sweep = boot.indexOf('sweepHostToolCallsOnBoot()');
  assert.ok(sweep > 0, 'kernel-boot.ts calls sweepHostToolCallsOnBoot()');
  assert.ok(sweep < boot.indexOf('await reattachRemoteMissions()'), 'the sweep runs before remote missions are reattached');
});
