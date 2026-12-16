/**
 * `grepai`: how a watcher is told running where there is no /proc (#230).
 * The lookup is checked on fixed answers, the same on every platform.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-grepai-'));
const { unitWatcherLookup, watcherUnit } = await import('./grepai.js');
type Confirmations = Map<string, { pid: number; at: number }>;

/** Unit pids as the host would read them from its pid files. */
const unitPids = (pids: Record<string, number>) => (unit: string): number | null => pids[unit] ?? null;
/** Each test its own memory of confirmed pids, and a clock it controls. */
const fixture = (start = 1_000) => {
  let t = start;
  return { cache: new Map() as Confirmations, now: () => t, advance: (ms: number) => { t += ms; } };
};

test('a live unit pid that is still a grepai process is the running watcher', () => {
  const lookup = unitWatcherLookup(unitPids({ [watcherUnit('alpha')]: 4242 }), (pid) => pid === 4242, fixture());
  assert.equal(lookup('alpha', 'C:/work/alpha'), 4242);
});

test('a project without a live unit pid has no watcher, and the OS is not asked', () => {
  let asked = 0;
  const lookup = unitWatcherLookup(unitPids({}), () => { asked++; return true; }, fixture());
  assert.equal(lookup('alpha', 'C:/work/alpha'), null);
  assert.equal(asked, 0);
});

test('a recycled pid that is no longer grepai is not a watcher', () => {
  const lookup = unitWatcherLookup(unitPids({ [watcherUnit('alpha')]: 4242 }), () => false, fixture());
  assert.equal(lookup('alpha', 'C:/work/alpha'), null);
});

test('an unreadable process list trusts the live unit pid rather than starting a duplicate', () => {
  const lookup = unitWatcherLookup(unitPids({ [watcherUnit('alpha')]: 4242 }), () => null, fixture());
  assert.equal(lookup('alpha', 'C:/work/alpha'), 4242);
});

test('a confirmed pid is not checked again by the next passes, until the confirmation expires', () => {
  const f = fixture();
  let asked = 0;
  const isWatcher = () => { asked++; return true; };
  const pids = unitPids({ [watcherUnit('alpha')]: 4242 });
  const opts = { cache: f.cache, now: f.now, ttlMs: 60_000 };

  assert.equal(unitWatcherLookup(pids, isWatcher, opts)('alpha', 'a'), 4242);
  f.advance(8_000);
  assert.equal(unitWatcherLookup(pids, isWatcher, opts)('alpha', 'a'), 4242);
  assert.equal(asked, 1);

  f.advance(60_000);
  assert.equal(unitWatcherLookup(pids, isWatcher, opts)('alpha', 'a'), 4242);
  assert.equal(asked, 2);
});

test('a different pid in the pid file is checked again', () => {
  const f = fixture();
  const asked: number[] = [];
  const isWatcher = (pid: number) => { asked.push(pid); return pid === 4242; };
  const opts = { cache: f.cache, now: f.now };

  assert.equal(unitWatcherLookup(unitPids({ [watcherUnit('alpha')]: 4242 }), isWatcher, opts)('alpha', 'a'), 4242);
  assert.equal(unitWatcherLookup(unitPids({ [watcherUnit('alpha')]: 7 }), isWatcher, opts)('alpha', 'a'), null);
  assert.deepEqual(asked, [4242, 7]);
  assert.equal(f.cache.has(watcherUnit('alpha')), false);
});

test('a unit whose pid died forgets its confirmation', () => {
  const f = fixture();
  const opts = { cache: f.cache, now: f.now };
  unitWatcherLookup(unitPids({ [watcherUnit('alpha')]: 4242 }), () => true, opts)('alpha', 'a');
  assert.equal(f.cache.has(watcherUnit('alpha')), true);
  assert.equal(unitWatcherLookup(unitPids({}), () => true, opts)('alpha', 'a'), null);
  assert.equal(f.cache.has(watcherUnit('alpha')), false);
});

test('a fresh lookup asks the OS even for a confirmed pid', () => {
  const f = fixture();
  let answer = true;
  const pids = unitPids({ [watcherUnit('alpha')]: 4242 });
  unitWatcherLookup(pids, () => answer, { cache: f.cache, now: f.now })('alpha', 'a');
  answer = false;
  assert.equal(unitWatcherLookup(pids, () => answer, { cache: f.cache, now: f.now })('alpha', 'a'), 4242);
  assert.equal(unitWatcherLookup(pids, () => answer, { cache: f.cache, now: f.now, fresh: true })('alpha', 'a'), null);
});
