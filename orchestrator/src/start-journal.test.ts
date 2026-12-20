/** The daemon's record of its starts: what it writes, what it reads back, and that it can never stop a start. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compactJournal, daemonRuns, JOURNAL_KEEP_DAYS, parseJournal, readJournal, recordAlive, recordEnd, recordRefusedStart, recordStall,
  recordStart, startJournalFile, type JournalEntry,
} from './start-journal.js';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-starts-'));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const home = (): string => join(ROOT, `home-${n += 1}`);
const T = new Date(2026, 0, 10, 12).getTime();
const DAY = 86_400_000;

test('a run is read back with its end; a run without one has no code', async () => {
  const h = home();
  recordStart(h, { now: T, pid: 1, uptimeSec: 60 });
  recordAlive(h, T + 10, 1);
  recordStall(h, 2500.4, T + 20, 1);
  recordEnd(h, 0, T + 30, 1);
  recordRefusedStart(h, T + 31, 9);
  recordStart(h, { now: T + 40, pid: 2, uptimeSec: 100 });
  const runs = daemonRuns(await readJournal(h));
  assert.deepEqual(runs.map((r) => [r.pid, r.start, r.last, r.code]), [[1, T, T + 30, 0], [2, T + 40, T + 40, null]]);
  assert.equal(runs[0]!.boot, T - 60_000);
});

test('no file is an empty record, a file that cannot be read is an error, a torn line is left out', async () => {
  assert.deepEqual(await readJournal(home()), []);
  const h = home();
  mkdirSync(startJournalFile(h), { recursive: true });
  await assert.rejects(readJournal(h));
  assert.deepEqual(parseJournal('{"e":"alive","t":5,"pid":1}\n{"e":"ali\n7\nnull\n{"e":"stall","t":1,"pid":1}\n').length, 1);
});

test('a record that cannot be written throws nothing', () => {
  const h = home();
  writeFileSync(h, 'a file where the folder should be');
  recordStart(h);
  recordAlive(h);
  recordEnd(h, 1);
  recordRefusedStart(h);
});

test('compacting keeps two weeks, the last sign of life per run and day, the longest stall of a day, and the running run', () => {
  const old = T - (JOURNAL_KEEP_DAYS + 5) * DAY;
  const entries: JournalEntry[] = [
    { e: 'start', t: old - DAY, pid: 1, boot: 0 }, { e: 'end', t: old - 1, pid: 1, code: 0 },
    { e: 'start', t: old, pid: 2, boot: 0 }, { e: 'alive', t: old + 1, pid: 2 },
    { e: 'alive', t: T - 10, pid: 2 }, { e: 'stall', t: T - 9, pid: 2, ms: 3000 }, { e: 'stall', t: T - 8, pid: 2, ms: 9000 },
    { e: 'stall', t: T - 7, pid: 2, ms: 4000 }, { e: 'alive', t: T - 5, pid: 2 },
    ...Array.from({ length: 300 }, (_, i): JournalEntry => ({ e: 'refused', t: T + i, pid: 100 + i })),
  ];
  const kept = compactJournal(entries, T + 400);
  assert.deepEqual(kept.filter((x) => x.e !== 'refused'), [entries[2], entries[6], entries[8]]);
  assert.equal(kept.filter((x) => x.e === 'refused').length, 200);
  assert.equal(daemonRuns(kept).length, 1, 'the run that still goes on did not vanish');
});

test('a large file is compacted at the next start', async () => {
  const h = home();
  mkdirSync(dirname(startJournalFile(h)), { recursive: true });
  writeFileSync(startJournalFile(h), Array.from({ length: 500 }, (_, i) => `${JSON.stringify({ e: 'alive', t: T + i, pid: 1 })}\n`).join(''));
  recordStart(h, { now: T + 1000, pid: 2, uptimeSec: 1, compactAbove: 100 });
  assert.equal((await readJournal(h)).length, 2);
});

test('the boot import writes a start and an end, and boot.ts records only once the home is held', { timeout: 60_000 }, async () => {
  const h = home();
  mkdirSync(h, { recursive: true });
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/start-journal-boot.ts'], {
    cwd: new URL('..', import.meta.url), env: { ...process.env, TIMON_HOME: h }, encoding: 'utf8', timeout: 50_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual((await readJournal(h)).map((x) => x.e), ['start', 'end']);
  const boot = readFileSync(new URL('./boot.ts', import.meta.url), 'utf8');
  const at = boot.indexOf("import './start-journal-boot.js';");
  assert.ok(at > boot.indexOf("import './home-lock-boot.js';") && at < boot.indexOf("import './rejection-boot.js';"));
  const lock = readFileSync(new URL('./home-lock-boot.ts', import.meta.url), 'utf8');
  assert.ok(lock.indexOf('recordRefusedStart(TIMON_HOME)') < lock.indexOf('process.exit(HOME_HELD_EXIT_CODE)'), 'a refused start is recorded before it exits');
});
