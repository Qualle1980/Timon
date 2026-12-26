/**
 * Review lenses (software factory, 04/12/2026): a code task can be reviewed with several
 * lenses, one review task per lens, all on the same commit. The chain goes on only once every
 * required lens has answered (`fanIn`), with ONE repair round or ONE merge for the whole round.
 * The default stays one lens, `code`. Pure module, no database.
 */

export const REVIEW_ROLES = ['code', 'security', 'ux', 'ui'] as const;
export type ReviewRole = (typeof REVIEW_ROLES)[number];

export function isReviewRole(value: unknown): value is ReviewRole {
  return typeof value === 'string' && (REVIEW_ROLES as readonly string[]).includes(value);
}

/** The lenses as a list read from a task's `review_roles` column; anything unreadable is none. */
export function parseReviewRoles(raw: string | null | undefined): ReviewRole[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter(isReviewRole) : [];
  } catch {
    return [];
  }
}

/**
 * `code` always, plus exactly what the General asked for. No lens is added on its own (the maintainer
 * 05/12/2026: a second review never starts automatically, the General decides every time; the
 * former security-path rule doubled reviews nobody had asked for). The changed files stay a
 * parameter for the callers' sake and are no longer read.
 */
export function requiredReviewRoles(requested: readonly unknown[] | null, _changedFiles: readonly string[]): ReviewRole[] {
  const roles = new Set<ReviewRole>(['code']);
  for (const r of requested ?? []) if (isReviewRole(r)) roles.add(r);
  return REVIEW_ROLES.filter((r) => roles.has(r));
}

/**
 * The lenses of a correction round (iteration 2+). `code` always: the correction changed the
 * code, so its correctness is judged again. An extra lens (security, ux, ui) only when it did not
 * pass the round before, or was not part of it: a lens that passed is not spent again on a fix
 * another lens asked for (the maintainer 06/12/2026, one review per task unless the General decides).
 */
export function correctionRoundRoles(
  required: readonly ReviewRole[],
  previous: readonly { role: ReviewRole; verdict: LensVerdict }[],
): ReviewRole[] {
  if (previous.length === 0) return [...required];
  return required.filter((role) => {
    if (role === 'code') return true;
    const before = previous.filter((p) => p.role === role);
    return before.length === 0 || before.some((p) => p.verdict !== 'pass');
  });
}

/** The changed paths of a `git diff --stat` output (`path | 12 ++--` lines; the summary line is left out). */
export function filesOfDiffStat(stat: string): string[] {
  return stat
    .split(/\r?\n/)
    .filter((line) => line.includes('|'))
    .map((line) => line.split('|')[0]!.trim())
    .filter(Boolean);
}

export type LensVerdict = 'pass' | 'changes_requested' | 'cannot_review' | 'unknown';
export type LensState = { role: ReviewRole; status: string; verdict: LensVerdict; sha: string | null };
export type FanIn = 'wait' | 'blocked' | 'changes' | 'pass';

/**
 * What the chain does once a review of the round closed. `wait`: a required lens has not
 * answered, or answered twice. `blocked`: one could not review (nothing moves until it ran).
 * `changes`: at least one asked for changes. `pass`: every required lens passed the SAME commit,
 * exactly once each.
 */
export function fanIn(required: readonly ReviewRole[], reviews: readonly LensState[], sha: string | null): FanIn {
  if (required.length === 0) return 'wait';
  const byRole = (role: ReviewRole): LensState[] => reviews.filter((r) => r.role === role);
  if (required.some((role) => byRole(role).some((r) => r.status === 'BLOCKED'))) return 'blocked';
  if (required.some((role) => byRole(role).length !== 1 || byRole(role)[0]!.status !== 'DONE')) return 'wait';
  const mine = required.map((role) => byRole(role)[0]!);
  if (mine.some((r) => r.verdict === 'cannot_review' || r.verdict === 'unknown')) return 'blocked';
  if (mine.some((r) => r.verdict === 'changes_requested')) return 'changes';
  return sha !== null && mine.every((r) => r.sha === sha) ? 'pass' : 'wait';
}

/** What each lens is asked to look at, added to the review brief when a round has several. */
export const LENS_BRIEF: Readonly<Record<ReviewRole, string>> = Object.freeze({
  code: 'Lens: code. Correctness, regressions, tests, fit with the surrounding code. Run the checks the task names.',
  security: 'Lens: security. Authentication, permissions, secrets, input validation, isolation, new dependencies. Report nothing outside this lens.',
  ux: "Lens: UX. The user's flow through the change, error states, wording. Report nothing outside this lens.",
  ui: 'Lens: UI. Layout, visual consistency, responsiveness, accessibility. Report nothing outside this lens.',
});
