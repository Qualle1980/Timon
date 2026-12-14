/**
 * The Brain view's graph is built once in the background after the daemon starts
 * (`warmVaultGraph`), so its first open reads the cached graph instead of walking every note
 * while the daemon serves other requests (07/12/2026: ECONNRESET in the app server).
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setSetting } from './settings.js';
import { getVaultGraph, inSkippedFolder, warmVaultGraph } from './vault-graph.js';

test('warming builds the graph once and the first open gets the cached one (wrong: the first open walks the vault again)', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-graph-warm-'));
  try {
    writeFileSync(join(vault, 'a.md'), '# A\nSee [[b]].\n');
    writeFileSync(join(vault, 'b.md'), '# B\n');
    setSetting('TIMON_BRAIN_VAULT', vault);

    assert.equal(await warmVaultGraph(), 2);
    const first = await getVaultGraph();
    assert.equal(first.stats.noteCount, 2);
    assert.equal(first.stats.linkCount, 1);
    assert.equal(await getVaultGraph(), first, 'the same cached graph, no second walk');
  } finally {
    // Clearing the vault closes the graph's folder watcher, which would keep the test alive.
    setSetting('TIMON_BRAIN_VAULT', '');
    await getVaultGraph();
    rmSync(vault, { recursive: true, force: true });
  }
});

test('without a vault warming does nothing and says so with 0 (wrong: it throws at daemon start)', async () => {
  setSetting('TIMON_BRAIN_VAULT', '');
  assert.equal(await warmVaultGraph(), 0);
});

test('copy folders stay out of the graph and the walk lets the daemon answer meanwhile (wrong: backups make the daemon freeze for minutes)', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-graph-skip-'));
  try {
    writeFileSync(join(vault, 'real.md'), '# Real\n');
    for (const dir of ['backups', '_searchable', '.obsidian', join('projects', 'Backups')]) {
      mkdirSync(join(vault, dir), { recursive: true });
      writeFileSync(join(vault, dir, 'copy.md'), '# Copy\n');
    }
    // Enough notes for several slices: a timer set before the walk must fire before it ends.
    for (let i = 0; i < 120; i++) writeFileSync(join(vault, `n${i}.md`), `# N${i}\n[[real]]\n`);
    setSetting('TIMON_BRAIN_VAULT', vault);

    let tickedDuringWalk = false;
    let walkDone = false;
    setImmediate(() => { if (!walkDone) tickedDuringWalk = true; });
    const graph = await getVaultGraph();
    walkDone = true;
    assert.equal(graph.stats.noteCount, 121);
    assert.ok(graph.nodes.every((node) => !/copy$/.test(node.id)), 'no note from a copy folder');
    assert.equal(tickedDuringWalk, true, 'the event loop ran while the graph was built');
  } finally {
    setSetting('TIMON_BRAIN_VAULT', '');
    await getVaultGraph();
    rmSync(vault, { recursive: true, force: true });
  }
});

test('a path in a copy folder is recognised at any depth, a note beside it is not', () => {
  assert.equal(inSkippedFolder(join('backups', '2026', 'a.md')), true);
  assert.equal(inSkippedFolder(join('projects', 'Backups', 'a.md')), true);
  assert.equal(inSkippedFolder(join('projects', 'a.md')), false);
  assert.equal(inSkippedFolder('backups.md'), false);
});
