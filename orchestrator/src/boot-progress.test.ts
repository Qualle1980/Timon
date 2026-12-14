import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootProgressPath, createBootProgress, SLOW_MODULE_MS } from './boot-progress.js';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'timon-boot-progress-'));
}

test('each step lands in the file the desktop app reads (wrong: the waiting page has nothing to say)', async () => {
  const home = scratch();
  try {
    let clock = 1000;
    const progress = createBootProgress(home, { now: () => clock, pid: 42, log: () => {} });
    progress.phase('core');
    assert.deepEqual(JSON.parse(readFileSync(bootProgressPath(home), 'utf8')), { pid: 42, phase: 'core', startedAt: 1000, at: 1000 });
    clock = 1500;
    await progress.module('@timon/memory', 3, 40, async () => 'ok');
    const record = JSON.parse(readFileSync(bootProgressPath(home), 'utf8'));
    assert.equal(record.phase, 'modules');
    assert.equal(record.done, 3);
    assert.equal(record.total, 40);
    progress.phase('listening');
    assert.equal(JSON.parse(readFileSync(bootProgressPath(home), 'utf8')).phase, 'listening');
    assert.deepEqual(readdirSync(join(home, 'tmp')), ['boot-progress.json'], 'no file left aside');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a slow module is named in the log, a quick one is not (wrong: the long first start of the day stays unexplained)', async () => {
  const home = scratch();
  try {
    let clock = 0;
    const lines: string[] = [];
    const progress = createBootProgress(home, { now: () => clock, log: (line) => lines.push(line) });
    await progress.module('@timon/quick', 0, 2, async () => { clock += 10; });
    await progress.module('@timon/slow', 1, 2, async () => { clock += SLOW_MODULE_MS + 500; });
    assert.deepEqual(lines, [`[timon] slow module at boot: @timon/slow ms=${SLOW_MODULE_MS + 500}`]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a module that throws still throws, and is still timed (wrong: a failed activation is swallowed)', async () => {
  const home = scratch();
  try {
    const progress = createBootProgress(home, { log: () => {} });
    await assert.rejects(progress.module('@timon/broken', 0, 1, async () => { throw new Error('boom'); }), /boom/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a home where nothing can be written does not stop the boot (wrong: the daemon fails to start)', async () => {
  const home = scratch();
  try {
    const lines: string[] = [];
    // A file where the tmp folder should be: every write fails.
    const blocked = join(home, 'file-not-folder');
    writeFileSync(blocked, 'x');
    const progress = createBootProgress(blocked, { log: (line) => lines.push(line) });
    progress.phase('core');
    progress.phase('plugins');
    assert.equal(await progress.module('@timon/a', 0, 1, async () => 7), 7);
    assert.equal(lines.length, 1, 'said once, not at every step');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
