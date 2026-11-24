/**
 * P06: a stop ends the whole process tree and stays a stop.
 *
 * Signals:
 *   - polite interrupt: SIGTERM / SIGINT via `handle.kill` — root only, the CLI
 *     finishes its turn; descendants are left alone.
 *   - stop: `handle.stop` — soft tree signal, grace, then forced tree end.
 *
 * No real provider CLI is started: `host.spawn` is replaced for the whole file,
 * fallback is off, and PATH has no codex/claude/grok.
 */
import '../tests/helpers/no-load-gate.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'timon-mission-stop-'));
process.env.TIMON_HOME = home;
process.env.TIMON_FALLBACK_ENABLED = '0';
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.NODE_TEST_CONTEXT = '1';

const pathSep = process.platform === 'win32' ? ';' : ':';
const safePath = (process.env.PATH ?? '')
  .split(pathSep)
  .filter((p) => {
    const lower = p.toLowerCase();
    // Drop provider CLI install dirs; keep System32 and the rest so taskkill stays found.
    return !(lower.includes(`${pathSep}codex`) || /(^|[\\/])(codex|claude|grok)([\\/]|$)/i.test(p)
      || /[\\/](npm|nvm)[\\/].*[\\/](codex|claude|grok)/i.test(p));
  })
  .join(pathSep);
process.env.PATH = safePath;
if (process.platform === 'win32') {
  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  if (!safePath.toLowerCase().includes(system32.toLowerCase())) {
    process.env.PATH = `${system32}${pathSep}${process.env.PATH ?? ''}`;
  }
}

const { getHost } = await import('./host/index.js');
const host = getHost();
const originalSpawn = host.spawn;
const spawnOpts: Array<Record<string, unknown>> = [];
host.spawn = ((cmd: string, args: string[], opts: Record<string, unknown> = {}) => {
  spawnOpts.push(opts);
  return originalSpawn(cmd, args, opts);
}) as typeof host.spawn;

const { processHandle, remoteHandle } = await import('./mission-handle.js');
const { stopProcessTreeWithGrace } = await import('./host/kill-tree.js');
const {
  isRequeueableInterruption, isInterruptionReason, describeInterruption, countsTowardCrashLoop,
} = await import('./interruption.js');
const { dbApi } = await import('./db.js');
const { MissionStoppedError, killAgent, interruptAgent, upsertAgent, spawnAgent, isRunning } = await import('./agent.js');
await import('../tests/helpers/claude-provider.js');

const dir = mkdtempSync(join(tmpdir(), 'timon-mission-stop-procs-'));
const livePids = new Set<number>();

function track(pid: number | undefined): void {
  if (pid && pid > 1) livePids.add(pid);
}

function cleanPid(pid: number): void {
  if (pid <= 1) return;
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  livePids.delete(pid);
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function stopsRunning(pid: number, withinMs = 8_000): Promise<boolean> {
  for (const end = Date.now() + withinMs; Date.now() < end; await new Promise((r) => { setTimeout(r, 40); })) {
    if (!running(pid)) return true;
  }
  return !running(pid);
}

function readPid(file: string): number {
  const pid = Number(readFileSync(file, 'utf8').trim());
  assert.ok(Number.isInteger(pid) && pid > 1, `no usable pid in ${file}`);
  track(pid);
  return pid;
}

/** Root that keeps a grandchild alive. Real processes; Windows uses real taskkill. */
function spawnTree(pidFile: string, opts: { detachGrandchild?: boolean; group?: boolean } = {}): ChildProcessWithoutNullStreams {
  const script = join(dir, `tree-${randomUUID()}.mjs`);
  const detach = opts.detachGrandchild === true;
  writeFileSync(script, `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore', windowsHide: true, detached: ${detach},
});
${detach ? 'child.unref();' : ''}
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);
`);
  const root = spawn(process.execPath, [script], {
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
    env: process.env,
    detached: opts.group === true,
  }) as ChildProcessWithoutNullStreams;
  track(root.pid);
  return root;
}

/** Root that starts a grandchild then exits, leaving it reparented. */
function spawnOrphanTree(pidFile: string): ChildProcessWithoutNullStreams {
  const script = join(dir, `orphan-${randomUUID()}.mjs`);
  writeFileSync(script, `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore', windowsHide: true, detached: true,
});
child.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
process.exit(0);
`);
  return spawn(process.execPath, [script], {
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
    env: process.env,
  }) as ChildProcessWithoutNullStreams;
}

async function waitForPidFile(file: string, withinMs = 5_000): Promise<number> {
  for (const end = Date.now() + withinMs; Date.now() < end; await new Promise((r) => { setTimeout(r, 20); })) {
    if (existsSync(file) && readFileSync(file, 'utf8').trim()) return readPid(file);
  }
  assert.fail(`pid file not written: ${file}`);
}

test.after(() => {
  host.spawn = originalSpawn;
  for (const pid of [...livePids]) cleanPid(pid);
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
});

test("'user_stop' is a known cause, distinct from killed and stopped, and never requeued", () => {
  assert.ok(isInterruptionReason('user_stop'));
  assert.equal(isRequeueableInterruption('user_stop'), false);
  assert.equal(isRequeueableInterruption('killed'), true);
  assert.equal(isRequeueableInterruption('stopped'), false);
  assert.equal(countsTowardCrashLoop('user_stop'), false);
  assert.match(describeInterruption('user_stop'), /stopped by hand|not replayed/i);
});

test('a task stopped by the person stays BLOCKED after setTaskInterrupted', () => {
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, 'stop me', 'tester', { type: 'code' });
  dbApi.createMission(missionId, 'tester', 'work');
  dbApi.assignTaskMission(taskId, missionId);
  assert.equal(dbApi.setTaskInterrupted(taskId, 'user_stop', describeInterruption('user_stop')), 'blocked');
  assert.equal(dbApi.getTask(taskId)?.status, 'BLOCKED');
  assert.equal(dbApi.getTask(taskId)?.interrupted_reason, 'user_stop');
  assert.equal(dbApi.getTask(taskId)?.requeue_count, 0);
});

test('a system death still requeues', () => {
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, 'crash me', 'tester', { type: 'code' });
  dbApi.createMission(missionId, 'tester', 'work');
  dbApi.assignTaskMission(taskId, missionId);
  assert.equal(dbApi.setTaskInterrupted(taskId, 'crash', describeInterruption('crash')), 'requeued');
  assert.equal(dbApi.getTask(taskId)?.status, 'PENDING');
  assert.equal(dbApi.getTask(taskId)?.requeue_count, 1);
});

test('user_stop is not requeued after a fresh process opens the same database', async () => {
  const shared = mkdtempSync(join(tmpdir(), 'timon-user-stop-restart-'));
  const dbHref = pathToFileURL(join(process.cwd(), 'src', 'db.ts')).href;
  const intHref = pathToFileURL(join(process.cwd(), 'src', 'interruption.ts')).href;
  const taskId = randomUUID();
  const missionId = randomUUID();
  const prep = await runChild(shared, `
process.env.TIMON_HOME = ${JSON.stringify(shared)};
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.NODE_TEST_CONTEXT = '1';
void Promise.all([import(${JSON.stringify(dbHref)}), import(${JSON.stringify(intHref)})]).then(([{ dbApi }, { describeInterruption }]) => {
  dbApi.createTask(${JSON.stringify(taskId)}, 'persist stop', 'tester', { type: 'code' });
  dbApi.createMission(${JSON.stringify(missionId)}, 'tester', 'work');
  dbApi.assignTaskMission(${JSON.stringify(taskId)}, ${JSON.stringify(missionId)});
  dbApi.setMissionInterrupted(${JSON.stringify(missionId)}, 'user_stop');
  dbApi.finishMission(${JSON.stringify(missionId)}, 'terminated', 0, 'user_stop');
  const out = dbApi.setTaskInterrupted(${JSON.stringify(taskId)}, 'user_stop', describeInterruption('user_stop'));
  if (out !== 'blocked') { console.error('OUT ' + out); process.exit(2); }
  console.log('WRITTEN');
}).catch((err) => { console.error(err); process.exit(1); });
`);
  assert.equal(prep.code, 0, prep.err);
  const check = await runChild(shared, `
process.env.TIMON_HOME = ${JSON.stringify(shared)};
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.NODE_TEST_CONTEXT = '1';
void Promise.all([import(${JSON.stringify(dbHref)}), import(${JSON.stringify(intHref)})]).then(([{ dbApi }, { isRequeueableInterruption, toInterruptionReason }]) => {
  const task = dbApi.getTask(${JSON.stringify(taskId)});
  const mission = dbApi.getMission(${JSON.stringify(missionId)});
  if (task?.status !== 'BLOCKED') { console.error('TASK ' + task?.status); process.exit(2); }
  if (task?.interrupted_reason !== 'user_stop') { console.error('TASK_REASON ' + task?.interrupted_reason); process.exit(3); }
  if (mission?.interrupted_reason !== 'user_stop') { console.error('MISSION_REASON ' + mission?.interrupted_reason); process.exit(4); }
  if (isRequeueableInterruption(toInterruptionReason(task.interrupted_reason))) { console.error('REQUEUEABLE'); process.exit(5); }
  const again = dbApi.setTaskInterrupted(${JSON.stringify(taskId)}, 'user_stop', 'noop');
  if (again !== 'noop') { console.error('AGAIN ' + again); process.exit(6); }
  console.log('OK');
}).catch((err) => { console.error(err); process.exit(1); });
`);
  try {
    assert.equal(check.code, 0, check.err);
    assert.match(check.out, /OK/);
  } finally {
    rmSync(shared, { recursive: true, force: true });
  }
});

async function runChild(childHome: string, body: string): Promise<{ code: number | null; out: string; err: string }> {
  const runner = join(childHome, `run-${randomUUID()}.mjs`);
  writeFileSync(runner, body);
  const child = spawn(process.execPath, ['--import', 'tsx', runner], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      TIMON_HOME: childHome,
      PATH: process.env.PATH,
      TIMON_FALLBACK_ENABLED: '0',
      TIMON_RESOURCE_GUARD_ENABLED: '0',
      NODE_TEST_CONTEXT: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (c: Buffer | string) => { out += String(c); });
  child.stderr.on('data', (c: Buffer | string) => { err += String(c); });
  const [code] = await once(child, 'exit') as [number | null];
  return { code, out, err };
}

test('stopping the held child ends its living grandchild (real processes)', async (t) => {
  const pidFile = join(dir, `gc-${randomUUID()}.pid`);
  // POSIX reaches descendants through a process group only. A mission's CLI has
  // none there: the stop ends the CLI, which ends its own (docs, usage/missions).
  const root = spawnTree(pidFile, { group: process.platform !== 'win32' });
  t.after(() => {
    try { root.kill('SIGKILL'); } catch { /* gone */ }
    if (existsSync(pidFile)) cleanPid(Number(readFileSync(pidFile, 'utf8').trim() || 0));
  });
  const grandchild = await waitForPidFile(pidFile);
  assert.ok(running(grandchild), 'grandchild must be alive before the stop');
  const handle = processHandle(root);
  handle.stop({ graceMs: 200 });
  assert.ok(await stopsRunning(grandchild), `grandchild ${grandchild} survived the stop`);
  assert.ok(await stopsRunning(root.pid!), `root ${root.pid} survived the stop`);
});

test('a grandchild whose parent already exited: state what happens, do not claim it dies if it does not', async (t) => {
  const pidFile = join(dir, `orphan-${randomUUID()}.pid`);
  const root = spawnOrphanTree(pidFile);
  const exited = once(root, 'exit');
  t.after(() => {
    try { root.kill('SIGKILL'); } catch { /* gone */ }
    if (existsSync(pidFile)) cleanPid(Number(readFileSync(pidFile, 'utf8').trim() || 0));
  });
  const orphan = await waitForPidFile(pidFile);
  await exited;
  assert.ok(running(orphan), 'orphan must still be alive after its parent exited');
  const handle = processHandle(root);
  // Root already exited: stop must refuse to signal by a reusable pid.
  handle.stop({ graceMs: 50 });
  await new Promise((r) => { setTimeout(r, 300); });
  assert.ok(handle.ended(), 'held root has already exited');
  // Known gap without a job object: nothing leads from a dead root to it any more.
  assert.ok(running(orphan), 'a stop on a dead root must not signal anything');
  cleanPid(orphan);
});

test('interrupt signals the root only: the grandchild stays alive', async (t) => {
  const pidFile = join(dir, `int-${randomUUID()}.pid`);
  // Detached grandchild: an interrupt must not walk the tree (stop would).
  const root = spawnTree(pidFile, { detachGrandchild: true });
  t.after(() => {
    try { root.kill('SIGKILL'); } catch { /* gone */ }
    if (existsSync(pidFile)) cleanPid(Number(readFileSync(pidFile, 'utf8').trim() || 0));
  });
  const grandchild = await waitForPidFile(pidFile);
  const handle = processHandle(root);
  handle.kill('SIGTERM');
  // Give the interrupt a moment; the grandchild must still answer.
  await new Promise((r) => { setTimeout(r, 400); });
  assert.ok(running(grandchild), `interrupt killed grandchild ${grandchild}`);
  cleanPid(grandchild);
  try { root.kill('SIGKILL'); } catch { /* gone */ }
});

test('a stop of an already-ended child kills nothing', async (t) => {
  const { getHost: gh } = await import('./host/index.js');
  const h = gh();
  const calls: string[] = [];
  const exec = t.mock.method(h, 'execAsync', (name: string, args: string[]) => {
    calls.push(`${name} ${args.join(' ')}`);
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  });
  const root = {
    pid: 4242,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: () => {
      root.exitCode = 0;
      return true;
    },
    on: () => root,
    once: () => root,
    stderr: { on: () => ({}) },
  } as unknown as ChildProcessWithoutNullStreams;
  const handle = processHandle(root);
  handle.stop({ graceMs: 10 });
  handle.stop({ graceMs: 10 });
  await new Promise((r) => { setTimeout(r, 40); });
  root.exitCode = 0;
  const before = calls.length;
  handle.stop({ graceMs: 10 });
  await new Promise((r) => { setTimeout(r, 40); });
  assert.equal(calls.length, before, 'an ended child must not start another taskkill');
  exec.mock.restore();
});

test('a fresh process that reused an ended pid is never hit: only the held child, while not exited', async (t) => {
  const { getHost: gh } = await import('./host/index.js');
  const h = gh();
  const exec = t.mock.method(h, 'execAsync', () => {
    assert.fail('taskkill must not run for an exited held child');
  });
  const root = {
    pid: 55_555,
    exitCode: 0,
    signalCode: null,
    kill: () => assert.fail('kill on an exited child'),
    on: () => root,
    once: () => root,
    stderr: { on: () => ({}) },
  } as unknown as ChildProcessWithoutNullStreams;
  processHandle(root).stop({ graceMs: 10 });
  processHandle(root).kill('SIGKILL');
  await new Promise((r) => { setTimeout(r, 30); });
  exec.mock.restore();
});

test('killAgent records a person\'s stop before the process is touched, and nothing overwrites it', async () => {
  upsertAgent({
    name: 'stop-order',
    system_prompt: 'witness',
    config: { backend: 'claude', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  host.spawn = (() => {
    const child = originalSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    track(child.pid);
    return child;
  }) as typeof host.spawn;
  const start = async (reason?: 'user_stop') => {
    const id = await spawnAgent('stop-order', 'hello', { channel: 'web' });
    for (let i = 0; i < 100 && !isRunning(id); i++) await new Promise((r) => { setTimeout(r, 20); });
    assert.ok(isRunning(id));
    assert.equal(killAgent(id, { source: 'test', ...(reason ? { reason } : {}) }), 'killed');
    return id;
  };
  const ended = async (id: string) => {
    for (let i = 0; i < 400 && dbApi.getMission(id)?.status === 'running'; i++) await new Promise((r) => { setTimeout(r, 25); });
    return dbApi.getMission(id);
  };
  const stopped = await start('user_stop');
  // Before its exit is seen: the cause is already there.
  assert.deepEqual(
    [dbApi.getMission(stopped)?.status, dbApi.getMission(stopped)?.interrupted_reason], ['running', 'user_stop'],
  );
  // A turn that ends, and a quota message, while the process is still stopping.
  dbApi.setMissionInterrupted(stopped, null);
  dbApi.setMissionInterrupted(stopped, 'rate_limit');
  dbApi.insertEvent(stopped, 'result', { type: 'result', subtype: 'error', is_error: true, api_error_status: 429, result: 'rate limit' });
  const end = await ended(stopped);
  assert.deepEqual([end?.status, end?.interrupted_reason], ['terminated', 'user_stop']);
  assert.equal(dbApi.detectMissionDeathSignal(stopped), null);
  dbApi.reopenMission(stopped);
  assert.equal(dbApi.getMission(stopped)?.interrupted_reason, null, 'a resumed mission starts clean');
  dbApi.finishMission(stopped, 'completed', 0);

  const system = await start();
  assert.equal(dbApi.getMission(system)?.interrupted_reason, null);
  assert.equal((await ended(system))?.interrupted_reason, 'killed');
});

test('a stop still forces the tree when the daemon exits inside the grace', async () => {
  const pidFile = join(dir, `exit-${randomUUID()}.pid`);
  const tree = join(dir, `exit-tree-${randomUUID()}.mjs`);
  writeFileSync(tree, `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + child.pid);
setInterval(() => {}, 1000);
`);
  const handleHref = pathToFileURL(join(process.cwd(), 'src', 'mission-handle.ts')).href;
  const { code, err } = await runChild(home, `
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
const root = spawn(process.execPath, [${JSON.stringify(tree)}], { stdio: 'ignore', windowsHide: true });
void import(${JSON.stringify(handleHref)}).then(async ({ processHandle }) => {
  while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  processHandle(root).stop({ graceMs: 60_000 });
  process.exit(0);
});
`);
  assert.equal(code, 0, err);
  const [root, grandchild] = readFileSync(pidFile, 'utf8').split(' ').map(Number) as [number, number];
  track(root); track(grandchild);
  assert.ok(await stopsRunning(root), 'root survived');
  if (process.platform === 'win32') assert.ok(await stopsRunning(grandchild), 'grandchild survived');
});

test('the forced end of a POSIX process without a group is SIGKILL', async (t) => {
  t.mock.method(process, 'kill', () => { throw new Error('ESRCH'); });
  const signals: unknown[] = [];
  const child = {
    pid: 4242, exitCode: null, signalCode: null, stderr: { on: () => ({}) },
    kill: (signal: unknown) => { signals.push(signal); return true; },
    on: () => child, once: () => child,
  } as unknown as ChildProcessWithoutNullStreams;
  stopProcessTreeWithGrace(child, { graceMs: 5, platform: 'linux', log: () => {} });
  await new Promise((r) => { setTimeout(r, 60); });
  assert.equal(signals.at(-1), 'SIGKILL');
});

test('stop written to the database before the kill survives a crash between the two', async () => {
  const shared = mkdtempSync(join(tmpdir(), 'timon-stop-before-kill-'));
  const dbHref = pathToFileURL(join(process.cwd(), 'src', 'db.ts')).href;
  const intHref = pathToFileURL(join(process.cwd(), 'src', 'interruption.ts')).href;
  const taskId = randomUUID();
  const missionId = randomUUID();
  // Process 1: write user_stop, do NOT kill (daemon died between write and kill).
  const prep = await runChild(shared, `
process.env.TIMON_HOME = ${JSON.stringify(shared)};
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.NODE_TEST_CONTEXT = '1';
void Promise.all([import(${JSON.stringify(dbHref)}), import(${JSON.stringify(intHref)})]).then(([{ dbApi }]) => {
  dbApi.createTask(${JSON.stringify(taskId)}, 'between', 'tester', { type: 'code' });
  dbApi.createMission(${JSON.stringify(missionId)}, 'tester', 'work');
  dbApi.assignTaskMission(${JSON.stringify(taskId)}, ${JSON.stringify(missionId)});
  dbApi.setMissionInterrupted(${JSON.stringify(missionId)}, 'user_stop');
  // Mission still "running": the kill never happened.
  console.log('WRITTEN');
}).catch((err) => { console.error(err); process.exit(1); });
`);
  assert.equal(prep.code, 0, prep.err);
  // Process 2: finish as an orphan with the persisted cause — must not requeue.
  const check = await runChild(shared, `
process.env.TIMON_HOME = ${JSON.stringify(shared)};
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.NODE_TEST_CONTEXT = '1';
void Promise.all([import(${JSON.stringify(dbHref)}), import(${JSON.stringify(intHref)})]).then(([{ dbApi }, { describeInterruption, toInterruptionReason, isRequeueableInterruption }]) => {
  const reason = toInterruptionReason(dbApi.getMission(${JSON.stringify(missionId)})?.interrupted_reason);
  if (reason !== 'user_stop') { console.error('REASON ' + reason); process.exit(2); }
  if (isRequeueableInterruption(reason)) { console.error('REQUEUEABLE'); process.exit(3); }
  dbApi.finishMission(${JSON.stringify(missionId)}, 'terminated', 0, 'crash');
  const kept = dbApi.getMission(${JSON.stringify(missionId)})?.interrupted_reason;
  if (kept !== 'user_stop') { console.error('COALESCE ' + kept); process.exit(4); }
  const out = dbApi.setTaskInterrupted(${JSON.stringify(taskId)}, 'user_stop', describeInterruption('user_stop'));
  if (out !== 'blocked') { console.error('OUT ' + out); process.exit(5); }
  console.log('OK');
}).catch((err) => { console.error(err); process.exit(1); });
`);
  try {
    assert.equal(check.code, 0, check.err);
    assert.match(check.out, /OK/);
  } finally {
    rmSync(shared, { recursive: true, force: true });
  }
});

test('mission spawn passes windowsHide: true', async () => {
  spawnOpts.length = 0;
  upsertAgent({
    name: 'hide-witness',
    system_prompt: 'witness',
    config: { backend: 'claude', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  const children: ChildProcess[] = [];
  host.spawn = ((cmd: string, args: string[], opts: Record<string, unknown> = {}) => {
    spawnOpts.push(opts);
    const child = originalSpawn(process.execPath, ['-e', 'process.exit(0)'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    children.push(child);
    track(child.pid);
    return child as ChildProcessWithoutNullStreams;
  }) as typeof host.spawn;
  try {
    const missionId = await spawnAgent('hide-witness', 'hello', { channel: 'web' });
    assert.ok(missionId);
    assert.ok(spawnOpts.some((o) => o.windowsHide === true), 'windowsHide must be set at mission start');
    if (isRunning(missionId)) killAgent(missionId, { source: 'test', reason: 'user_stop' });
    for (const c of children) {
      try { c.kill('SIGKILL'); } catch { /* gone */ }
      await Promise.race([once(c, 'exit'), new Promise((r) => { setTimeout(r, 500); })]);
    }
  } finally {
    for (const c of children) {
      try { c.kill('SIGKILL'); } catch { /* gone */ }
    }
    host.spawn = ((cmd: string, args: string[], opts: Record<string, unknown> = {}) => {
      spawnOpts.push(opts);
      return originalSpawn(cmd, args, opts);
    }) as typeof host.spawn;
  }
});

test('remoteHandle.stop ends without throwing when called twice', () => {
  const handle = remoteHandle();
  assert.equal(handle.ended(), false);
  handle.stop({ graceMs: 1 });
  handle.stop({ graceMs: 1 });
});

test('an object that is not a process Node started is never ended by its pid', async (t) => {
  t.mock.method(host, 'execAsync', () => assert.fail('no taskkill on a pid we did not get from Node'));
  t.mock.method(process, 'kill', () => assert.fail('no signal to a pid we did not get from Node'));
  const signals: unknown[] = [];
  const double = {
    pid: 4240, exitCode: null, signalCode: null,
    kill: (signal: unknown) => { signals.push(signal); return true; }, on: () => double, once: () => double,
  } as unknown as ChildProcessWithoutNullStreams;
  processHandle(double).stop({ graceMs: 1 });
  processHandle(double).kill('SIGKILL');
  await new Promise((r) => { setTimeout(r, 30); });
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});

test('a person\'s stop of a rate-limited CLI ends the mission instead of leaving it to be resumed', async () => {
  upsertAgent({
    name: 'stop-limited',
    system_prompt: 'witness',
    config: { backend: 'claude', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  const line = JSON.stringify({
    type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600 },
  });
  host.spawn = (() => {
    const child = originalSpawn(process.execPath, ['-e', `console.log(${JSON.stringify(line)}); setInterval(() => {}, 1000)`], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    track(child.pid);
    return child;
  }) as typeof host.spawn;
  const id = await spawnAgent('stop-limited', 'hello', { channel: 'web' });
  for (let i = 0; i < 200 && dbApi.getMission(id)?.interrupted_reason !== 'rate_limit'; i++) await new Promise((r) => { setTimeout(r, 25); });
  assert.equal(dbApi.getMission(id)?.interrupted_reason, 'rate_limit', 'the limit was seen on the stream');
  assert.equal(killAgent(id, { source: 'test', reason: 'user_stop' }), 'killed');
  for (let i = 0; i < 200 && dbApi.getMission(id)?.status === 'running'; i++) await new Promise((r) => { setTimeout(r, 25); });
  assert.deepEqual([dbApi.getMission(id)?.status, dbApi.getMission(id)?.interrupted_reason], ['terminated', 'user_stop']);
});

/** A launch a person stops before its process is registered; `fail` = the launch then throws. */
let launches = 0;
function stopAtLaunch(fail: boolean): () => string {
  launches = 0;
  dbApi.clearBackendCooldown('claude');
  let stopped = '';
  host.spawn = ((_cmd: string, _args: string[], opts: { env?: Record<string, string> }) => {
    launches += 1;
    stopped = String(opts.env?.TIMON_MISSION_ID);
    assert.equal(killAgent(stopped, { source: 'test', reason: 'user_stop' }), 'closed');
    if (fail) throw new Error('too late');
    const child = originalSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    track(child.pid);
    return child;
  }) as unknown as typeof host.spawn;
  return () => stopped;
}

for (const fail of [true, false]) {
  test(`a first launch a person stops is refused as stopped and keeps that end (${fail ? 'the launch fails' : 'the launch works'})`, async () => {
    upsertAgent({
      name: 'stop-launch',
      system_prompt: 'witness',
      config: { backend: 'claude', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
    });
    const stopped = stopAtLaunch(fail);
    await assert.rejects(spawnAgent('stop-launch', 'hello', { channel: 'web' }), (err: unknown) =>
      err instanceof MissionStoppedError && err.missionId === stopped());
    assert.deepEqual([dbApi.getMission(stopped())?.status, dbApi.getMission(stopped())?.interrupted_reason], ['terminated', 'user_stop']);
  });
}

test('a task whose launch a person stops is blocked as stopped by hand, at once and without a second launch', async () => {
  const { startDispatcher } = await import('./dispatcher.js');
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'stopped at launch', 'stop-launch', { type: 'chore' });
  const stopped = stopAtLaunch(true);
  const stop = startDispatcher(30);
  try {
    for (let i = 0; i < 100 && dbApi.getTask(taskId)?.status !== 'BLOCKED'; i++) await new Promise((r) => { setTimeout(r, 20); });
    // A few more ticks: a second launch would show now.
    await new Promise((r) => { setTimeout(r, 150); });
  } finally {
    stop();
  }
  assert.notEqual(stopped(), '', 'the task was launched');
  const task = dbApi.getTask(taskId);
  assert.deepEqual([task?.status, task?.interrupted_reason], ['BLOCKED', 'user_stop']);
  assert.equal(launches, 1, 'nothing is launched a second time');
});

test('a spawn error that arrives after a person stopped the mission is no crash', async () => {
  dbApi.clearBackendCooldown('claude');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill: () => true });
  host.spawn = (() => child) as unknown as typeof host.spawn;
  const id = await spawnAgent('stop-launch', 'hello', { channel: 'web' });
  assert.equal(killAgent(id, { source: 'test', reason: 'user_stop' }), 'killed');
  child.emit('error', new Error('spawn test-cli ENOENT'));
  assert.deepEqual([dbApi.getMission(id)?.status, dbApi.getMission(id)?.interrupted_reason], ['terminated', 'user_stop']);
  assert.equal(isRunning(id), false);
});
