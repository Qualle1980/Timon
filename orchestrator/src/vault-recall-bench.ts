/**
 * Recall yardstick for vault search.
 *
 * The bench does not rank notes. It asks a search for its top 10 and records
 * whether an expected path showed up. A later ranking change is judged by
 * whether these fractions rise. The default search is `searchVault`, so the
 * legacy baseline stays the same measurement. No network and no model.
 */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { searchVault } from './vault.js';

/** Top list the reciprocal rank is allowed to see. */
const TOP = 10;
/** A hit on this 0-based rank still counts for hit@3. */
const HIT_AT_3 = 3;
/** A hit on this 0-based rank still counts for hit@5. */
const HIT_AT_5 = 5;

/**
 * `expect` lists vault-relative paths ('/' separators) that count as a correct answer.
 * An empty list means the vault holds no answer: only "no hit" is correct.
 * `group` is the case family the decision rule compares (optional so older lists still load).
 */
export interface RecallCase {
  id: string;
  query: string;
  expect: string[];
  note?: string;
  group?: string;
}

/** hit@1, hit@5, hit@10 and MRR for one case family. */
export interface RecallGroupScore {
  hitAt1: number;
  hitAt5: number;
  hitAt10: number;
  mrr: number;
  count: number;
}

export interface RecallReport {
  cases: number;
  /** Fraction of cases whose first hit is expected. 0 when there are no cases. */
  hitAt1: number;
  /** Fraction of cases with an expected path inside the first three hits. */
  hitAt3: number;
  /** Fraction of cases with an expected path inside the first five hits. */
  hitAt5: number;
  /** Fraction of cases with an expected path inside the top 10. */
  hitAt10: number;
  /** Mean reciprocal rank of the first expected path inside the top 10. */
  mrr: number;
  /** Same fractions per `group`. Cases without a group are only in the totals. */
  byGroup: Record<string, RecallGroupScore>;
  /**
   * Share of finds-nothing cases (empty `expect`) that returned no hit.
   * 0 when the list has no such case: there is nothing to be right about.
   */
  correctEmpty: number;
  /** Mean duration of one search call, in milliseconds. 0 when there are no cases. */
  meanMs: number;
  /** Cases with no expected path in the top 10. `got` is that top list. */
  misses: { id: string; query: string; got: string[] }[];
}

/** Enough of a search result to score. `searchVault` satisfies it. */
export type RecallSearch = (
  root: string,
  query: string,
  opts?: { limit?: number },
) => { hits: readonly { path: string }[] };

/**
 * A vault-relative note path: `/` separators, no drive, no `..`.
 * Search returns the same shape (`vault.ts` joins with `/`).
 */
function badVaultPath(p: string): boolean {
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\\')) return true;
  if (!p.toLowerCase().endsWith('.md')) return true;
  const parts = p.split('/'); // portability: vault-relative path, compared not opened
  return parts.some((part) => part === '' || part === '.' || part === '..');
}

const RecallCaseSchema = z.object({
  id: z.string().trim().min(1),
  query: z.string().trim().min(1),
  // Empty = abstention: no note answers the query and no hit is the right result.
  expect: z.array(z.string().trim().min(1)),
  note: z.string().optional(),
  group: z.string().trim().min(1).optional(),
}).strict();

const RecallFileSchema = z.array(RecallCaseSchema).superRefine((cases, ctx) => {
  const seen = new Set<string>();
  cases.forEach((item, i) => {
    if (seen.has(item.id)) ctx.addIssue({ code: 'custom', message: `duplicate id ${item.id}`, path: [i, 'id'] });
    seen.add(item.id);
    item.expect.forEach((p, j) => {
      if (badVaultPath(p)) {
        ctx.addIssue({
          code: 'custom',
          message: 'expect a vault-relative .md path with / separators',
          path: [i, 'expect', j],
        });
      }
    });
  });
});

/** Compare paths the way the vault names notes, whatever separator a caller used. */
function vaultRel(p: string): string {
  return p.replaceAll('\\', '/');
}

interface Tally {
  count: number;
  at1: number;
  at3: number;
  at5: number;
  at10: number;
  rr: number;
}

function freshTally(): Tally {
  return { count: 0, at1: 0, at3: 0, at5: 0, at10: 0, rr: 0 };
}

/** `rank` is the 0-based index inside the top 10, or -1 when the answer is absent. */
function addRank(tally: Tally, rank: number): void {
  tally.count += 1;
  if (rank === 0) tally.at1 += 1;
  if (rank >= 0 && rank < HIT_AT_3) tally.at3 += 1;
  if (rank >= 0 && rank < HIT_AT_5) tally.at5 += 1;
  if (rank >= 0 && rank < TOP) tally.at10 += 1;
  if (rank >= 0) tally.rr += 1 / (rank + 1);
}

function fraction(part: number, whole: number): number {
  return whole === 0 ? 0 : part / whole;
}

/**
 * hit@k and MRR are fractions from 0 to 1. MRR uses the first expected
 * path inside the top 10 (rank 1 gives 1, rank 10 gives 0.1, absent gives 0).
 * Hits past the top 10 do not count, even when a search ignores `limit`.
 * A correct empty answer counts as rank 1: the search did the right thing.
 */
export function runRecallBench(
  root: string,
  cases: readonly RecallCase[],
  search: RecallSearch = searchVault,
): RecallReport {
  const all = freshTally();
  const groups = new Map<string, Tally>();
  const misses: RecallReport['misses'] = [];
  let abstentions = 0;
  let abstentionsRight = 0;
  let totalMs = 0;
  for (const item of cases) {
    const started = performance.now();
    const got = search(root, item.query, { limit: TOP }).hits.slice(0, TOP).map((hit) => vaultRel(hit.path));
    totalMs += performance.now() - started;
    // An empty `expect` is an abstention case: the vault holds no answer, so
    // the right result is no hit at all (counted as rank 0), any hit a miss.
    const wanted = new Set(item.expect.map(vaultRel));
    const rank = item.expect.length === 0 ? (got.length === 0 ? 0 : -1) : got.findIndex((p) => wanted.has(p));
    addRank(all, rank);
    if (item.group) {
      let tally = groups.get(item.group);
      if (!tally) {
        tally = freshTally();
        groups.set(item.group, tally);
      }
      addRank(tally, rank);
    }
    if (item.expect.length === 0) {
      abstentions += 1;
      if (got.length === 0) abstentionsRight += 1;
    }
    if (rank < 0) misses.push({ id: item.id, query: item.query, got });
  }
  const n = cases.length;
  const byGroup: Record<string, RecallGroupScore> = {};
  for (const [name, tally] of groups) {
    byGroup[name] = {
      hitAt1: fraction(tally.at1, tally.count),
      hitAt5: fraction(tally.at5, tally.count),
      hitAt10: fraction(tally.at10, tally.count),
      mrr: fraction(tally.rr, tally.count),
      count: tally.count,
    };
  }
  return {
    cases: n,
    hitAt1: fraction(all.at1, n),
    hitAt3: fraction(all.at3, n),
    hitAt5: fraction(all.at5, n),
    hitAt10: fraction(all.at10, n),
    mrr: fraction(all.rr, n),
    byGroup,
    correctEmpty: fraction(abstentionsRight, abstentions),
    meanMs: fraction(totalMs, n),
    misses,
  };
}

/** Load a JSON array of recall cases. A missing, broken or invalid file throws. */
export function loadRecallCases(file: string): RecallCase[] {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    throw new Error(`recall cases: cannot read ${file}${code ? ` (${code})` : ''}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw) as unknown;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`recall cases: ${file} is not valid JSON (${message})`);
  }
  const parsed = RecallFileSchema.safeParse(json);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.length ? issue.path.join('.') : '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`recall cases: ${file} is not a valid case list (${details})`);
  }
  return parsed.data;
}

/** Short English block a person or a script can print. Set `misses` false to keep queries out of a log. */
export function formatRecallReport(r: RecallReport, opts?: { misses?: boolean }): string {
  const lines = [
    'Vault recall benchmark',
    `cases: ${r.cases}`,
    `hit@1: ${r.hitAt1.toFixed(3)}`,
    `hit@3: ${r.hitAt3.toFixed(3)}`,
    `hit@5: ${r.hitAt5.toFixed(3)}`,
    `hit@10: ${r.hitAt10.toFixed(3)}`,
    `MRR: ${r.mrr.toFixed(3)}`,
    `correct empty: ${r.correctEmpty.toFixed(3)}`,
    `mean ms: ${r.meanMs.toFixed(3)}`,
  ];
  const names = Object.keys(r.byGroup).sort();
  lines.push(names.length === 0 ? 'groups: 0' : 'groups:');
  for (const name of names) {
    const group = r.byGroup[name];
    if (!group) continue;
    lines.push(
      `- ${name}: count ${group.count}, hit@1 ${group.hitAt1.toFixed(3)}, hit@5 ${group.hitAt5.toFixed(3)}, hit@10 ${group.hitAt10.toFixed(3)}, MRR ${group.mrr.toFixed(3)}`,
    );
  }
  lines.push(`misses: ${r.misses.length}`);
  if (opts?.misses !== false) {
    for (const miss of r.misses) {
      const got = miss.got.length ? miss.got.join(', ') : '(none)';
      lines.push(`- ${miss.id} | ${miss.query} | ${got}`);
    }
  }
  return lines.join('\n');
}
