/**
 * External helper state files: off unless a folder is set, a run counts only
 * while its state says so and its process is alive, and the public shape is
 * the short name, the state and the start time.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import {
  EXTERNAL_HELPER_MAX_BYTES,
  EXTERNAL_HELPER_MAX_FILES,
  attachExternalHelpers,
  externalHelperStateDirSetting,
  mergeExternalHelperMissions,
  publicExternalHelper,
  readExternalHelperRuns,
  readExternalHelperRunsBounded,
  type ExternalHelperFs,
  type ExternalHelperRun,
} from './external-helpers.js';
import { pidAlive } from './host/pid-alive.js';

const LEAK = 'LEAK-9f3c';

function fileOf(pid: number, state: string, name = 'alpha-widget'): string {
  return JSON.stringify({
    task_id: 'ignored',
    state,
    check: `${LEAK}-cmd`,
    worktree: join(`${LEAK}-dir`, name),
    project_cwd: `${LEAK}-cwd`,
    pid,
    attempts: [{ grok: { text_tail: `${LEAK}-output`, command: `${LEAK}-argv` } }],
    feedback: `${LEAK}-prompt`,
    session_id: `${LEAK}-token`,
    tokens: 999,
  });
}

test('the folder setting is empty by default and a blank or relative value reads nothing', async () => {
  assert.equal(externalHelperStateDirSetting.default, '');
  assert.equal(externalHelperStateDirSetting.key, 'TIMON_EXTERNAL_HELPER_STATE_DIR');
  let calls = 0;
  const fs: Partial<ExternalHelperFs> = { readdir: async () => { calls += 1; return []; } };
  assert.deepEqual(await readExternalHelperRuns('', fs), []);
  assert.deepEqual(await readExternalHelperRuns('   ', fs), []);
  assert.deepEqual(await readExternalHelperRuns(join('relative', 'state'), fs), []);
  assert.equal(calls, 0);
});

test('a working process is listed, a finished state and a dead process are not', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000000)'], { stdio: 'ignore', windowsHide: true });
  try {
    await once(child, 'spawn');
    assert.equal(typeof child.pid, 'number');
    const dir = mkdtempSync(join(tmpdir(), 'ext-helpers-'));
    const pid = child.pid as number;
    writeFileSync(join(dir, 'live.json'), fileOf(pid, 'RUNNING'));
    writeFileSync(join(dir, 'checking.json'), fileOf(pid, 'TESTING', 'checks'));
    writeFileSync(join(dir, 'fixing.json'), fileOf(pid, 'REVISING', 'fixes'));
    writeFileSync(join(dir, 'done.json'), fileOf(pid, 'COMPLETED', 'finished'));
    writeFileSync(join(dir, 'blocked.json'), fileOf(pid, 'BLOCKED'));
    writeFileSync(join(dir, 'failed.json'), fileOf(pid, 'FAILED'));
    writeFileSync(join(dir, 'dead.json'), fileOf(0, 'RUNNING', 'ghost'));
    writeFileSync(join(dir, 'broken.json'), '{ "state": "RUNNING", "pid": ');
    writeFileSync(join(dir, 'notes.txt'), fileOf(pid, 'RUNNING'));
    writeFileSync(join(dir, 'Tmp.tmp'), fileOf(pid, 'RUNNING'));

    const live = await readExternalHelperRuns(dir);
    const names = live.map((run) => run.name).sort();
    assert.deepEqual(names, ['alpha-widget', 'checks', 'fixes']);
    for (const run of live) {
      assert.deepEqual(Object.keys(publicExternalHelper(run)).sort(), ['name', 'started_at', 'state']);
      assert.ok(run.started_at <= Date.now());
      assert.ok(Date.now() - run.started_at < 60_000);
    }
    assert.equal(live.find((run) => run.name === 'alpha-widget')?.state, 'RUNNING');
    assert.equal(JSON.stringify(live).includes(LEAK), false);
    assert.equal(pidAlive(0), false);

    child.kill();
    await once(child, 'exit');
    const after = await readExternalHelperRuns(dir);
    assert.deepEqual(after, []);
  } finally {
    if (child.exitCode === null) child.kill();
  }
});

test('a broken file, an oversized file and an old file are skipped and hide nothing else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-helpers-bounds-'));
  writeFileSync(join(dir, 'ok.json'), fileOf(7, 'RUNNING', 'kept'));
  writeFileSync(join(dir, 'bad.json'), 'not-json{');
  writeFileSync(join(dir, 'huge.json'), `{"state":"RUNNING","pid":7,"pad":"${'x'.repeat(EXTERNAL_HELPER_MAX_BYTES)}"}`);
  const old = join(dir, 'stale.json');
  writeFileSync(old, fileOf(7, 'RUNNING', 'stale'));
  const past = new Date(Date.now() - 50 * 60 * 60 * 1000);
  utimesSync(old, past, past);
  let reads = 0;
  const runs = await readExternalHelperRuns(dir, {
    alive: (pid) => pid === 7,
    readFile: async (file) => {
      reads += 1;
      const { readFile } = await import('node:fs/promises');
      return readFile(file, 'utf8');
    },
  });
  assert.deepEqual(runs.map((run) => run.name), ['kept']);
  assert.equal(reads, 2, 'the oversized file and the old file are not read');
  assert.equal(JSON.stringify(runs).includes(LEAK), false);
});

test('only a bounded number of files is opened', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-helpers-count-'));
  for (let i = 0; i < EXTERNAL_HELPER_MAX_FILES + 5; i += 1) {
    const id = `t${String(i).padStart(2, '0')}`;
    writeFileSync(join(dir, `${id}.json`), fileOf(3, 'RUNNING', id));
  }
  let reads = 0;
  const runs = await readExternalHelperRuns(dir, {
    alive: () => true,
    readFile: async (file) => {
      reads += 1;
      const { readFile } = await import('node:fs/promises');
      return readFile(file, 'utf8');
    },
  });
  assert.equal(runs.length, EXTERNAL_HELPER_MAX_FILES);
  assert.equal(reads, EXTERNAL_HELPER_MAX_FILES);
});

test('more finished files than the bound do not hide a live run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-helpers-newest-'));
  const earlier = new Date(Date.now() - 60 * 60 * 1000);
  for (let i = 0; i < EXTERNAL_HELPER_MAX_FILES + 5; i += 1) {
    const file = join(dir, `a${String(i).padStart(2, '0')}.json`);
    writeFileSync(file, fileOf(3, 'COMPLETED', 'finished'));
    utimesSync(file, earlier, earlier);
  }
  writeFileSync(join(dir, 'z-live.json'), fileOf(3, 'RUNNING', 'live'));
  const runs = await readExternalHelperRuns(dir, { alive: () => true });
  assert.deepEqual(runs.map((run) => run.name), ['live']);
});

test('the missions list gains only the display fields, and a filtered page gains nothing', () => {
  const run: ExternalHelperRun = { taskId: 'live', name: 'alpha-widget', state: 'RUNNING', started_at: 1_700_000_000_000 };
  assert.equal(attachExternalHelpers({ status: 'running', agent: null, project: null, taskId: undefined, archived: 'hide' }), true);
  assert.equal(attachExternalHelpers({ status: 'running', agent: 'Jarvis', project: null, taskId: undefined, archived: 'hide' }), false);
  assert.equal(attachExternalHelpers({ status: 'completed', agent: null, project: null, taskId: undefined, archived: 'hide' }), false);
  assert.equal(attachExternalHelpers({ status: 'running', agent: null, project: null, taskId: undefined, archived: 'only' }), false);

  const merged = mergeExternalHelperMissions(
    [{ id: 'm1', agent_name: 'coder', source_channel: 'task', helpers: [] }],
    [run],
    'Jarvis',
  );
  assert.equal(merged.length, 2);
  const added = merged[1] as { source_channel?: string; helpers?: Record<string, unknown>[] };
  assert.equal(added.source_channel, 'wake');
  assert.deepEqual(Object.keys(added.helpers?.[0] ?? {}).sort(), ['description', 'started_at', 'subagent_type', 'task_id']);
  assert.equal(added.helpers?.[0]?.description, 'alpha-widget');
  assert.equal(added.helpers?.[0]?.subagent_type, 'RUNNING');
  assert.equal(JSON.stringify(added).includes(LEAK), false);
  assert.equal(JSON.stringify(added).includes('token'), false);

  const ontoWake = mergeExternalHelperMissions(
    [{ id: 'wake-1', agent_name: 'Jarvis', source_channel: 'wake', helpers: [] }],
    [run],
    'Jarvis',
  );
  assert.equal(ontoWake.length, 1);
  assert.equal(ontoWake[0]?.helpers?.length, 1);

  assert.equal(mergeExternalHelperMissions([{ id: 'm1' }], [], 'Jarvis').length, 1);
});

test('a folder read that never returns does not hold the caller', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-helpers-hang-'));
  const started = Date.now();
  const runs = await readExternalHelperRunsBounded(dir, 40, {
    readdir: () => new Promise(() => {}),
  });
  assert.deepEqual(runs, []);
  assert.ok(Date.now() - started < 1_000);
});
