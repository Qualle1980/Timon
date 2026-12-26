/**
 * P16a-2: the launch boundary at work (§5 A 2-5): turn lock, refusals with
 * zero effect and a deferral, the Windows transition label, scripts (F1),
 * and the provenance of an HTTP spawn. No real provider CLI is launched.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { HostFence } from './host/types.js';

const { gateTurn } = await import('./launch-gate.js');
const { LaunchRefusedError } = await import('./launch-boundary.js');
const { fenceMissionCommand, fenceScriptCommand, launchPrecheck } = await import('./resources.js');
const { launchDeferralOf, listLaunchDeferrals, deferralSentence } = await import('./launch-deferrals.js');
const { dbApi } = await import('./db.js');
const { setSetting } = await import('./settings.js');
const { canSpawnMission } = await import('./agent.js');
const admissionModule = await import('./admission.js');
const { createSpawnHandler } = await import('./http-helpers.js');
const { runAttendedByPerson } = await import('./mission-autonomy.js');

const TH = process.env.TIMON_HOME!;
const attended = { attended: true as const, userId: 'u1', via: 'ui-session' as const, requestId: 'r1' };
const unattended = { attended: false as const, cause: 'wake' as const };
const authed = { required: true, users: 1 };
/** A loaded CI runner trips the load gate before the fence is even asked: these tests are about the fence. */
const idle = (): number[] => [0, 0, 0];

/** A fence that counts what it wraps: a refusal must wrap nothing. */
function countingFence(available: boolean, wrapThrows = false): HostFence & { wraps: number } {
  const f = {
    mechanism: 'landlock' as const,
    wraps: 0,
    probe: () => (available ? { available: true, abi: 6 } : { available: false, reason: 'no landlock in this kernel', abi: 0 }),
    wrap: (_policy: unknown, cmd: string, args: readonly string[], policyFile: string) => {
      f.wraps += 1;
      if (wrapThrows) throw new Error('launcher missing');
      return { cmd: '/opt/timon/timon-fence', args: ['--policy', policyFile, '--', cmd, ...args] };
    },
    witness: async () => ({ ok: true as const }),
  };
  return f as unknown as HostFence & { wraps: number };
}

function missionRow(channel: string | null): string {
  const id = randomUUID();
  dbApi.createMission(id, 'gate-agent', 'brief', channel ? { channel } : undefined, null);
  return id;
}

// ── gateTurn (§3.2) ─────────────────────────────────────────────────────

test('gateTurn lets a fenced live process take an unattended turn', () => {
  assert.deepEqual(gateTurn('m1', unattended, 'fenced', { platform: 'linux', apiAuth: authed }), { ok: true, fenced: true, mechanism: 'landlock' });
});

test('gateTurn refuses an unattended turn to an unfenced live process on linux (wrong: a wake reached an unfenced chat)', () => {
  const d = gateTurn('m1', unattended, 'unfenced', { platform: 'linux', apiAuth: authed });
  assert.equal(d.ok, false);
  assert.equal(!d.ok && d.code, 'unfenced_live_process');
});

test('gateTurn lets a person reach an unfenced live process, labelled', () => {
  assert.deepEqual(gateTurn('m1', attended, 'unfenced', { platform: 'linux', apiAuth: authed }), { ok: true, fenced: false, label: 'UNFENCED' });
});

test('gateTurn on windows labels under warn and refuses under block', () => {
  assert.deepEqual(gateTurn('m1', unattended, 'unfenced', { platform: 'win32', windowsUnattended: 'warn', apiAuth: authed }), { ok: true, fenced: false, label: 'UNFENCED' });
  const blocked = gateTurn('m1', unattended, 'unfenced', { platform: 'win32', windowsUnattended: 'block', apiAuth: authed });
  assert.equal(!blocked.ok && blocked.code, 'unfenced_live_process');
});

test('gateTurn refuses unattended turns while the API is in first-run setup', () => {
  const d = gateTurn('m1', unattended, 'fenced', { platform: 'linux', apiAuth: { required: false, users: 0 } });
  assert.equal(!d.ok && d.code, 'api_setup_open');
});

// ── fenceMissionCommand: zero effect on refusal, deferral recorded ──────

test('an unattended launch without a fence on linux is refused before any wrap and recorded as a deferral (wrong: it ran unfenced)', () => {
  const id = missionRow('web');
  const fence = countingFence(false);
  assert.throws(
    () => fenceMissionCommand('/usr/bin/claude', [], 'u-defer', { timonHome: TH, cwd: TH, missionId: id }, { mode: 'auto', fence, platform: 'linux', warn: () => {} }),
    (err: unknown) => err instanceof LaunchRefusedError && err.code === 'fence_unavailable',
  );
  assert.equal(fence.wraps, 0);
  const row = launchDeferralOf('mission', id);
  assert.ok(row, 'deferral recorded');
  assert.match(deferralSentence(row!), /waits because .*Next step: /);
});

test('the same chat launched inside the request of its person keeps the labelled unfenced path', async () => {
  const id = missionRow('web');
  const launch = await runAttendedByPerson(id, async () => fenceMissionCommand('/usr/bin/claude', [], 'u-person', { timonHome: TH, cwd: TH, missionId: id }, { mode: 'auto', fence: countingFence(false), platform: 'linux', warn: () => {} }));
  assert.equal(launch.fence?.state, 'unfenced');
  assert.equal(launch.cmd, '/usr/bin/claude');
});

test('an unattended launch on windows under warn starts labelled UNFENCED, under block it waits', () => {
  const id = missionRow('web');
  const warned = fenceMissionCommand('claude.exe', [], 'u-win', { timonHome: TH, cwd: TH, missionId: id }, { mode: 'auto', fence: undefined, platform: 'win32', warn: () => {} });
  assert.equal(warned.fence?.state, 'unfenced');
  assert.equal(warned.fence?.state === 'unfenced' && warned.fence.label, 'UNFENCED');
  assert.equal(launchDeferralOf('mission', id), null);
  assert.deepEqual(setSetting('TIMON_WINDOWS_UNATTENDED', 'block'), { ok: true });
  try {
    assert.throws(
      () => fenceMissionCommand('claude.exe', [], 'u-win', { timonHome: TH, cwd: TH, missionId: id }, { mode: 'auto', fence: undefined, platform: 'win32', warn: () => {} }),
      LaunchRefusedError,
    );
    assert.equal(launchDeferralOf('mission', id)?.code, 'fence_unavailable');
  } finally {
    setSetting('TIMON_WINDOWS_UNATTENDED', null);
  }
});

test('a deferral ends when the subject launches', () => {
  const id = missionRow(null);
  assert.throws(() => fenceMissionCommand('/usr/bin/claude', [], 'u-clear', { timonHome: TH, cwd: TH, missionId: id }, { mode: 'auto', fence: countingFence(false), platform: 'linux', warn: () => {} }));
  assert.ok(launchDeferralOf('mission', id));
  const fence = countingFence(true);
  const launch = fenceMissionCommand('/usr/bin/claude', [], 'u-clear', { timonHome: TH, cwd: TH, missionId: id }, { mode: 'auto', fence, platform: 'linux', warn: () => {} });
  assert.equal(launch.fence?.state, 'fenced');
  assert.equal(launchDeferralOf('mission', id), null);
});

test('a wrap failure after a ready probe refuses an unattended launch with a deferral', () => {
  const id = missionRow('web');
  assert.throws(
    () => fenceMissionCommand('/usr/bin/claude', [], 'u-wrap', { timonHome: TH, cwd: TH, missionId: id }, { mode: 'auto', fence: countingFence(true, true), platform: 'linux', warn: () => {} }),
    (err: unknown) => err instanceof LaunchRefusedError && err.code === 'fence_wrap_failed',
  );
  assert.equal(launchDeferralOf('mission', id)?.code, 'fence_wrap_failed');
});

// ── F1 scripts ──────────────────────────────────────────────────────────

test('an approved script runs inside the fence with its folder writable', () => {
  const fence = countingFence(true);
  const launch = fenceScriptCommand('/usr/bin/node', ['job.js'], { cwd: TH, subjectId: 'trig-1#0', cause: 'trigger' }, { mode: 'auto', fence, platform: 'linux', warn: () => {} });
  assert.equal(launch.fence?.state, 'fenced');
  assert.equal(launch.fence?.state === 'fenced' && launch.fence.workspace, 'rw');
  assert.equal(fence.wraps, 1);
});

test('a script without a fence on linux waits with the reason and never falls back to the account (wrong: it ran as the maintainer)', () => {
  const fence = countingFence(false);
  assert.throws(
    () => fenceScriptCommand('/usr/bin/node', ['job.js'], { cwd: TH, subjectId: 'trig-2#0', cause: 'trigger' }, { mode: 'auto', fence, platform: 'linux', warn: () => {} }),
    LaunchRefusedError,
  );
  assert.equal(fence.wraps, 0);
  assert.equal(launchDeferralOf('script', 'trig-2#0')?.code, 'fence_unavailable');
});

// ── spawners and entry points ───────────────────────────────────────────

test('canSpawnMission defers unattended work on linux without a fence, labels it on windows under warn', () => {
  const none = { state: 'unsupported' as const, reason: 'no landlock', abi: 0 };
  const linux = canSpawnMission({ platform: 'linux', fence: none, loadavg: idle });
  assert.equal(linux.ok, false);
  assert.equal(linux.code, 'fence_unavailable');
  const win = canSpawnMission({ platform: 'win32', fence: none, windowsUnattended: 'warn', minFreeRamMb: null, loadavg: idle });
  assert.deepEqual(win, { ok: true, label: 'UNFENCED' });
});

test('queued tasks the dispatcher holds back for a missing fence are reported, and go once admitted (wrong: it returned before picking a task and recorded nothing)', async () => {
  const { noteHeldBackTasks } = await import('./dispatcher.js');
  const none = { state: 'unsupported' as const, reason: 'no landlock', abi: 0 };
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'A nightly routine', 'gate-agent', { type: 'chore' });
  assert.ok(dbApi.listPendingReady().some((t) => t.id === taskId), 'the task is queued and ready');
  noteHeldBackTasks(canSpawnMission({ platform: 'linux', fence: none, loadavg: idle }));
  const row = launchDeferralOf('task', taskId);
  assert.ok(row, 'the held-back task has a deferral row');
  assert.equal(row!.code, 'fence_unavailable');
  assert.match(deferralSentence(row!), /^A queued task \(.{8}\) waits because .* Next step: /);
  assert.ok(listLaunchDeferrals(50).some((d) => d.subject_kind === 'task' && d.subject_id === taskId), 'doctor and the Security card read it');
  // A refusal that carries nothing to record leaves the row as it is; admitted again, the row goes.
  noteHeldBackTasks({ ok: false, reason: 'global cap reached' });
  assert.ok(launchDeferralOf('task', taskId));
  noteHeldBackTasks({ ok: true });
  assert.equal(launchDeferralOf('task', taskId), null);
  dbApi.updateTaskStatus(taskId, 'DONE');
});

test('tasks waiting for their prerequisites never fill the report: the routine that could launch is the one named (wrong: the first 20 pending tasks took every slot before the dependency gate)', async () => {
  const { noteHeldBackTasks } = await import('./dispatcher.js');
  const none = { state: 'unsupported' as const, reason: 'no landlock', abi: 0 };
  // Scheduled for tomorrow: not ready itself, so the 25 tasks below wait for it.
  const prerequisite = randomUUID();
  dbApi.createTask(prerequisite, 'A prerequisite not done yet', 'gate-agent', { type: 'chore', scheduledAt: Date.now() + 86_400_000 });
  const waiting = Array.from({ length: 25 }, () => randomUUID());
  for (const id of waiting) dbApi.createTask(id, 'Waits for its prerequisite', 'gate-agent', { type: 'chore', priority: 9, deps: [prerequisite] });
  const routine = randomUUID();
  dbApi.createTask(routine, 'A low-priority routine', 'gate-agent', { type: 'chore', priority: 0 });
  noteHeldBackTasks(canSpawnMission({ platform: 'linux', fence: none, loadavg: idle }));
  assert.ok(launchDeferralOf('task', routine), 'the routine that would launch is reported');
  assert.equal(waiting.filter((id) => launchDeferralOf('task', id)).length, 0, 'a task waiting for its prerequisite is not held by the fence');
  noteHeldBackTasks({ ok: true });
  for (const id of [prerequisite, ...waiting, routine]) dbApi.updateTaskStatus(id, 'DONE');
});

test('launchPrecheck throws before a turn of an unattended caller on linux without a fence', () => {
  assert.throws(() => launchPrecheck(unattended, { kind: 'turn', id: 'pre-1' }, { mode: 'auto', fence: countingFence(false), platform: 'linux' }), LaunchRefusedError);
  assert.doesNotThrow(() => launchPrecheck(attended, { kind: 'turn', id: 'pre-2' }, { mode: 'auto', fence: countingFence(false), platform: 'linux' }));
});

test('launchPrecheck refuses a new mission while every worker slot is taken, never a turn of a running one (wrong: the full slots are found only at launch and the mission fails as a crash without a word, or a running worker cannot be spoken to)', () => {
  const { registerAdmissionSource } = admissionModule;
  const drop = registerAdmissionSource('test-slots', () => ({
    ok: false, code: 'slot_busy', reason: 'All 2 Windows worker slot(s) are taken: w1 busy, w2 busy.', nextStep: 'Running work continues.',
  }));
  try {
    const on = { mode: 'auto' as const, fence: countingFence(true), platform: 'linux' as const };
    assert.throws(() => launchPrecheck(unattended, null, { ...on, newMission: true }),
      (err: unknown) => err instanceof LaunchRefusedError && err.code === 'slot_busy' && /are taken/.test(err.reason));
    assert.doesNotThrow(() => launchPrecheck(unattended, { kind: 'turn', id: 'pre-3' }, on), 'a turn of a running mission needs no new slot');
    assert.doesNotThrow(() => launchPrecheck(attended, null, { ...on, newMission: true }), "a person's own request is not held back here");
  } finally {
    drop();
  }
});

const winOnly = { skip: process.platform !== 'win32' ? 'reads the Windows transition setting of this host' : false };

function seedAgent(name: string): void {
  const dir = join(TH, 'agents', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ name, cwd: TH, backend: 'claude' }));
}

async function spawnAs(auth: unknown, body: Record<string, unknown>): Promise<{ status: number; body: { code?: string }; launches: number }> {
  let launches = 0;
  const handler = createSpawnHandler(async (_agent, brief, _source, opts) => {
    launches += 1;
    dbApi.createMission(opts!.missionId!, 'gate-agent', brief, undefined, null);
    return opts!.missionId!;
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as unknown as { auth: unknown }).auth = auth; next(); });
  app.post('/api/missions', handler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}/api/missions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() as { code?: string }, launches };
  } finally {
    server.close();
  }
}

test('a spawn by an API token with source_channel chat is unattended: under block it launches nothing (wrong: the channel label made it attended)', winOnly, async () => {
  seedAgent('gate-agent');
  assert.deepEqual(setSetting('TIMON_WINDOWS_UNATTENDED', 'block'), { ok: true });
  try {
    // An operator API token (no mission): unattended `api-token`, whatever the channel says.
    const token = { kind: 'api-token', user: null, isSuperadmin: true };
    const r = await spawnAs(token, { agent: 'gate-agent', mission: 'hello', source_channel: 'chat' });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'launch_deferred');
    assert.equal(r.launches, 0);
    // The person's own session is attended: the launch happens.
    const person = { kind: 'session', user: { id: 'u-gate' }, isSuperadmin: true };
    const ok = await spawnAs(person, { agent: 'gate-agent', mission: 'hello' });
    assert.equal(ok.status, 201);
    assert.equal(ok.launches, 1);
  } finally {
    setSetting('TIMON_WINDOWS_UNATTENDED', null);
  }
});

test('an anonymous first-run spawn on windows is unattended: under block it launches nothing (wrong: the open loopback counted as the person, another account started an unfenced mission)', winOnly, async () => {
  seedAgent('gate-agent');
  const { personWrote } = await import('./plugins-bundled/missions/routes.js');
  const before = process.env.TIMON_SETUP_TOKEN_LOCAL;
  assert.deepEqual(setSetting('TIMON_WINDOWS_UNATTENDED', 'block'), { ok: true });
  try {
    // The Windows rule on: another account on this PC reaches the same open API.
    process.env.TIMON_SETUP_TOKEN_LOCAL = '1';
    const r = await spawnAs(undefined, { agent: 'gate-agent', mission: 'hello' });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'launch_deferred');
    assert.equal(r.launches, 0);
    assert.equal(personWrote({ auth: undefined }, null), false, 'an anonymous steer or follow-up is not the person');
    // The rule off (nobody else reaches the loopback): the first run stays the person's.
    process.env.TIMON_SETUP_TOKEN_LOCAL = '0';
    const ok = await spawnAs(undefined, { agent: 'gate-agent', mission: 'hello' });
    assert.equal(ok.status, 201);
    assert.equal(personWrote({ auth: undefined }, null), true);
  } finally {
    if (before === undefined) delete process.env.TIMON_SETUP_TOKEN_LOCAL;
    else process.env.TIMON_SETUP_TOKEN_LOCAL = before;
    setSetting('TIMON_WINDOWS_UNATTENDED', null);
  }
});

test('deferrals are listed newest first for the app and the doctor', () => {
  const rows = listLaunchDeferrals();
  assert.ok(rows.length > 0);
  for (let i = 1; i < rows.length; i += 1) assert.ok(rows[i - 1]!.updated_at >= rows[i]!.updated_at);
});

// Last: it leaves the marker of a past account in this test home.
test('row 1 holds unattended work back once accounts fell back to none, not before the first account', async () => {
  const { accountsFellBackToNone } = await import('./launch-deferrals.js');
  const { apiAuthState } = await import('./launch-gate.js');
  assert.equal(accountsFellBackToNone(0), false, 'a first run before any account');
  assert.equal(apiAuthState().users > 0, true, 'reported as not in setup');
  accountsFellBackToNone(1);
  assert.equal(accountsFellBackToNone(0), true, 'the last account went away');
});

// ── P16d-8: default block once a binding exists ─────────────────────────

test('no setting, no binding → warn (wrong: after the merge everything stalls for the maintainer)', async () => {
  const { windowsUnattendedMode } = await import('./launch-gate.js');
  const { invalidateSettingsCache } = await import('./settings.js');
  setSetting('TIMON_WINDOWS_UNATTENDED', null);
  invalidateSettingsCache();
  assert.equal(windowsUnattendedMode(() => false), 'warn');
});

test('no setting, valid binding → block (wrong: fence drops and unattended runs keep starting unprotected)', async () => {
  const { windowsUnattendedMode } = await import('./launch-gate.js');
  const { invalidateSettingsCache } = await import('./settings.js');
  setSetting('TIMON_WINDOWS_UNATTENDED', null);
  invalidateSettingsCache();
  assert.equal(windowsUnattendedMode(() => true), 'block');
});

test('no setting, stale binding → block (wrong: drift opens the unprotected path)', async () => {
  const { windowsUnattendedMode } = await import('./launch-gate.js');
  const { invalidateSettingsCache } = await import('./settings.js');
  setSetting('TIMON_WINDOWS_UNATTENDED', null);
  invalidateSettingsCache();
  // A stale binding still counts as "binding present".
  assert.equal(windowsUnattendedMode(() => true), 'block');
});

test('explicit setting warn with a valid binding → warn (wrong: the maintainer\'s choice is overwritten)', async () => {
  const { windowsUnattendedMode } = await import('./launch-gate.js');
  assert.deepEqual(setSetting('TIMON_WINDOWS_UNATTENDED', 'warn'), { ok: true });
  try {
    assert.equal(windowsUnattendedMode(() => true), 'warn');
  } finally {
    setSetting('TIMON_WINDOWS_UNATTENDED', null);
  }
});
