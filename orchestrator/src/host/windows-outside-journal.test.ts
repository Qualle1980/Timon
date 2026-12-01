/**
 * S4: the daemon's own journal of out-of-job sightings (`host/windows-outside-journal.ts`).
 * A temporary folder stands in for `TIMON_HOME\winfence`; no broker, no account.
 *
 * Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOutsideJournal } from './windows-outside-journal.js';

const STATUS = 'status state=out_of_job running=0 known=1 write-guard=off\r\n';
const outside = (image: string, pid = 4242): string =>
  `${STATUS}outside at=2026-11-30T12:00:05Z pid=${pid} created=2026-11-30T12:00:01Z parent=812 session=0 image=${image}\r\n`;

const freshDir = (): string => join(mkdtempSync(join(tmpdir(), 'winfence-journal-')), 'winfence');
const logLines = (dir: string): string[] =>
  existsSync(join(dir, 'out-of-job.log')) ? readFileSync(join(dir, 'out-of-job.log'), 'utf8').split('\n').filter(Boolean) : [];

test('a sighting is written once, a new one appends (wrong: every probe refresh repeats the line, or a new sighting is lost)', () => {
  const dir = freshDir();
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const journal = createOutsideJournal({ dir, now: () => clock });
  journal.note('w1', outside('C:\\Windows\\System32\\conhost.exe'));
  let lines = logLines(dir);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^2026-12-01T10:00:00\.000Z slot=w1 outside at=2026-11-30T12:00:05Z pid=4242 .*image=C:\\Windows\\System32\\conhost\.exe$/);
  clock += 30_000;
  journal.note('w1', outside('C:\\Windows\\System32\\conhost.exe'));
  assert.equal(logLines(dir).length, 1, 'the same sighting is not written twice');
  journal.note('w1', outside('C:\\Tools\\evil.exe', 99));
  lines = logLines(dir);
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /slot=w1 .*pid=99 .*image=C:\\Tools\\evil\.exe$/);
  // A probe that names no process still locks the slot.
  journal.note('w2', STATUS);
  assert.match(logLines(dir)[2]!, /slot=w2 outside unknown$/);
  assert.equal(journal.locked('w2')?.line, 'outside unknown');
});

test('the lock survives a new daemon and goes only by unlock (wrong: a restart, or a broker answering ready, forgets the lock)', () => {
  const dir = freshDir();
  const journal = createOutsideJournal({ dir, now: () => Date.parse('2026-12-01T10:00:00Z') });
  assert.equal(journal.locked('w1'), null);
  journal.note('w1', outside('C:\\x\\a.exe'));
  const lock = journal.locked('w1');
  assert.equal(lock?.since, '2026-12-01T10:00:00.000Z');
  assert.match(lock?.line ?? '', /image=C:\\x\\a\.exe$/);
  const again = createOutsideJournal({ dir });
  assert.deepEqual(again.locked('w1'), lock, 'persisted in the locks file');
  assert.equal(again.locked('w2'), null);
  assert.equal(again.unlock('w1'), true);
  assert.equal(again.locked('w1'), null);
  assert.equal(journal.locked('w1'), null, 'the first instance sees the unlock another process made');
  assert.match(logLines(dir).at(-1)!, /slot=w1 unlocked by the operator$/);
  assert.equal(again.unlock('w1'), false);
  assert.equal(logLines(dir).length, 2, 'unlocking a free slot writes nothing');
});

test('the line is printable ASCII and cut at 400 (wrong: the slot account writes control characters or a megabyte into the daemon\'s journal)', () => {
  const dir = freshDir();
  const journal = createOutsideJournal({ dir });
  journal.note('w1', outside(`C:\\x\\\u001b[31m\u00e9\u0007${'y'.repeat(600)}.exe`));
  const line = journal.locked('w1')?.line ?? '';
  assert.equal(line.length, 400);
  assert.match(line, /^[\x20-\x7e]+$/);
  assert.match(line, /image=C:\\x\\\?\[31m\?\?y/);
  const logged = logLines(dir)[0]!;
  assert.match(logged, /^[\x20-\x7e]+$/);
});

test('a corrupt locks file reads as no lock and never throws (wrong: a broken file breaks every probe)', () => {
  const dir = freshDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'out-of-job-locks.json'), '{ not json');
  const journal = createOutsideJournal({ dir });
  assert.equal(journal.locked('w1'), null);
  journal.note('w1', outside('C:\\x\\a.exe'));
  assert.notEqual(journal.locked('w1'), null, 'the next sighting writes the file again');
  writeFileSync(join(dir, 'out-of-job-locks.json'), JSON.stringify({ w1: 'oops', w2: { since: 1 } }));
  assert.equal(createOutsideJournal({ dir }).locked('w1'), null);
  assert.equal(createOutsideJournal({ dir }).locked('w2'), null);
});

test('the log keeps its last half megabyte once it passes one (wrong: the journal grows without bound)', () => {
  const dir = freshDir();
  mkdirSync(dir, { recursive: true });
  const old = `${'2026-01-01T00:00:00.000Z slot=w1 outside unknown old '.padEnd(99, 'x')}\n`;
  writeFileSync(join(dir, 'out-of-job.log'), old.repeat(11_000));
  createOutsideJournal({ dir }).note('w1', outside('C:\\x\\a.exe'));
  const text = readFileSync(join(dir, 'out-of-job.log'), 'utf8');
  assert.ok(text.length <= 512 * 1024 + 600);
  assert.ok(text.startsWith('2026-01-01T00:00:00.000Z slot=w1'), 'cut at a line boundary');
  assert.match(text.trimEnd().split('\n').at(-1)!, /image=C:\\x\\a\.exe$/);
});
