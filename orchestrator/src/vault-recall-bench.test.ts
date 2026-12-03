/**
 * Recall yardstick for the vault search. Metrics are checked with a fake
 * search. The fixture run records today's searchVault, so a later ranking
 * change has a number it must beat.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-vault-recall-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_DENIED_BACKENDS = '';

await import('../tests/helpers/paid-license.js');
const {
  formatRecallReport,
  loadRecallCases,
  runRecallBench,
} = await import('./vault-recall-bench.js');
const { createVaultRetriever } = await import('./vault-retriever.js');
const { vaultIndexFile } = await import('./vault-index.js');
const { VAULT_SKIP_DIRS } = await import('./vault-root.js');
const { searchVault } = await import('./vault.js');

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures', 'vault-recall');

/**
 * Measured on the synthetic fixture with searchVault.
 * baseline 2026-12-02: cases 20, hit@1 0.650, hit@5 0.750, MRR 0.708 (one abstention case)
 * The floor is that hit@5 rounded down to 0.05. The next ranking pass must raise it.
 */
const HIT_AT_5_FLOOR = 0.75;

/**
 * Measured for both scan and index on this fixture: hit@1 0.938, hit@5 0.938,
 * MRR 0.943. Each floor is that value rounded down to 0.05, which stays at or
 * above the section 5 minimums (0.80 / 0.90 / 0.85). Index hit@10 is the
 * decision rule, so that floor stays 0.90.
 */
const VARIANT_HIT_AT_1_FLOOR = 0.9;
const VARIANT_HIT_AT_5_FLOOR = 0.9;
const VARIANT_MRR_FLOOR = 0.9;
const INDEX_HIT_AT_10_FLOOR = 0.9;

type Variant = 'legacy' | 'scan' | 'index';
type RecallReport = ReturnType<typeof runRecallBench>;

const variantReports = new Map<Variant, Promise<RecallReport>>();

function fixtureCases(): ReturnType<typeof loadRecallCases> {
  return loadRecallCases(join(FIXTURE, 'cases.json'));
}

/** One retriever per variant, warmed before the timed searches. */
function variantReport(variant: Variant): Promise<RecallReport> {
  const existing = variantReports.get(variant);
  if (existing) return existing;
  const created = measureVariant(variant);
  variantReports.set(variant, created);
  return created;
}

async function measureVariant(variant: Variant): Promise<RecallReport> {
  const home = process.env.TIMON_HOME;
  if (!home) throw new Error('TIMON_HOME is not set');
  const cases = fixtureCases();
  const retriever = createVaultRetriever(FIXTURE, {
    variant: () => variant,
    // Same injection as the retriever tests: trust is not read from front matter.
    loadTrust: () => () => 'person',
    legacy: searchVault,
    indexFile: vaultIndexFile(join(home, 'vault', variant), FIXTURE),
    skipDirs: VAULT_SKIP_DIRS,
  });
  try {
    // The index build is not a search. Warm it so mean ms is the query time.
    await retriever.warm();
    const report = runRecallBench(FIXTURE, cases, (_root, query, opts) => (
      retriever.search(query, { limit: opts?.limit })
    ));
    if (retriever.status().degraded) throw new Error(`${variant} search degraded`);
    // Counts and timings only: miss lines would repeat the query and the paths.
    console.log(`variant ${variant}\n${formatRecallReport(report, { misses: false })}`);
    console.log(`miss ids: ${missIds(report)}`);
    return report;
  } finally {
    retriever.close();
  }
}

function missIds(report: RecallReport): string {
  return report.misses.map((miss) => miss.id).join(', ') || '(none)';
}

function fakeSearch(map: Record<string, string[]>) {
  return (_root: string, query: string, _opts?: { limit?: number }) => ({
    hits: (map[query] ?? []).map((path) => ({ path })),
  });
}

test('recall metrics use the top 10 and mean the reciprocal rank', () => {
  const limits: number[] = [];
  const search = (root: string, query: string, opts?: { limit?: number }) => {
    assert.equal(root, 'vault');
    limits.push(opts?.limit ?? 0);
    return fakeSearch({
      first: ['a.md', 'b.md'],
      fifth: ['a.md', 'c.md', 'd.md', 'e.md', 'b.md'],
      sixth: ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'z.md'],
      tenth: ['1.md', '2.md', '3.md', '4.md', '5.md', '6.md', '7.md', '8.md', '9.md', 'z.md', 'extra.md'],
      past: ['1.md', '2.md', '3.md', '4.md', '5.md', '6.md', '7.md', '8.md', '9.md', '10.md', 'z.md'],
      either: ['x.md', 'b.md'],
      none: [],
    })(root, query, opts);
  };
  const report = runRecallBench('vault', [
    { id: 'first', query: 'first', expect: ['a.md'] },
    { id: 'fifth', query: 'fifth', expect: ['b.md'] },
    { id: 'sixth', query: 'sixth', expect: ['z.md'] },
    { id: 'tenth', query: 'tenth', expect: ['z.md'] },
    { id: 'past', query: 'past', expect: ['z.md'] },
    { id: 'either', query: 'either', expect: ['a.md', 'b.md'] },
    { id: 'none', query: 'none', expect: ['missing.md'] },
  ], search);
  assert.deepEqual(limits, [10, 10, 10, 10, 10, 10, 10]);
  assert.equal(report.cases, 7);
  assert.equal(report.hitAt1, 1 / 7);
  // first (rank 0) and either (rank 1) sit inside the first three. fifth is rank 4.
  assert.equal(report.hitAt3, 2 / 7);
  assert.equal(report.hitAt5, 3 / 7);
  // past is the 11th hit, so it is outside the top 10, the same as a total miss.
  assert.equal(report.hitAt10, 5 / 7);
  const mrr = (1 + 1 / 5 + 1 / 6 + 1 / 10 + 0 + 1 / 2 + 0) / 7;
  assert.ok(Math.abs(report.mrr - mrr) < 1e-12);
  assert.deepEqual(report.byGroup, {});
  assert.equal(report.correctEmpty, 0);
  assert.ok(report.meanMs >= 0);
  assert.deepEqual(report.misses.map((m) => m.id), ['past', 'none']);
  assert.equal(report.misses[0]!.got.length, 10);
  assert.equal(report.misses[0]!.got.includes('z.md'), false);
  assert.deepEqual(report.misses[1]!.got, []);
  const text = formatRecallReport(report);
  assert.match(text, /hit@1: 0\.143/);
  assert.match(text, /hit@3: 0\.286/);
  assert.match(text, /hit@10: 0\.714/);
  assert.match(text, /groups: 0/);
  assert.match(text, /misses: 2/);
  assert.match(text, /- none \| none \| \(none\)/);
  assert.equal(formatRecallReport(report, { misses: false }).includes('- none |'), false);
});

test('an abstention case (empty expect) scores only when the search finds nothing', () => {
  const silent = runRecallBench('vault', [{ id: 'abstain', query: 'unknown', expect: [] }], () => ({ hits: [] }));
  assert.equal(silent.hitAt1, 1);
  assert.equal(silent.hitAt3, 1);
  assert.equal(silent.hitAt10, 1);
  assert.equal(silent.correctEmpty, 1);
  assert.equal(silent.misses.length, 0);
  const noisy = runRecallBench('vault', [{ id: 'abstain', query: 'unknown', expect: [] }], () => ({ hits: [{ path: 'a.md' }] }));
  assert.equal(noisy.hitAt1, 0);
  assert.equal(noisy.correctEmpty, 0);
  assert.deepEqual(noisy.misses.map((m) => m.id), ['abstain']);
});

test('an empty case list scores zero', () => {
  const report = runRecallBench('vault', [], () => ({ hits: [{ path: 'a.md' }] }));
  assert.deepEqual(report, {
    cases: 0,
    hitAt1: 0,
    hitAt3: 0,
    hitAt5: 0,
    hitAt10: 0,
    mrr: 0,
    byGroup: {},
    correctEmpty: 0,
    meanMs: 0,
    misses: [],
  });
  assert.match(formatRecallReport(report), /cases: 0/);
});

test('groups are scored on their own cases', () => {
  const search = (_root: string, query: string) => {
    if (query === 'quiet') return { hits: [] };
    if (query === 'third') return { hits: [{ path: 'x.md' }, { path: 'y.md' }, { path: 'z.md' }] };
    return { hits: [{ path: 'a.md' }] };
  };
  const report = runRecallBench('vault', [
    { id: 'top', query: 'top', expect: ['a.md'], group: 'exact' },
    { id: 'third', query: 'third', expect: ['z.md'], group: 'exact' },
    { id: 'quiet', query: 'quiet', expect: [], group: 'finds-nothing' },
    { id: 'noisy', query: 'noisy', expect: [], group: 'finds-nothing' },
  ], search);
  assert.equal(report.hitAt1, 2 / 4);
  assert.equal(report.hitAt3, 3 / 4);
  assert.equal(report.correctEmpty, 1 / 2);
  assert.deepEqual(report.misses.map((m) => m.id), ['noisy']);
  assert.equal(report.byGroup.exact?.count, 2);
  assert.equal(report.byGroup.exact?.hitAt1, 1 / 2);
  assert.equal(report.byGroup.exact?.hitAt5, 1);
  assert.equal(report.byGroup.exact?.hitAt10, 1);
  assert.ok(Math.abs((report.byGroup.exact?.mrr ?? 0) - (1 + 1 / 3) / 2) < 1e-12);
  assert.equal(report.byGroup['finds-nothing']?.count, 1 + 1);
  assert.equal(report.byGroup['finds-nothing']?.hitAt1, 1 / 2);
  const text = formatRecallReport(report);
  assert.match(text, /correct empty: 0\.500/);
  assert.match(text, /- exact: count 2, hit@1 0\.500, hit@5 1\.000, hit@10 1\.000, MRR 0\.667/);
});

test('loadRecallCases reads a valid file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-recall-cases-'));
  const file = join(dir, 'cases.json');
  writeFileSync(file, JSON.stringify([
    { id: 'one', query: 'alpha', expect: ['Notes/Alpha.md'], note: 'exact title' },
  ]));
  assert.deepEqual(loadRecallCases(file), [
    { id: 'one', query: 'alpha', expect: ['Notes/Alpha.md'], note: 'exact title' },
  ]);
  writeFileSync(file, JSON.stringify([
    { id: 'one', query: 'alpha', expect: ['Notes/Alpha.md'], note: 'exact title', group: 'exact' },
  ]));
  assert.deepEqual(loadRecallCases(file), [
    { id: 'one', query: 'alpha', expect: ['Notes/Alpha.md'], note: 'exact title', group: 'exact' },
  ]);
});

test('loadRecallCases rejects a missing file, broken JSON and a bad case', () => {
  const missing = join(tmpdir(), 'timon-recall-missing-cases.json');
  assert.throws(() => loadRecallCases(missing), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /cannot read/);
    assert.match(err.message, /ENOENT/);
    return true;
  });

  const dir = mkdtempSync(join(tmpdir(), 'timon-recall-bad-'));
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, '{');
  assert.throws(() => loadRecallCases(broken), /not valid JSON/);

  const bad = join(dir, 'bad.json');
  writeFileSync(bad, JSON.stringify([
    { id: 'one', query: 'alpha', expect: ['Notes/Alpha.md'] },
    { id: 'one', query: 'beta', expect: ['Notes/Beta.md'] },
  ]));
  assert.throws(() => loadRecallCases(bad), /duplicate id one/);

  writeFileSync(bad, JSON.stringify([{ id: 'abs', query: 'alpha', expect: ['/etc/passwd.md'] }]));
  assert.throws(() => loadRecallCases(bad), /vault-relative/);

  writeFileSync(bad, JSON.stringify([{ id: 'two', expect: ['Notes/A.md'] }]));
  assert.throws(() => loadRecallCases(bad), /not a valid case list/);

  writeFileSync(bad, JSON.stringify([{ id: 'extra', query: 'alpha', expect: ['Notes/A.md'], extra: true }]));
  assert.throws(() => loadRecallCases(bad), /not a valid case list/);

  writeFileSync(bad, JSON.stringify([{ id: 'blank', query: 'alpha', expect: ['Notes/A.md'], group: ' ' }]));
  assert.throws(() => loadRecallCases(bad), /not a valid case list/);
  rmSync(dir, { recursive: true, force: true });
});

test('baseline 2026-12-02: fixture vault recall with searchVault', () => {
  const cases = loadRecallCases(join(FIXTURE, 'cases.json'));
  // Slice 6b added language-mix and rephrasing cases. Slice 6f added six typo cases.
  // Slice 6f-2 added five link cases and ten notes. The floor below is still the 2026-12-02 hit@5.
  assert.ok(cases.length >= 38 && cases.length <= 44, `expected about 38 cases, got ${cases.length}`);
  const notes = mdFiles(FIXTURE);
  assert.ok(notes.length >= 56 && notes.length <= 64, `expected about 58 notes, got ${notes.length}`);
  for (const item of cases) {
    for (const rel of item.expect) {
      assert.equal(existsSync(join(FIXTURE, ...rel.split('/'))), true, `${item.id} expects ${rel}`);
    }
  }
  const report = runRecallBench(FIXTURE, cases);
  console.log(formatRecallReport(report));
  assert.equal(report.cases, cases.length);
  assert.ok(report.hitAt1 >= 0 && report.hitAt1 <= 1);
  assert.ok(report.hitAt5 >= HIT_AT_5_FLOOR, `hit@5 ${report.hitAt5} is below the baseline floor ${HIT_AT_5_FLOOR}`);
  assert.ok(report.mrr >= 0 && report.mrr <= 1);
});

test('variant index meets the rule of section 3', async () => {
  const cases = fixtureCases();
  const count = (group: string) => cases.filter((item) => item.group === group).length;
  assert.ok(count('language-mix') >= 5, `language-mix has ${count('language-mix')} cases`);
  assert.ok(count('rephrasing') >= 5, `rephrasing has ${count('rephrasing')} cases`);
  assert.ok(count('typo') >= 6, `typo has ${count('typo')} cases`);
  assert.ok(count('link') >= 5, `link has ${count('link')} cases`);
  assert.ok(cases.every((item) => typeof item.group === 'string' && item.group.length > 0));

  const index = await variantReport('index');
  const legacy = await variantReport('legacy');
  const scan = await variantReport('scan');
  assert.equal(index.byGroup.typo?.hitAt10, 1, `typo misses: ${missIds(index)}`);
  // Scan never rewrites a word. The callback named legacy here is searchVault, the
  // default index, so it answers the typo cases the same way the index variant does.
  assert.equal(scan.byGroup.typo?.hitAt10, 0, `scan answered a typo: ${missIds(scan)}`);
  assert.equal(legacy.byGroup.typo?.hitAt10, 1, `default search missed a typo: ${missIds(legacy)}`);
  // The expected note does not contain the query. Only a link from or to the
  // matching note can surface it. Scan does not follow links.
  assert.equal(index.byGroup.link?.hitAt10, 1, `link misses: ${missIds(index)}`);
  assert.equal(legacy.byGroup.link?.hitAt10, 1, `default search missed a link: ${missIds(legacy)}`);
  assert.equal(scan.byGroup.link?.hitAt10, 0, `scan followed a link: ${missIds(scan)}`);
  assert.ok(
    index.hitAt10 >= INDEX_HIT_AT_10_FLOOR,
    `index hit@10 ${index.hitAt10} is below ${INDEX_HIT_AT_10_FLOOR}; misses: ${missIds(index)}`,
  );
  for (const [name, stats] of Object.entries(index.byGroup)) {
    const base = legacy.byGroup[name];
    assert.ok(base, `legacy has no group ${name}`);
    assert.ok(stats.hitAt10 >= base.hitAt10 - 1e-12, `group ${name} hit@10 ${stats.hitAt10} < legacy ${base.hitAt10}`);
    assert.ok(stats.hitAt5 >= base.hitAt5 - 1e-12, `group ${name} hit@5 ${stats.hitAt5} < legacy ${base.hitAt5}`);
    assert.ok(stats.hitAt1 >= base.hitAt1 - 1e-12, `group ${name} hit@1 ${stats.hitAt1} < legacy ${base.hitAt1}`);
    assert.ok(stats.mrr >= base.mrr - 1e-12, `group ${name} mrr ${stats.mrr} < legacy ${base.mrr}`);
  }
  for (const name of Object.keys(legacy.byGroup)) {
    assert.ok(index.byGroup[name], `index has no group ${name}`);
  }
});

test('variants scan and index beat the #175 baseline', async () => {
  for (const variant of ['scan', 'index'] as const) {
    const report = await variantReport(variant);
    // Typo cases and link cases are newer than the floor. Scan leaves both
    // unanswered on purpose, so the old floor skips those two groups.
    const older = withoutGroups(report, ['typo', 'link']);
    assert.ok(
      older.hitAt5 >= VARIANT_HIT_AT_5_FLOOR,
      `${variant} hit@5 ${older.hitAt5} is below ${VARIANT_HIT_AT_5_FLOOR}; misses: ${missIds(report)}`,
    );
    assert.ok(
      older.hitAt1 >= VARIANT_HIT_AT_1_FLOOR,
      `${variant} hit@1 ${older.hitAt1} is below ${VARIANT_HIT_AT_1_FLOOR}; misses: ${missIds(report)}`,
    );
    assert.ok(
      older.mrr >= VARIANT_MRR_FLOOR,
      `${variant} mrr ${older.mrr} is below ${VARIANT_MRR_FLOOR}; misses: ${missIds(report)}`,
    );
  }
});

test('finds-nothing stays empty in every variant', async () => {
  const quiet = fixtureCases().filter((item) => item.expect.length === 0);
  assert.ok(quiet.length >= 1);
  for (const variant of ['legacy', 'scan', 'index'] as const) {
    const report = await variantReport(variant);
    assert.equal(report.correctEmpty, 1, `${variant} correct empty ${report.correctEmpty}; misses: ${missIds(report)}`);
    for (const item of quiet) {
      assert.equal(
        report.misses.some((miss) => miss.id === item.id),
        false,
        `${variant} returned a hit for ${item.id}`,
      );
    }
  }
});

/** Weighted score of every group except the named ones. Those are not part of the old floor. */
function withoutGroups(report: RecallReport, names: readonly string[]): { hitAt1: number; hitAt5: number; mrr: number } {
  const skip = new Set(names);
  let count = 0;
  let hitAt1 = 0;
  let hitAt5 = 0;
  let mrr = 0;
  for (const [group, stats] of Object.entries(report.byGroup)) {
    if (skip.has(group)) continue;
    count += stats.count;
    hitAt1 += stats.hitAt1 * stats.count;
    hitAt5 += stats.hitAt5 * stats.count;
    mrr += stats.mrr * stats.count;
  }
  if (count === 0) return { hitAt1: 0, hitAt5: 0, mrr: 0 };
  return { hitAt1: hitAt1 / count, hitAt5: hitAt5 / count, mrr: mrr / count };
}

function mdFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...mdFiles(path));
    else if (entry.name.endsWith('.md')) out.push(path);
  }
  return out;
}
