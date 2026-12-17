/**
 * Own-scratch leftovers list: only what path_delete would accept.
 * `npm test -- --test-concurrency=2 src/own-scratch-list.test.ts`
 */
import './test-home.js';
import '../tests/helpers/all-backends.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-own-scratch-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });

const { dbApi } = await import('./db.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const {
  listOwnScratchLeftovers, leftoversDetail, formatLeftoverBytes, RECENT_MAX_MS,
} = await import('./own-scratch-list.js');
const { buildProtectionContext } = await import('./general-path-delete.js');
const {
  saveLeftoversNotice, readLeftoversNotice, dismissLeftoversNotice, clearLeftoversNotice,
} = await import('./own-scratch-leftovers-store.js');
const { OWN_SCRATCH_NAMES, nodeDisk } = await import('./path-delete-rules.js');

const GENERAL = 'Jarvis';
upsertAgent({
  name: GENERAL, system_prompt: 'the General',
  config: { backend: 'grok', model: 'grok-4.6', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' },
});
upsertAgent({
  name: 'p.coder', system_prompt: 'a worker',
  config: { backend: 'grok', model: 'grok-4.6', skills: [], mcp_servers: [], memory_scope: 'NONE' },
});
setMainAgentName(GENERAL);

function scratchTree(label: string): string {
  const cwd = join(ROOT, label);
  for (const name of OWN_SCRATCH_NAMES) mkdirSync(join(cwd, name), { recursive: true });
  mkdirSync(join(cwd, 'cache', 'tmp'), { recursive: true });
  mkdirSync(join(cwd, 'memory'), { recursive: true });
  return cwd;
}

function oldTouch(path: string): void {
  const old = (Date.now() - RECENT_MAX_MS - 60_000) / 1000;
  utimesSync(path, old, old);
}

/** Real buildProtectionContext, but home/AppData of this machine must not refuse the temp tree. */
function ctxFor(cwd: string) {
  const real = buildProtectionContext({ ownWorkDir: cwd });
  return {
    ...real,
    env: {},
    home: join(ROOT, 'users', 'pat'),
    timonHome: join(ROOT, 'home'),
    installDirs: [] as string[],
    configured: [] as string[],
  };
}

function listFor(cwd: string) {
  return listOwnScratchLeftovers({}, {
    context: () => ctxFor(cwd),
    resolveWorkDir: () => cwd,
  });
}

test('runtime folder, link, nested repository and running mission never listed', () => {
  const cwd = scratchTree(`cwd-${randomUUID().slice(0, 6)}`);
  const receipts = join(cwd, 'cache', 'receipts');
  mkdirSync(receipts);
  writeFileSync(join(receipts, 'a.pdf'), 'x');
  oldTouch(receipts);
  mkdirSync(join(cwd, 'cache', 'npm'));
  mkdirSync(join(cwd, 'cache', 'ms-playwright'));
  const repo = join(cwd, 'cache', 'repoish');
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(repo, 'f.txt'), 'x');
  oldTouch(repo);
  const link = join(cwd, 'cache', 'alink');
  try { symlinkSync(receipts, link, process.platform === 'win32' ? 'junction' : undefined); } catch { /* links may be refused */ }
  const busy = join(ROOT, `busy-${randomUUID().slice(0, 6)}`);
  mkdirSync(busy, { recursive: true });
  writeFileSync(join(busy, 'x'), 'x');

  const helper = randomUUID();
  dbApi.createMission(helper, 'p.coder', 'helper');
  dbApi.setMissionCwdOverride(helper, busy);

  // Include the busy mission folder in workDirs of the injected context.
  const list = listOwnScratchLeftovers({}, {
    context: () => ({ ...ctxFor(cwd), workDirs: [busy] }),
    resolveWorkDir: () => cwd,
  });
  const names = list.entries.map((e) => e.name);
  assert.ok(names.includes('receipts'), `offerable leftover appears; got ${names.join(',')}`);
  assert.ok(!names.includes('npm'), 'npm runtime never listed');
  assert.ok(!names.includes('ms-playwright'), 'playwright runtime never listed');
  assert.ok(!names.includes('repoish'), 'git repository never listed');
  assert.ok(!names.includes('alink'), 'link never listed');
  assert.ok(!list.entries.some((e) => e.path === busy || e.path.startsWith(busy + '\\') || e.path.startsWith(busy + '/')),
    'running mission folder never listed');
});

test('cache/tmp is a container: children listed, never the folder itself', () => {
  const cwd = scratchTree(`tmpc-${randomUUID().slice(0, 6)}`);
  const child = join(cwd, 'cache', 'tmp', 'old-job');
  mkdirSync(child);
  writeFileSync(join(child, 'a.bin'), 'data');
  oldTouch(child);
  const list = listFor(cwd);
  assert.ok(list.entries.some((e) => e.name === 'old-job'), `got ${list.entries.map((e) => e.name).join(',')}`);
  assert.ok(!list.entries.some((e) => e.path === join(cwd, 'cache', 'tmp')), 'cache/tmp itself never offered');
  assert.equal(list.entries.find((e) => e.name === 'old-job')?.under, 'cache/tmp');
});

test('recent versus forgotten by mtime', () => {
  const cwd = scratchTree(`age-${randomUUID().slice(0, 6)}`);
  const oldDir = join(cwd, 'scratch', 'old');
  const newDir = join(cwd, 'scratch', 'new');
  mkdirSync(oldDir);
  mkdirSync(newDir);
  writeFileSync(join(oldDir, 'a'), 'o');
  writeFileSync(join(newDir, 'a'), 'n');
  oldTouch(oldDir);
  const list = listFor(cwd);
  assert.equal(list.entries.find((e) => e.name === 'old')?.age, 'forgotten');
  assert.equal(list.entries.find((e) => e.name === 'new')?.age, 'recent');
  assert.ok(list.forgottenCount >= 1);
  assert.ok(list.recentCount >= 1);
  assert.match(leftoversDetail(list), /leftover/);
});

test('evening ownWorkDir uses the same protection (Wrong: evening loosens the rules)', () => {
  const cwd = scratchTree(`eve-${randomUUID().slice(0, 6)}`);
  mkdirSync(join(cwd, 'cache', 'npm'));
  const leftover = join(cwd, 'tmp', 'x');
  mkdirSync(leftover);
  writeFileSync(join(leftover, 'f'), '1');
  oldTouch(leftover);
  const evening = ctxFor(cwd);
  assert.ok(evening.ownScratchDirs && evening.ownScratchDirs.length >= 1);
  const list = listOwnScratchLeftovers({}, {
    context: () => evening,
    resolveWorkDir: () => cwd,
  });
  assert.ok(list.entries.some((e) => e.name === 'x'));
  assert.ok(!list.entries.some((e) => e.name === 'npm'));
});

test('notice store: save forgotten, dismiss, clear when empty', () => {
  clearLeftoversNotice();
  const cwd = scratchTree(`store-${randomUUID().slice(0, 6)}`);
  const leftover = join(cwd, 'cache', 'keep');
  mkdirSync(leftover);
  writeFileSync(join(leftover, 'a'), '1');
  oldTouch(leftover);
  const list = listFor(cwd);
  assert.ok(list.forgottenCount >= 1);
  saveLeftoversNotice(list);
  const notice = readLeftoversNotice();
  assert.ok(notice);
  assert.equal(notice!.dismissed, false);
  assert.equal(dismissLeftoversNotice(), true);
  assert.equal(readLeftoversNotice()?.dismissed, true);
  saveLeftoversNotice(list);
  assert.equal(readLeftoversNotice()?.dismissed, true, 'the same leftovers do not come back the next evening');
  const added = { ...list.forgotten[0]!, path: join(cwd, 'cache', 'new-one'), name: 'new-one' };
  saveLeftoversNotice({ ...list, forgotten: [...list.forgotten, added], forgottenCount: list.forgottenCount + 1 });
  assert.equal(readLeftoversNotice()?.dismissed, false, 'a new leftover shows the line again');
  saveLeftoversNotice({ ...list, forgotten: [], forgottenCount: 0, forgottenBytes: 0, entries: list.entries });
  assert.equal(readLeftoversNotice(), null);
});

test('list does not delete anything', () => {
  const cwd = scratchTree(`keep-${randomUUID().slice(0, 6)}`);
  const leftover = join(cwd, 'scratch', 'stay');
  mkdirSync(leftover);
  writeFileSync(join(leftover, 'a'), '1');
  oldTouch(leftover);
  listFor(cwd);
  assert.ok(existsSync(join(leftover, 'a')));
});

test('slow disk: cache and cache/tmp both appear; unmeasured marked; one slow does not hide others', () => {
  const cwd = scratchTree(`slow-${randomUUID().slice(0, 6)}`);
  for (const name of ['tmp-a', 'tmp-b', 'tmp-c']) {
    const p = join(cwd, 'cache', 'tmp', name);
    mkdirSync(p);
    writeFileSync(join(p, 'f.bin'), 'data');
    oldTouch(p);
  }
  for (const name of ['cache-x', 'cache-y']) {
    const p = join(cwd, 'cache', name);
    mkdirSync(p);
    writeFileSync(join(p, 'f.bin'), 'data');
    oldTouch(p);
  }

  let clock = 1_000_000;
  // Only tmp-a is slow (would have burned the whole old list budget alone); siblings stay fast.
  const slowDisk = {
    lstat: (p: string) => nodeDisk.lstat(p),
    stat: (p: string) => nodeDisk.stat(p),
    realpath: (p: string) => nodeDisk.realpath(p),
    readdir: (p: string) => {
      const norm = p.replace(/\\/g, '/');
      if (norm.endsWith('/tmp-a') || norm.includes('/tmp-a/')) clock += 10_000;
      return nodeDisk.readdir(p);
    },
    now: () => clock,
  };

  const list = listOwnScratchLeftovers({}, {
    context: () => ctxFor(cwd),
    resolveWorkDir: () => cwd,
    disk: slowDisk,
    now: () => clock,
    limits: {
      maxEntries: 100,
      maxMs: 8_000,
      recentMaxMs: RECENT_MAX_MS,
      inspectMaxEntries: 20_000,
      inspectMaxMs: 4_000,
    },
  });
  const names = list.entries.map((e) => e.name);
  assert.ok(names.includes('cache-x'), `cache/ cache-x named; got ${names.join(',')}`);
  assert.ok(names.includes('cache-y'), `cache/ cache-y named; got ${names.join(',')}`);
  assert.ok(names.includes('tmp-a'), `cache/tmp tmp-a named; got ${names.join(',')}`);
  assert.ok(names.includes('tmp-b'), `cache/tmp tmp-b named; got ${names.join(',')}`);
  assert.ok(names.includes('tmp-c'), `cache/tmp tmp-c named; got ${names.join(',')}`);
  const slowEntry = list.entries.find((e) => e.name === 'tmp-a');
  assert.ok(slowEntry && slowEntry.sizeMeasured === false, 'slow entry kept with size unmeasured');
  assert.equal(slowEntry!.bytes, 0, 'unmeasured entry does not pretend a byte size');
  const measuredSum = list.forgotten.reduce((s, e) => s + (e.sizeMeasured ? e.bytes : 0), 0);
  assert.equal(list.forgottenBytes, measuredSum, 'forgottenBytes sums measured sizes only');
});

test('undecided protection is not offered and is counted when time runs out', () => {
  const cwd = scratchTree(`und-${randomUUID().slice(0, 6)}`);
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) {
    const p = join(cwd, 'scratch', name);
    mkdirSync(p);
    writeFileSync(join(p, 'f'), 'x');
    oldTouch(p);
  }
  let clock = 1_000_000;
  // Every leftover inspect overshoots hard; after 2× list budget the rest stay undecided.
  const slowDisk = {
    lstat: (p: string) => nodeDisk.lstat(p),
    stat: (p: string) => nodeDisk.stat(p),
    realpath: (p: string) => nodeDisk.realpath(p),
    readdir: (p: string) => {
      const base = p.split(/[/\\]/).pop() ?? '';
      if (base !== 'scratch' && base !== 'cache' && base !== 'tmp') clock += 10_000;
      return nodeDisk.readdir(p);
    },
    now: () => clock,
  };
  const list = listOwnScratchLeftovers({}, {
    context: () => ctxFor(cwd),
    resolveWorkDir: () => cwd,
    disk: slowDisk,
    now: () => clock,
    limits: {
      maxEntries: 100,
      maxMs: 5_000,
      recentMaxMs: RECENT_MAX_MS,
      inspectMaxEntries: 20_000,
      inspectMaxMs: 4_000,
    },
  });
  assert.ok(list.undecidedCount >= 1, `expected undecided; got undecided=${list.undecidedCount} names=${list.entries.map((e) => e.name).join(',')}`);
  assert.equal(list.entries.length + list.undecidedCount, 6);
  assert.equal(list.truncated, true);
});

test('size text matches the app formatBytes (SI 1 000 000)', () => {
  assert.equal(formatLeftoverBytes(1_234_000), '1.2 MB');
  const detail = leftoversDetail({
    workDir: null,
    listedAt: Date.now(),
    entries: [],
    forgotten: [{
      path: 'x', name: 'x', kind: 'directory', files: 1, dirs: 0, bytes: 1_234_000,
      sizeMeasured: true, empty: false, mtimeMs: 0, age: 'forgotten', under: 'cache',
    }],
    forgottenCount: 1,
    forgottenBytes: 1_234_000,
    recentCount: 0,
    truncated: false,
    undecidedCount: 0,
  });
  assert.match(detail, /1\.2 MB/);
  assert.doesNotMatch(detail, /MiB/);
});
