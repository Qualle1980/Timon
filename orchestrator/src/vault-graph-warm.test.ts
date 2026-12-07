/**
 * The Brain view's graph is built once in the background after the daemon starts
 * (`warmVaultGraph`), so its first open reads the cached graph instead of walking every note
 * while the daemon serves other requests (07/12/2026: ECONNRESET in the app server).
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setSetting } from './settings.js';
import { getVaultGraph, warmVaultGraph } from './vault-graph.js';

test('warming builds the graph once and the first open gets the cached one (wrong: the first open walks the vault again)', () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-graph-warm-'));
  try {
    writeFileSync(join(vault, 'a.md'), '# A\nSee [[b]].\n');
    writeFileSync(join(vault, 'b.md'), '# B\n');
    setSetting('TIMON_BRAIN_VAULT', vault);

    assert.equal(warmVaultGraph(), 2);
    const first = getVaultGraph();
    assert.equal(first.stats.noteCount, 2);
    assert.equal(first.stats.linkCount, 1);
    assert.equal(getVaultGraph(), first, 'the same cached graph, no second walk');
  } finally {
    // Clearing the vault closes the graph's folder watcher, which would keep the test alive.
    setSetting('TIMON_BRAIN_VAULT', '');
    getVaultGraph();
    rmSync(vault, { recursive: true, force: true });
  }
});

test('without a vault warming does nothing and says so with 0 (wrong: it throws at daemon start)', () => {
  setSetting('TIMON_BRAIN_VAULT', '');
  assert.equal(warmVaultGraph(), 0);
});
