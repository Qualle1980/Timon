/**
 * The Brain `/brain` disc is built once in the background after the daemon starts
 * (`warmVaultDisc`), so its first open reads the cache instead of walking every note
 * on the HTTP request. Measured here on a generated vault of a few thousand notes.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setSetting } from './settings.js';
import { getVaultDisc, warmVaultDisc } from './vault-disc.js';

const NOTES = 2500;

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

test('warming builds the disc once and the first open gets the cached one', () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-disc-warm-'));
  try {
    writeFileSync(join(vault, 'a.md'), '# A\nSee [[b]].\n');
    writeFileSync(join(vault, 'b.md'), '# B\n');
    setSetting('TIMON_BRAIN_VAULT', vault);

    assert.equal(warmVaultDisc(), 2);
    const first = getVaultDisc();
    assert.equal(first.stats.nodes, 2);
    assert.equal(getVaultDisc(), first, 'the same cached disc, no second walk');
  } finally {
    setSetting('TIMON_BRAIN_VAULT', '');
    getVaultDisc();
    rmSync(vault, { recursive: true, force: true });
  }
});

test('without a vault warming does nothing and says so with 0', () => {
  setSetting('TIMON_BRAIN_VAULT', '');
  assert.equal(warmVaultDisc(), 0);
});

test('cold disc build is the large cost; a warm cache removes it from the open', () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-disc-bench-'));
  try {
    fillVault(vault, NOTES);
    setSetting('TIMON_BRAIN_VAULT', vault);

    const coldStarted = Date.now();
    const cold = getVaultDisc();
    const coldMs = Date.now() - coldStarted;
    assert.equal(cold.stats.nodes, NOTES);

    const warmStarted = Date.now();
    const warm = getVaultDisc();
    const warmMs = Date.now() - warmStarted;
    assert.equal(warm, cold);

    // Figures printed for the work package report (daemon build only; layout is client-side).
    console.log(`[measure] vault-disc cold=${coldMs}ms warm=${warmMs}ms notes=${NOTES} payloadNodes=${cold.nodes.length} edges=${cold.edges.length}`);
    assert.ok(coldMs >= 100, `cold build should dominate the open (was ${coldMs}ms for ${NOTES} notes)`);
    assert.ok(warmMs < Math.max(50, coldMs / 10), `cached open must drop the walk (cold ${coldMs}ms, warm ${warmMs}ms)`);
  } finally {
    setSetting('TIMON_BRAIN_VAULT', '');
    getVaultDisc();
    rmSync(vault, { recursive: true, force: true });
  }
});
