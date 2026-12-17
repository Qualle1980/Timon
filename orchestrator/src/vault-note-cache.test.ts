/**
 * Persistent note-extract cache for graph and disc: identity with a full read,
 * no content re-read of unchanged notes, and safe fallbacks on a bad cache file.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setSetting } from './settings.js';
import {
  clearNoteCacheFile,
  loadGraphNoteCache,
  noteCacheFilePath,
  NOTE_CACHE_FORMAT,
  resetVaultNoteReadCount,
  setVaultNoteTextReader,
  vaultNoteReadCount,
} from './vault-note-cache.js';
import {
  dropVaultGraphMemory,
  getVaultGraph,
  type VaultGraph,
} from './vault-graph.js';
import {
  dropVaultDiscMemory,
  getVaultDisc,
  type VaultDiscData,
} from './vault-disc.js';

function withVault<T>(fn: (vault: string) => Promise<T>): Promise<T> {
  const vault = mkdtempSync(join(tmpdir(), 'timon-note-cache-'));
  return (async () => {
    try {
      setSetting('TIMON_BRAIN_VAULT', vault);
      clearNoteCacheFile();
      dropVaultGraphMemory();
      dropVaultDiscMemory();
      resetVaultNoteReadCount();
      setVaultNoteTextReader(null);
      return await fn(vault);
    } finally {
      setVaultNoteTextReader(null);
      setSetting('TIMON_BRAIN_VAULT', '');
      dropVaultGraphMemory();
      dropVaultDiscMemory();
      await getVaultGraph();
      await getVaultDisc();
      clearNoteCacheFile();
      rmSync(vault, { recursive: true, force: true });
    }
  })();
}

function seedBasic(vault: string): void {
  writeFileSync(join(vault, 'alpha.md'), '---\ntitle: Alpha\ntags: [a]\n---\nSee [[beta]].\n');
  writeFileSync(join(vault, 'beta.md'), '---\ntitle: Beta\ntags: [b]\n---\nBack to [[alpha]].\n');
  mkdirSync(join(vault, 'wiki'), { recursive: true });
  writeFileSync(join(vault, 'wiki', 'gamma.md'), '# Gamma\n[[alpha]]\n');
}

function graphShape(g: VaultGraph) {
  return {
    nodes: g.nodes
      .map((n) => ({
        id: n.id,
        title: n.title,
        folder: n.folder,
        tags: [...n.tags].sort(),
        degree: n.degree,
        mtime: n.mtime,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    links: g.links
      .map((l) => ({ source: l.source, target: l.target }))
      .sort((a, b) => `${a.source}->${a.target}`.localeCompare(`${b.source}->${b.target}`)),
    noteCount: g.stats.noteCount,
    linkCount: g.stats.linkCount,
  };
}

function discShape(d: VaultDiscData) {
  return {
    vault: d.vault,
    nodes: d.nodes
      .map((n) => ({
        id: n.id,
        label: n.label,
        folder: n.folder,
        dirs: n.dirs,
        sub: n.sub,
        type: n.type,
        tags: [...n.tags].sort(),
        created: n.created,
        touched: n.touched,
        words: n.words,
        deg: n.deg,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    edges: d.edges
      .map((e) => ({ s: e.s, t: e.t, w: e.w }))
      .sort((a, b) => a.s - b.s || a.t - b.t || a.w - b.w),
    stats: {
      files: d.stats.files,
      nodes: d.stats.nodes,
      edges: d.stats.edges,
      unresolved: d.stats.unresolved,
      orphans: d.stats.orphans,
      dates: { ...d.stats.dates },
      templatesExcluded: d.stats.templatesExcluded,
      ghostsIncluded: d.stats.ghostsIncluded,
    },
  };
}

async function graphCached(): Promise<VaultGraph> {
  dropVaultGraphMemory();
  return getVaultGraph();
}

async function graphUncached(): Promise<VaultGraph> {
  clearNoteCacheFile();
  dropVaultGraphMemory();
  return getVaultGraph();
}

async function discCached(): Promise<VaultDiscData> {
  dropVaultDiscMemory();
  return getVaultDisc();
}

async function discUncached(): Promise<VaultDiscData> {
  clearNoteCacheFile();
  dropVaultDiscMemory();
  return getVaultDisc();
}

test('second graph build reads no unchanged note body', async () => {
  await withVault(async (vault) => {
    seedBasic(vault);
    resetVaultNoteReadCount();
    const first = await getVaultGraph();
    const readsFirst = vaultNoteReadCount();
    assert.equal(first.stats.noteCount, 3);
    assert.ok(readsFirst >= 3, `first build should read notes (was ${readsFirst})`);

    dropVaultGraphMemory();
    resetVaultNoteReadCount();
    const second = await getVaultGraph();
    const readsSecond = vaultNoteReadCount();
    assert.equal(second.stats.noteCount, 3);
    assert.equal(readsSecond, 0, `unchanged notes must not be re-read (was ${readsSecond})`);
    assert.deepEqual(graphShape(second), graphShape(first));
  });
});

test('second disc build reads no unchanged note body', async () => {
  await withVault(async (vault) => {
    seedBasic(vault);
    resetVaultNoteReadCount();
    const first = await getVaultDisc();
    const readsFirst = vaultNoteReadCount();
    assert.equal(first.stats.nodes, 3);
    assert.ok(readsFirst >= 3, `first build should read notes (was ${readsFirst})`);

    dropVaultDiscMemory();
    resetVaultNoteReadCount();
    const second = await getVaultDisc();
    const readsSecond = vaultNoteReadCount();
    assert.equal(second.stats.nodes, 3);
    assert.equal(readsSecond, 0, `unchanged notes must not be re-read (was ${readsSecond})`);
    assert.deepEqual(discShape(second), discShape(first));
  });
});

test('cached graph matches a full read after change, add, delete, rename, ambiguity and skipped folder', async () => {
  await withVault(async (vault) => {
    seedBasic(vault);
    // Baseline fills the disk cache.
    assert.deepEqual(graphShape(await graphCached()), graphShape(await graphUncached()));

    // Changed note.
    writeFileSync(join(vault, 'alpha.md'), '---\ntitle: Alpha2\ntags: [a,x]\n---\nSee [[beta]] and [[gamma]].\n');
    {
      const cached = await graphCached();
      const full = await graphUncached();
      assert.deepEqual(graphShape(cached), graphShape(full));
      assert.equal(cached.nodes.find((n) => n.id === 'alpha')?.title, 'Alpha2');
    }

    // New note.
    writeFileSync(join(vault, 'delta.md'), '# Delta\n[[beta]]\n');
    {
      const cached = await graphCached();
      const full = await graphUncached();
      assert.deepEqual(graphShape(cached), graphShape(full));
      assert.equal(cached.stats.noteCount, 4);
    }

    // Deleted note.
    rmSync(join(vault, 'delta.md'));
    {
      const cached = await graphCached();
      const full = await graphUncached();
      assert.deepEqual(graphShape(cached), graphShape(full));
      assert.equal(cached.stats.noteCount, 3);
    }

    // Renamed note (alpha → alpha-renamed).
    renameSync(join(vault, 'alpha.md'), join(vault, 'alpha-renamed.md'));
    {
      const cached = await graphCached();
      const full = await graphUncached();
      assert.deepEqual(graphShape(cached), graphShape(full));
      assert.ok(cached.nodes.some((n) => n.id === 'alpha-renamed'));
      assert.ok(!cached.nodes.some((n) => n.id === 'alpha'));
    }
    // Restore a stable alpha for the ambiguity case.
    writeFileSync(join(vault, 'alpha.md'), '---\ntitle: Alpha\ntags: [a]\n---\nSee [[twin]].\n');
    rmSync(join(vault, 'alpha-renamed.md'));

    // Ambiguous link: one twin in a side folder resolves by basename; a second
    // twin in another folder (neither is alpha's folder) makes [[twin]] unresolvable.
    mkdirSync(join(vault, 'left'), { recursive: true });
    mkdirSync(join(vault, 'right'), { recursive: true });
    writeFileSync(join(vault, 'left', 'twin.md'), '# Twin one\n');
    {
      const one = await graphCached();
      assert.ok(one.links.some((l) => l.source === 'alpha' && basename(l.target) === 'twin'));
    }
    writeFileSync(join(vault, 'right', 'twin.md'), '# Twin two\n');
    {
      const cached = await graphCached();
      const full = await graphUncached();
      assert.deepEqual(graphShape(cached), graphShape(full));
      assert.ok(
        !cached.links.some((l) => l.source === 'alpha' && basename(l.target) === 'twin'),
        'ambiguous [[twin]] must not resolve',
      );
      assert.equal(cached.stats.noteCount, 5); // alpha, beta, wiki/gamma, left/twin, right/twin
    }

    // Skipped folder: not in the graph, cached and full agree.
    mkdirSync(join(vault, 'backups'), { recursive: true });
    writeFileSync(join(vault, 'backups', 'secret.md'), '# Secret\n[[alpha]]\n');
    {
      const cached = await graphCached();
      const full = await graphUncached();
      assert.deepEqual(graphShape(cached), graphShape(full));
      assert.ok(!cached.nodes.some((n) => /secret/.test(n.id)));
    }
  });
});

test('cached disc matches a full read after change, add, delete, rename, ambiguity and skipped folder', async () => {
  await withVault(async (vault) => {
    seedBasic(vault);
    assert.deepEqual(discShape(await discCached()), discShape(await discUncached()));

    writeFileSync(join(vault, 'alpha.md'), '---\ntags: [a, changed]\n---\nSee [[beta]] again.\n');
    {
      const cached = await discCached();
      const full = await discUncached();
      assert.deepEqual(discShape(cached), discShape(full));
      assert.ok(cached.nodes.find((n) => n.id === 'alpha.md')?.tags.includes('changed'));
    }

    writeFileSync(join(vault, 'delta.md'), '# Delta\n[[beta]]\n');
    {
      const cached = await discCached();
      const full = await discUncached();
      assert.deepEqual(discShape(cached), discShape(full));
      assert.equal(cached.stats.nodes, 4);
    }

    rmSync(join(vault, 'delta.md'));
    {
      const cached = await discCached();
      const full = await discUncached();
      assert.deepEqual(discShape(cached), discShape(full));
      assert.equal(cached.stats.nodes, 3);
    }

    renameSync(join(vault, 'beta.md'), join(vault, 'beta-renamed.md'));
    {
      const cached = await discCached();
      const full = await discUncached();
      assert.deepEqual(discShape(cached), discShape(full));
      assert.ok(cached.nodes.some((n) => n.id === 'beta-renamed.md'));
      assert.ok(!cached.nodes.some((n) => n.id === 'beta.md'));
    }
    writeFileSync(join(vault, 'beta.md'), '---\ntitle: Beta\ntags: [b]\n---\nBack.\n');
    rmSync(join(vault, 'beta-renamed.md'));

    // Disc resolves by lowercase key / basename: two "twin" labels make the link ambiguous (-1).
    writeFileSync(join(vault, 'alpha.md'), '---\ntags: [a]\n---\nSee [[twin]].\n');
    writeFileSync(join(vault, 'twin.md'), '# Twin\n');
    const before = await discCached();
    const unresolvedBefore = before.stats.unresolved;
    mkdirSync(join(vault, 'side'), { recursive: true });
    writeFileSync(join(vault, 'side', 'twin.md'), '# Twin side\n');
    {
      const cached = await discCached();
      const full = await discUncached();
      assert.deepEqual(discShape(cached), discShape(full));
      // First twin key wins in byKey; a second file with the same basename does not
      // remove the first mapping — unresolved count stays stable while node count grows.
      assert.equal(cached.stats.nodes, before.stats.nodes + 1);
      assert.ok(cached.stats.unresolved >= unresolvedBefore);
    }

    mkdirSync(join(vault, 'backups'), { recursive: true });
    writeFileSync(join(vault, 'backups', 'skip-me.md'), '# Skip\n');
    {
      const cached = await discCached();
      const full = await discUncached();
      assert.deepEqual(discShape(cached), discShape(full));
      assert.ok(!cached.nodes.some((n) => n.id.includes('skip-me')));
    }
  });
});

test('a missing, truncated, wrong-root or wrong-format cache forces a full read, never an empty graph', async () => {
  await withVault(async (vault) => {
    seedBasic(vault);
    const good = await graphCached();
    assert.equal(good.stats.noteCount, 3);

    clearNoteCacheFile();
    dropVaultGraphMemory();
    resetVaultNoteReadCount();
    const afterMissing = await getVaultGraph();
    assert.equal(afterMissing.stats.noteCount, 3);
    assert.ok(vaultNoteReadCount() >= 3);

    writeFileSync(noteCacheFilePath(), '{');
    dropVaultGraphMemory();
    const afterTruncated = await getVaultGraph();
    assert.equal(afterTruncated.stats.noteCount, 3);

    writeFileSync(
      noteCacheFilePath(),
      `${JSON.stringify({ format: NOTE_CACHE_FORMAT, vaultRoot: join(vault, 'other-root'), graph: {}, disc: {} })}\n`,
    );
    dropVaultGraphMemory();
    const afterWrongRoot = await getVaultGraph();
    assert.equal(afterWrongRoot.stats.noteCount, 3);

    writeFileSync(
      noteCacheFilePath(),
      `${JSON.stringify({ format: NOTE_CACHE_FORMAT + 99, vaultRoot: vault, graph: {}, disc: {} })}\n`,
    );
    dropVaultGraphMemory();
    const afterWrongFormat = await getVaultGraph();
    assert.equal(afterWrongFormat.stats.noteCount, 3);
  });
});

test('an unavailable vault does not overwrite a good cache file', async () => {
  await withVault(async (vault) => {
    seedBasic(vault);
    await getVaultGraph();
    const before = readFileSync(noteCacheFilePath(), 'utf8');
    assert.ok(before.includes('alpha.md'));

    const gone = join(vault, 'removed-vault-root');
    setSetting('TIMON_BRAIN_VAULT', gone);
    dropVaultGraphMemory();
    const empty = await getVaultGraph();
    assert.equal(empty.stats.noteCount, 0);

    // Pointing at a missing folder must leave the previous cache bytes alone.
    assert.equal(readFileSync(noteCacheFilePath(), 'utf8'), before);
    assert.ok(loadGraphNoteCache(vault).size > 0);
  });
});

test('an unreadable note is omitted and not stored as an empty extract', async () => {
  await withVault(async (vault) => {
    seedBasic(vault);
    await getVaultGraph();

    setVaultNoteTextReader(async (abs) => {
      if (abs.endsWith(`${join('wiki', 'gamma.md')}`) || abs.replace(/\\/g, '/').endsWith('wiki/gamma.md')) {
        throw new Error('simulated read failure');
      }
      return readFileSync(abs, 'utf8');
    });

    // Touch gamma so the stamp no longer matches the cache and a read is attempted.
    writeFileSync(join(vault, 'wiki', 'gamma.md'), '# Gamma changed\n[[alpha]]\n');
    dropVaultGraphMemory();
    const graph = await getVaultGraph();
    assert.ok(!graph.nodes.some((n) => n.id.includes('gamma')));
    assert.equal(graph.stats.noteCount, 2);

    const cached = loadGraphNoteCache(vault);
    assert.equal(cached.has('wiki/gamma.md'), false);
  });
});

test('a note changed while the graph is being read is picked up without another edit (Wrong: the closed watcher misses it for good)', async () => {
  await withVault(async (vault) => {
    seedBasic(vault);
    let moved = false;
    setVaultNoteTextReader(async (abs) => {
      const text = readFileSync(abs, 'utf8');
      if (!moved && basename(abs) === 'alpha.md') {
        moved = true;
        writeFileSync(abs, '---\ntitle: Alpha renamed meanwhile\n---\nSee [[beta]].\n');
      }
      return text;
    });
    await getVaultGraph();
    assert.ok(moved);
    const until = Date.now() + 10_000;
    let title = '';
    while (Date.now() < until) {
      title = (await getVaultGraph()).nodes.find((n) => n.id === 'alpha')?.title ?? '';
      if (title === 'Alpha renamed meanwhile') break;
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.equal(title, 'Alpha renamed meanwhile');
  });
});

test('another daily-notes folder changes the type of unchanged notes on the disc (Wrong: the cached type stays)', async () => {
  await withVault(async (vault) => {
    seedBasic(vault);
    const typeOfGamma = (disc: VaultDiscData) => disc.nodes.find((n) => n.label === 'gamma')?.type;
    const before = typeOfGamma(await getVaultDisc());
    assert.notEqual(before, 'daily');
    mkdirSync(join(vault, '.obsidian'), { recursive: true });
    writeFileSync(join(vault, '.obsidian', 'daily-notes.json'), JSON.stringify({ folder: 'wiki' }));
    assert.equal(typeOfGamma(await discCached()), 'daily');
  });
});
