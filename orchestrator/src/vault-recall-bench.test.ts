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

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures', 'vault-recall');

/**
 * Measured on the synthetic fixture with searchVault.
 * baseline 2026-12-02: cases 20, hit@1 0.650, hit@5 0.750, MRR 0.708 (one abstention case)
 * The floor is that hit@5 rounded down to 0.05. The next ranking pass must raise it.
 */
const HIT_AT_5_FLOOR = 0.75;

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
  assert.equal(report.hitAt5, 3 / 7);
  const mrr = (1 + 1 / 5 + 1 / 6 + 1 / 10 + 0 + 1 / 2 + 0) / 7;
  assert.ok(Math.abs(report.mrr - mrr) < 1e-12);
  assert.deepEqual(report.misses.map((m) => m.id), ['past', 'none']);
  assert.equal(report.misses[0]!.got.length, 10);
  assert.equal(report.misses[0]!.got.includes('z.md'), false);
  assert.deepEqual(report.misses[1]!.got, []);
  const text = formatRecallReport(report);
  assert.match(text, /hit@1: 0\.143/);
  assert.match(text, /misses: 2/);
  assert.match(text, /- none \| none \| \(none\)/);
});

test('an abstention case (empty expect) scores only when the search finds nothing', () => {
  const silent = runRecallBench('vault', [{ id: 'abstain', query: 'unknown', expect: [] }], () => ({ hits: [] }));
  assert.equal(silent.hitAt1, 1);
  assert.equal(silent.misses.length, 0);
  const noisy = runRecallBench('vault', [{ id: 'abstain', query: 'unknown', expect: [] }], () => ({ hits: [{ path: 'a.md' }] }));
  assert.equal(noisy.hitAt1, 0);
  assert.deepEqual(noisy.misses.map((m) => m.id), ['abstain']);
});

test('an empty case list scores zero', () => {
  const report = runRecallBench('vault', [], () => ({ hits: [{ path: 'a.md' }] }));
  assert.deepEqual(report, { cases: 0, hitAt1: 0, hitAt5: 0, mrr: 0, misses: [] });
  assert.match(formatRecallReport(report), /cases: 0/);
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
  rmSync(dir, { recursive: true, force: true });
});

test('baseline 2026-12-02: fixture vault recall with searchVault', () => {
  const cases = loadRecallCases(join(FIXTURE, 'cases.json'));
  assert.ok(cases.length >= 18 && cases.length <= 20, `expected 18 to 20 cases, got ${cases.length}`);
  const notes = mdFiles(FIXTURE);
  assert.ok(notes.length >= 28 && notes.length <= 36, `expected about 30 notes, got ${notes.length}`);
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

function mdFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...mdFiles(path));
    else if (entry.name.endsWith('.md')) out.push(path);
  }
  return out;
}
