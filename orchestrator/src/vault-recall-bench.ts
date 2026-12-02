/**
 * Recall yardstick for `searchVault`.
 *
 * The bench does not rank notes. It asks a search for its top 10 and records
 * whether an expected path showed up. A later ranking change is judged by
 * whether these fractions rise. No network and no model.
 */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { searchVault } from './vault.js';

/** Top list the reciprocal rank is allowed to see. */
const TOP = 10;
/** A hit on this 1-based rank still counts for hit@5. */
const HIT_AT_5 = 5;

/**
 * `expect` lists vault-relative paths ('/' separators) that count as a correct answer.
 * An empty list means the vault holds no answer: only "no hit" is correct.
 */
export interface RecallCase {
  id: string;
  query: string;
  expect: string[];
  note?: string;
}

export interface RecallReport {
  cases: number;
  /** Fraction of cases whose first hit is expected. 0 when there are no cases. */
  hitAt1: number;
  /** Fraction of cases with an expected path inside the first five hits. */
  hitAt5: number;
  /** Mean reciprocal rank of the first expected path inside the top 10. */
  mrr: number;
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

/**
 * hit@1 and hit@5 are fractions from 0 to 1. MRR uses the first expected
 * path inside the top 10 (rank 1 gives 1, rank 10 gives 0.1, absent gives 0).
 * Hits past the top 10 do not count, even when a search ignores `limit`.
 */
export function runRecallBench(
  root: string,
  cases: readonly RecallCase[],
  search: RecallSearch = searchVault,
): RecallReport {
  let at1 = 0;
  let at5 = 0;
  let rr = 0;
  const misses: RecallReport['misses'] = [];
  for (const item of cases) {
    const got = search(root, item.query, { limit: TOP }).hits.slice(0, TOP).map((hit) => vaultRel(hit.path));
    // An empty `expect` is an abstention case: the vault holds no answer, so
    // the right result is no hit at all (counted as rank 0), any hit a miss.
    const wanted = new Set(item.expect.map(vaultRel));
    const rank = item.expect.length === 0 ? (got.length === 0 ? 0 : -1) : got.findIndex((p) => wanted.has(p));
    if (rank === 0) at1 += 1;
    if (rank >= 0 && rank < HIT_AT_5) at5 += 1;
    if (rank >= 0) rr += 1 / (rank + 1);
    else misses.push({ id: item.id, query: item.query, got });
  }
  const n = cases.length;
  return {
    cases: n,
    hitAt1: n === 0 ? 0 : at1 / n,
    hitAt5: n === 0 ? 0 : at5 / n,
    mrr: n === 0 ? 0 : rr / n,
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

/** Short English block a person or a script can print. */
export function formatRecallReport(r: RecallReport): string {
  const lines = [
    'Vault recall benchmark',
    `cases: ${r.cases}`,
    `hit@1: ${r.hitAt1.toFixed(3)}`,
    `hit@5: ${r.hitAt5.toFixed(3)}`,
    `MRR: ${r.mrr.toFixed(3)}`,
    `misses: ${r.misses.length}`,
  ];
  for (const miss of r.misses) {
    const got = miss.got.length ? miss.got.join(', ') : '(none)';
    lines.push(`- ${miss.id} | ${miss.query} | ${got}`);
  }
  return lines.join('\n');
}
