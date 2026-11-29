/**
 * P16b slice 3 on a real Windows: a fixture tree started the way a mission is
 * (`wrapMissionLaunch`, then `host.spawn`) and stopped the way `killAgent`
 * stops it (`stopProcessTreeWithGrace`, `mission-handle.ts`). Skipped off
 * Windows and when no launcher is built (`node native/timon-winfence/build.mjs`).
 *
 * The "CLI" is the launcher's own `fixture` mode, every path a fresh mkdtemp
 * folder: no real CLI, no profile, no credential.
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TimonConfigSchema } from './config/schema.js';
import { createGenericHost, setHostForTest } from './host/index.js';
import { stopProcessTreeWithGrace } from './host/kill-tree.js';
import { WINFENCE_EXIT } from './host/windows-fence-binary.js';
import { resetWindowsJobForTest, type WindowsJobSettings } from './host/windows-job.js';
import { invalidateSettingsCache } from './settings.js';
import { releaseMissionLaunchWhenOver, wrapMissionLaunch } from './resources.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '1';
invalidateSettingsCache();

const BUILT = fileURLToPath(new URL('../../native/timon-winfence/build/win32-x64/timon-winfence.exe', import.meta.url));
const skip = process.platform !== 'win32' ? 'Windows only' : !existsSync(BUILT) ? 'no launcher built (node native/timon-winfence/build.mjs)' : false;
const EXE = skip ? BUILT : realpathSync.native(BUILT);
const MISSION = 'eeeeeeee-0000-4000-8000-000000000003';

let settings: WindowsJobSettings = { job: true, jobMemoryMb: 4096, maxProcesses: 64 };
const host = createGenericHost(TimonConfigSchema.parse({ host: { docker: 'disabled', gui: 'disabled' } }), {}, () => ({}), {
  settings: () => settings,
});
setHostForTest(host);

const strays = new Set<number>();
const procs: ChildProcess[] = [];

after(() => {
  for (const proc of procs) if (proc.exitCode === null && proc.signalCode === null) proc.kill();
  for (const pid of strays) {
    try { process.kill(pid); } catch { /* already gone */ }
  }
  setHostForTest(null);
});

function scratch(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-winjob-')));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(what: string, check: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Started as agent.ts starts a mission CLI. */
function launchMission(args: string[], cwd: string) {
  const launch = wrapMissionLaunch(EXE, ['fixture', ...args], MISSION, { cwd });
  const proc = host.spawn(launch.cmd, launch.args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  procs.push(proc);
  releaseMissionLaunchWhenOver(proc, launch);
  let stderr = '';
  proc.stderr!.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
  proc.stdout!.resume();
  const exited = new Promise<number | null>((resolve) => proc.once('exit', (code) => resolve(code)));
  const closed = new Promise<void>((resolve) => proc.once('close', () => resolve()));
  return { launch, proc, exited, closed, stderr: () => stderr };
}

const NAMES = ['root', 'child', 'leaf'] as const;
const pidsIn = (dir: string) => NAMES.map((n) => Number(readFileSync(join(dir, `${n}.pid`), 'utf8')));

/** Starts the fixture tree as a mission and waits until all three processes wrote their pid. */
async function missionTree(dir: string, rootMs: number) {
  const mission = launchMission(['tree', dir, String(rootMs), '60000'], dir);
  await until('the tree pid files', () => NAMES.every((n) => existsSync(join(dir, `${n}.pid`))));
  const [root, child, leaf] = pidsIn(dir) as [number, number, number];
  return { mission, root, child, leaf };
}

test('N-W1: the stop of a mission (killAgent path) ends its whole tree, and nothing else', { skip }, async () => {
  // Wrong: the CLI runs outside the job (wiring off, or confine unchanged), so the stop
  // depends on `taskkill /T` finding every process by its parent.
  resetWindowsJobForTest();
  const bystander = launchMission(['sleep', '60000'], scratch());
  const dir = scratch();
  const { mission, root, child, leaf } = await missionTree(dir, 60_000);
  assert.equal(mission.launch.cmd, EXE, 'started through the launcher');
  assert.deepEqual(mission.launch.args.slice(0, 2), ['run', '--request']);
  const requestFile = mission.launch.args[2]!;
  assert.ok(existsSync(requestFile));
  stopProcessTreeWithGrace(mission.proc, { log: () => {} });
  await mission.exited;
  await until('the whole tree to end', () => ![root, child, leaf].some(alive), 10_000);
  await mission.closed;
  assert.ok(!existsSync(requestFile), 'the request is removed once the process is over');
  // Wrong: the stop reaches a process of another mission.
  assert.ok(alive(bystander.proc.pid!), 'another mission keeps running');
  stopProcessTreeWithGrace(bystander.proc, { log: () => {} });
  await bystander.exited;
});

test('N-W1b (L8): once the CLI root ends, its child and grandchild end with it, no orphan is left', { skip }, async () => {
  // Wrong: the root's exit leaves the child and grandchild running, which a later
  // `taskkill /T` on the dead root can no longer find.
  const dir = scratch();
  const { mission, root, child, leaf } = await missionTree(dir, 300);
  assert.equal(mission.launch.cmd, EXE);
  await mission.exited;
  await until('the whole tree to end', () => ![root, child, leaf].some(alive), 10_000);
});

test('N-W1 counter-check: without the job, the root ends and its orphans keep running', { skip }, async () => {
  // Proves N-W1b measures the job: with host.isolation.windows.job false the very same
  // tree leaves its orphans behind (L8), even after the stop (cleaned up here by pid).
  settings = { ...settings, job: false };
  try {
    const dir = scratch();
    const { mission, root, child, leaf } = await missionTree(dir, 300);
    assert.equal(mission.launch.args[0], 'fixture', 'started directly, no launcher');
    await mission.exited;
    await until('the root to end', () => !alive(root));
    stopProcessTreeWithGrace(mission.proc, { log: () => {} });
    await new Promise((r) => setTimeout(r, 1500));
    strays.add(child);
    strays.add(leaf);
    assert.ok(alive(child) && alive(leaf), 'L8: the orphans outlive their root and the stop');
  } finally {
    for (const pid of strays) {
      try { process.kill(pid); } catch { /* already gone */ }
    }
    strays.clear();
    settings = { ...settings, job: true };
  }
});

test('N-W2: a mission over its memory limit ends with a readable reason, the whole tree with it', { skip }, async () => {
  // Wrong: the tree commits memory until the laptop pages to a stop, or the mission's history
  // shows a bare exit code nobody can act on.
  resetWindowsJobForTest();
  settings = { ...settings, jobMemoryMb: 128 };
  try {
    const dir = scratch();
    const mission = launchMission(['alloc', '1024'], dir);
    const code = await mission.exited;
    await mission.closed;
    assert.equal(code, WINFENCE_EXIT.memory, mission.stderr());
    assert.match(mission.stderr(), /end reason=memory/);
    assert.match(mission.stderr(), /host\.isolation\.windows\.jobMemoryMb/);
    assert.ok(!existsSync(mission.launch.args[2]!));
  } finally {
    settings = { ...settings, jobMemoryMb: 4096 };
  }
});
