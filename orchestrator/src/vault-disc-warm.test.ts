/**
 * The Brain `/brain` disc is built once in the background after the daemon starts
 * (`warmVaultDisc`), cooperatively like the cockpit graph, so the daemon's event loop
 * keeps answering while thousands of notes are walked.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setSetting } from './settings.js';
import {
  buildVaultDiscSync,
  DISC_FOLLOW_UP_GAP_MS,
  getVaultDisc,
  vaultDiscBuildsStarted,
  warmVaultDisc,
} from './vault-disc.js';

const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const NOTES = 2500;
/** Large enough that a blocking sync walk would miss several 20 ms ticks. */
const LOOP_NOTES = 2000;

function fillVault(vault: string, n: number): void {
  const folder = join(vault, 'notes');
  mkdirSync(folder, { recursive: true });
  for (let i = 0; i < n; i++) {
    const links = i > 0
      ? `See [[note-${i - 1}]] and [[note-${Math.max(0, i - 10)}]].`
      : 'Start.';
    writeFileSync(
      join(folder, `note-${i}.md`),
      `---\ntags: [bench]\n---\n# Note ${i}\n\n${links}\n\n${'word '.repeat(40)}`,
    );
  }
}

function discShape(disc: Awaited<ReturnType<typeof getVaultDisc>>) {
  return {
    vault: disc.vault,
    nodes: disc.nodes,
    edges: disc.edges,
    stats: { ...disc.stats, dates: { ...disc.stats.dates } },
  };
}

test('warming builds the disc once and the first open gets the cached one', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-disc-warm-'));
  try {
    writeFileSync(join(vault, 'a.md'), '# A\nSee [[b]].\n');
    writeFileSync(join(vault, 'b.md'), '# B\n');
    setSetting('TIMON_BRAIN_VAULT', vault);

    assert.equal(await warmVaultDisc(), 2);
    const first = await getVaultDisc();
    assert.equal(first.stats.nodes, 2);
    assert.equal(await getVaultDisc(), first, 'the same cached disc, no second walk');
  } finally {
    setSetting('TIMON_BRAIN_VAULT', '');
    await getVaultDisc();
    rmSync(vault, { recursive: true, force: true });
  }
});

test('without a vault warming does nothing and says so with 0', async () => {
  setSetting('TIMON_BRAIN_VAULT', '');
  assert.equal(await warmVaultDisc(), 0);
});

test('cold disc build is the large cost; a warm cache removes it from the open', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-disc-bench-'));
  try {
    fillVault(vault, NOTES);
    setSetting('TIMON_BRAIN_VAULT', vault);

    const coldStarted = Date.now();
    const cold = await getVaultDisc();
    const coldMs = Date.now() - coldStarted;
    assert.equal(cold.stats.nodes, NOTES);

    const warmStarted = Date.now();
    const warm = await getVaultDisc();
    const warmMs = Date.now() - warmStarted;
    assert.equal(warm, cold);

    // Figures printed for the work package report (daemon build only; layout is client-side).
    console.log(`[measure] vault-disc cold=${coldMs}ms warm=${warmMs}ms notes=${NOTES} payloadNodes=${cold.nodes.length} edges=${cold.edges.length}`);
    assert.ok(coldMs >= 100, `cold build should dominate the open (was ${coldMs}ms for ${NOTES} notes)`);
    assert.ok(warmMs < Math.max(50, coldMs / 10), `cached open must drop the walk (cold ${coldMs}ms, warm ${warmMs}ms)`);
  } finally {
    setSetting('TIMON_BRAIN_VAULT', '');
    await getVaultDisc();
    rmSync(vault, { recursive: true, force: true });
  }
});

/** One cold cooperative build of a fresh vault, compared with a blocking walk of the same notes. */
async function measureCooperativeBuild(): Promise<{ longestGap: number; bound: number; syncMs: number }> {
  const vault = mkdtempSync(join(tmpdir(), 'timon-disc-coop-'));
  try {
    fillVault(vault, LOOP_NOTES);
    setSetting('TIMON_BRAIN_VAULT', vault);

    const syncStarted = Date.now();
    const syncDisc = buildVaultDiscSync();
    const syncMs = Date.now() - syncStarted;
    assert.equal(syncDisc.stats.nodes, LOOP_NOTES);

    const gaps: number[] = [];
    let last = Date.now();
    let walkDone = false;
    const timer = setInterval(() => {
      const now = Date.now();
      gaps.push(now - last);
      last = now;
    }, 20);

    const asyncStarted = Date.now();
    const asyncDisc = await getVaultDisc();
    const asyncMs = Date.now() - asyncStarted;
    walkDone = true;
    clearInterval(timer);

    assert.equal(walkDone, true);
    assert.equal(asyncDisc.stats.nodes, LOOP_NOTES);
    assert.deepEqual(discShape(asyncDisc), discShape(syncDisc), 'async disc matches synchronous build');

    const longestGap = gaps.length === 0 ? asyncMs : Math.max(...gaps);
    console.log(
      `[measure] vault-disc-coop sync=${syncMs}ms async=${asyncMs}ms notes=${LOOP_NOTES} `
      + `timerTicks=${gaps.length} longestGapMs=${longestGap}`,
    );
    assert.ok(gaps.length >= 3, `a 20ms timer must keep firing during the walk (ticks=${gaps.length}, longest=${longestGap}ms)`);
    // A sync walk stalls for the whole build (~syncMs). Cooperative must stay well below that.
    // On a fast machine half the walk is close to the 20 ms timer's own jitter, so the bound never drops below 60 ms.
    return { longestGap, bound: Math.max(syncMs / 2, 60), syncMs };
  } finally {
    setSetting('TIMON_BRAIN_VAULT', '');
    await getVaultDisc();
    rmSync(vault, { recursive: true, force: true });
  }
}

test('cooperative build matches the synchronous disc and keeps a 20ms timer firing', async () => {
  // A busy machine can pause the process for a few ms at any moment, so one slow gap proves nothing. A walk that
  // really blocks does so every time: it fails when none of three builds, each on a fresh vault, stays below the bound.
  const misses: string[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const { longestGap, bound, syncMs } = await measureCooperativeBuild();
    if (longestGap < bound) return;
    misses.push(`${longestGap}ms (sync walk ${syncMs}ms)`);
  }
  assert.fail(`longest gap must be far below a blocking sync walk in one of three builds: ${misses.join(', ')}`);
});

test('two callers share one build (wrong: each cold open starts its own walk)', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-disc-share-'));
  try {
    writeFileSync(join(vault, 'a.md'), '# A\n');
    writeFileSync(join(vault, 'b.md'), '# B\n');
    setSetting('TIMON_BRAIN_VAULT', vault);

    const [left, right] = await Promise.all([getVaultDisc(), getVaultDisc()]);
    assert.equal(left, right, 'one shared walk for concurrent cold callers');
    assert.equal(left.stats.nodes, 2);
  } finally {
    setSetting('TIMON_BRAIN_VAULT', '');
    await getVaultDisc();
    rmSync(vault, { recursive: true, force: true });
  }
});

test('a note edited during the build shows its new tags on a later read (no further vault change)', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-disc-edit-mid-'));
  try {
    // Enough notes that the cooperative walk is still running when we edit.
    fillVault(vault, 600);
    const target = join(vault, 'notes', 'note-0.md');
    writeFileSync(target, '---\ntags: [before-edit]\n---\n# Note 0\n\nshort\n');
    setSetting('TIMON_BRAIN_VAULT', vault);

    const pending = getVaultDisc();
    await delay(20);
    writeFileSync(
      target,
      '---\ntags: [after-edit-unique]\n---\n# Note 0\n\n' + `${'word '.repeat(80)}\n`,
    );
    await pending;

    // No further vault writes: the stamp check marks dirty; wait out the gap then await the follow-up.
    await delay(DISC_FOLLOW_UP_GAP_MS + 100);
    await warmVaultDisc();
    const later = await getVaultDisc();
    const node = later.nodes.find((n) => n.id === 'notes/note-0.md');
    assert.ok(node, 'note-0 stays on the disc');
    assert.ok(
      node.tags.includes('after-edit-unique'),
      `expected after-edit-unique tags, got ${JSON.stringify(node.tags)}`,
    );
  } finally {
    setSetting('TIMON_BRAIN_VAULT', '');
    await getVaultDisc();
    rmSync(vault, { recursive: true, force: true });
  }
});

test('a remove plus an add during the build is picked up (same file count would look clean)', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-disc-swap-mid-'));
  try {
    fillVault(vault, 600);
    writeFileSync(join(vault, 'notes', 'note-0.md'), '---\ntags: [keep-count]\n---\n# Note 0\n');
    setSetting('TIMON_BRAIN_VAULT', vault);

    const pending = getVaultDisc();
    await delay(20);
    unlinkSync(join(vault, 'notes', 'note-0.md'));
    writeFileSync(
      join(vault, 'notes', 'note-swap-new.md'),
      '---\ntags: [swap-added]\n---\n# Swap new\n',
    );
    await pending;

    await delay(DISC_FOLLOW_UP_GAP_MS + 100);
    await warmVaultDisc();
    const later = await getVaultDisc();
    const ids = new Set(later.nodes.map((n) => n.id));
    assert.equal(ids.has('notes/note-0.md'), false, 'removed note must leave the disc');
    assert.equal(ids.has('notes/note-swap-new.md'), true, 'added note must appear');
    const added = later.nodes.find((n) => n.id === 'notes/note-swap-new.md');
    assert.ok(added?.tags.includes('swap-added'));
  } finally {
    setSetting('TIMON_BRAIN_VAULT', '');
    await getVaultDisc();
    rmSync(vault, { recursive: true, force: true });
  }
});

test('constant edits during a walk do not start builds back to back', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-disc-throttle-'));
  try {
    fillVault(vault, 500);
    const target = join(vault, 'notes', 'note-0.md');
    writeFileSync(target, '---\ntags: [v0]\n---\n# Note 0\n');
    setSetting('TIMON_BRAIN_VAULT', vault);

    const before = vaultDiscBuildsStarted();
    const pending = getVaultDisc();
    // Edit while the watcher is closed for the walk (open recursive watch + writes abort libuv on Windows).
    let n = 1;
    const chatter = setInterval(() => {
      writeFileSync(target, `---\ntags: [v${n++}]\n---\n# Note 0\nedit ${n}\n`);
    }, 30);
    await delay(250);
    clearInterval(chatter);
    await pending;
    const afterFirst = vaultDiscBuildsStarted();
    assert.equal(afterFirst, before + 1, 'the cold open starts exactly one walk');

    await delay(Math.floor(DISC_FOLLOW_UP_GAP_MS / 2));
    assert.equal(
      vaultDiscBuildsStarted(),
      afterFirst,
      'the stamp mismatch must not start another walk before the gap',
    );

    await delay(Math.ceil(DISC_FOLLOW_UP_GAP_MS / 2) + 500);
    assert.equal(
      vaultDiscBuildsStarted(),
      afterFirst + 1,
      'exactly one automatic follow-up after the gap',
    );
  } finally {
    setSetting('TIMON_BRAIN_VAULT', '');
    await getVaultDisc();
    rmSync(vault, { recursive: true, force: true });
  }
});
