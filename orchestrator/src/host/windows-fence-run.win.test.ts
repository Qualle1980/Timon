/**
 * timon-winfence on a real Windows (P16b slice 2): the negative tests of the
 * job object, run against the launcher a checkout built
 * (`node native/timon-winfence/build.mjs`). Skipped off Windows, and when no
 * launcher is built.
 *
 * Every program inside the job is the launcher's own `fixture` mode, every
 * path a fresh mkdtemp folder: no real CLI, no profile, no credential.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeWinfenceRun, type WinfenceRun } from './windows-fence-contract.js';
import { parseWinfenceProbe, WINFENCE_EXIT } from './windows-fence-binary.js';

const BUILT = fileURLToPath(new URL('../../../native/timon-winfence/build/win32-x64/timon-winfence.exe', import.meta.url));
const skip = process.platform !== 'win32' ? 'Windows only' : !existsSync(BUILT) ? 'no launcher built (node native/timon-winfence/build.mjs)' : false;
const EXE = skip ? BUILT : realpathSync.native(BUILT);

/** A long final path: os.tmpdir() may hold a short name (JDOEXX~1), which the wire refuses. */
function scratch(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-winfence-run-')));
}

function request(dir: string, args: string[], over: Partial<WinfenceRun['limits']> = {}): string {
  const run: WinfenceRun = {
    mode: 'job', requestId: 'test-run', program: EXE, args: ['fixture', ...args], cwd: dir,
    env: { SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows' },
    rw: [dir], ro: [dirname(EXE)], capabilitySid: null,
    limits: { jobMemoryBytes: null, activeProcesses: 16, killOnClose: true, allowBreakaway: false, killAtMemoryLimit: true, pollMs: 500, ...over },
  };
  const file = join(dir, 'request.bin');
  writeFileSync(file, encodeWinfenceRun(run, []));
  return file;
}

type Ended = { code: number | null; stdout: string; stderr: string };

const started: ChildProcess[] = [];

/** Starts the launcher; `extraPipe` hands it one more inheritable handle (fd 3) it must not pass on. */
function launch(args: string[], extraPipe = false): { child: ChildProcess; ended: Promise<Ended> } {
  // detached: libuv would otherwise put the launcher in Node's own job, which allows breakaway.
  const child = spawn(EXE, args, { stdio: extraPipe ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: true });
  started.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
  child.stderr!.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
  const ended = new Promise<Ended>((resolve) => child.once('close', (code) => resolve({ code, stdout, stderr })));
  return { child, ended };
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

function pids(dir: string): number[] {
  return ['root', 'child', 'leaf'].map((name) => Number(readFileSync(join(dir, `${name}.pid`), 'utf8')));
}

const treeWritten = (dir: string) => () => ['root', 'child', 'leaf'].every((n) => existsSync(join(dir, `${n}.pid`)));

test.after(() => {
  for (const child of started) if (child.exitCode === null && child.pid) { try { process.kill(child.pid); } catch { /* gone */ } }
});

test('N-J1: child, grandchild and an immediate grandchild end with the launcher; an unrelated process lives (wrong: the job misses a descendant or kills a stranger)', { skip }, async () => {
  const dir = scratch();
  const bystander = launch(['fixture', 'sleep', '60000']);
  try {
    const { ended } = launch(['run', '--request', request(dir, ['tree', dir, '300', '60000'])]);
    const result = await ended;
    assert.equal(result.code, 0, result.stderr);
    const tree = pids(dir);
    for (const pid of tree) assert.equal(alive(pid), false, `pid ${pid} outlived the launcher`);
    assert.equal(alive(bystander.child.pid!), true, 'the unrelated fixture was killed');
  } finally {
    bystander.child.kill();
    await bystander.ended;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('N-J4: the root ends while its children live; the launcher reports only once the job is empty (wrong: exit while descendants still run)', { skip }, async () => {
  const dir = scratch();
  try {
    const { child, ended } = launch(['run', '--request', request(dir, ['tree', dir, '0', '60000'])]);
    // At once: the root exits as soon as the tree is written, the launcher right after it.
    let aliveAtExit: boolean[] = [];
    child.once('exit', () => { aliveAtExit = treeWritten(dir)() ? pids(dir).map(alive) : []; });
    const result = await ended;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(aliveAtExit, [false, false, false], 'a descendant still ran when the launcher exited');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('N-J3: the launcher killed hard takes the whole tree with it (wrong: no KILL_ON_JOB_CLOSE, the tree outlives a crashed launcher)', { skip }, async () => {
  const dir = scratch();
  let tree: number[] = [];
  try {
    const { child, ended } = launch(['run', '--request', request(dir, ['tree', dir, '60000', '60000'])]);
    await until('the tree', treeWritten(dir));
    tree = pids(dir);
    assert.deepEqual(tree.map(alive), [true, true, true]);
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill(); // TerminateProcess: no cleanup code of the launcher runs
    // 'exit', not 'close': a surviving tree would hold the pipes open until its own sleep ends.
    await exited;
    await until('the tree to end', () => tree.every((pid) => !alive(pid)), 5_000);
    await ended;
  } finally {
    for (const pid of tree) { try { process.kill(pid); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('N-J2: a child that commits past the job limit and catches the failure is ended with reason memory (wrong: a swallowing program runs on at the limit)', { skip }, async () => {
  const dir = scratch();
  try {
    const { ended } = launch(['run', '--request', request(dir, ['alloc', '2048'], { jobMemoryBytes: 128 * 1024 * 1024 })]);
    const result = await ended;
    assert.equal(result.code, WINFENCE_EXIT.memory, `${result.stderr} ${result.stdout}`);
    assert.match(result.stderr, /end reason=memory/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('N-J5: a breakaway request fails inside the job (wrong: BREAKAWAY_OK lets a grandchild leave)', { skip }, async () => {
  const dir = scratch();
  try {
    const result = await launch(['run', '--request', request(dir, ['breakaway'])]).ended;
    assert.match(result.stdout, /breakaway=refused/, result.stderr);
    assert.equal(result.code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('N-J5: a launcher inside an outer job sees it and says so (wrong: an outer job goes unreported)', { skip }, async () => {
  const dir = scratch();
  try {
    const plain = parseWinfenceProbe((await launch(['--probe']).ended).stdout, 0);
    assert.equal(plain.available, true);
    // The launcher inside the launcher: its probe runs inside the first one's job.
    const run: WinfenceRun = {
      mode: 'job', requestId: 'outer', program: EXE, args: ['--probe'], cwd: dir, env: {}, rw: [dir], ro: [], capabilitySid: null,
      limits: { jobMemoryBytes: null, activeProcesses: 4, killOnClose: true, allowBreakaway: false, killAtMemoryLimit: true, pollMs: 500 },
    };
    writeFileSync(join(dir, 'outer.bin'), encodeWinfenceRun(run, []));
    const nested = await launch(['run', '--request', join(dir, 'outer.bin')]).ended;
    const probe = parseWinfenceProbe(nested.stdout, nested.code);
    assert.equal(probe.available, true, nested.stdout + nested.stderr);
    assert.equal(probe.outerJob, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('N-B6 (part): the child sees no job, process or foreign pipe handle (wrong: bInheritHandles without HANDLE_LIST)', { skip }, async () => {
  const dir = scratch();
  try {
    const result = await launch(['run', '--request', request(dir, ['handles'])], true).ended;
    assert.equal(result.stdout.trim(), 'jobs=0 processes=0 pipes=0', result.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the exit code of the child comes back; a request with ro under rw starts nothing (wrong: codes lost, the launcher trusts Timon)', { skip }, async () => {
  const dir = scratch();
  try {
    const result = await launch(['run', '--request', request(dir, ['exit', '42'])]).ended;
    assert.equal(result.code, 42, result.stderr);
    // Written by hand: encodeWinfenceRun itself refuses this shape.
    const bytes = Buffer.from(['timon-winfence/1', 'mode', 'job', 'request', 'r', 'program', EXE, 'cwd', dir, 'arg', 'fixture', 'arg', 'tree',
      'arg', dir, 'arg', '0', 'arg', '0', 'rw', dir, 'ro', `${dir}\\docs`, 'cap', '', 'job-memory', '0', 'job-procs', '4', 'poll-ms', '500']
      .map((f) => `${f}\0`).join(''), 'utf8');
    writeFileSync(join(dir, 'bad.bin'), bytes);
    const refused = await launch(['run', '--request', join(dir, 'bad.bin')]).ended;
    assert.equal(refused.code, WINFENCE_EXIT.invalidRequest, refused.stderr);
    assert.match(refused.stderr, /ro_under_rw/);
    assert.equal(existsSync(join(dir, 'root.pid')), false, 'the program ran');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
