/**
 * Problem D: a review's `pass` approves the commit it judged, not the branch as it is later.
 *
 * Model: GitHub's stale-approval rule. The merge gate compares the current head of the code a review
 * judged with the commit that review recorded. A change after the review makes the approval stale.
 *
 * `npm test -- src/verification-stale-review.test.ts`
 */
import '../tests/helpers/no-load-gate.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-stale-review-test-'));
const { evaluateDeps } = await import('./merge-gate.js');

const CODE = 'code-1';
const REVIEW = 'review-1';
const APPROVED = 'a'.repeat(40);
const LATER = 'b'.repeat(40);

/** A merge task depending on a passed review of `CODE`. */
function gated(): { type: 'merge'; deps: string } {
  return { type: 'merge', deps: JSON.stringify([REVIEW]) };
}

/** The passed review, as the merge gate reads it. */
function reviewRow(reviewed: string | null) {
  return {
    id: REVIEW,
    type: 'review' as const,
    status: 'DONE' as const,
    done_comment: 'verdict: pass\n{"findings":[]}',
    deps: JSON.stringify([CODE]),
    verification_root_id: CODE,
    iteration: 1,
    updated_at: 1,
    reviewed_commit_sha: reviewed,
  };
}

function gate(reviewed: string | null, head: string | null | undefined) {
  const rows: Record<string, ReturnType<typeof reviewRow>> = { [REVIEW]: reviewRow(reviewed) };
  return evaluateDeps(gated(), (id) => rows[id] as never, () => [], () => [], undefined, () => (head === undefined ? undefined : [{ branch: 'b', head }]));
}

test('a pass on the commit that is still the head merges', () => {
  const r = gate(APPROVED, APPROVED);
  assert.equal(r.ok, true);
});

test('a change after the review makes the approval stale: the merge waits, with the commits named', () => {
  const r = gate(APPROVED, LATER);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : (r.blockedReason ?? ''), /stale approval/);
  assert.match(r.ok ? '' : (r.blockedReason ?? ''), new RegExp(APPROVED.slice(0, 12)));
});

test('a review that recorded no commit cannot approve anything', () => {
  const r = gate(null, APPROVED);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : (r.blockedReason ?? ''), /records no reviewed commit/);
});

test('an unreadable code head is refused, not treated as current', () => {
  const r = gate(APPROVED, null);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : (r.blockedReason ?? ''), /cannot be read/);
});

test('without a repository lookup the check is not made (callers that have none keep their behaviour)', () => {
  const rows: Record<string, ReturnType<typeof reviewRow>> = { [REVIEW]: reviewRow(APPROVED) };
  const r = evaluateDeps(gated(), (id) => rows[id] as never, () => [], () => [], undefined);
  assert.equal(r.ok, true);
});

test('every hold carries a code the interface translates', () => {
  const code = (reviewed: string | null, head: string | null): string | undefined => {
    const r = gate(reviewed, head);
    return r.ok ? undefined : r.blockedReasonCode?.code;
  };
  assert.equal(code(APPROVED, LATER), 'merge_held_stale_approval');
  assert.equal(code(null, APPROVED), 'merge_held_unbound_review');
  assert.equal(code(APPROVED, null), 'merge_held_code_unreadable');
});

function withSibling(sibling: { reviewed_commit_sha?: string | null; status?: string }) {
  const own = reviewRow(APPROVED);
  const other = { ...reviewRow(LATER), id: 'review-2', ...sibling };
  return evaluateDeps(gated(), () => own as never, () => [own, other] as never, () => [],
    undefined, () => [{ branch: 'b', head: LATER }]);
}

test('the pass that decides is the one bound to the current head, the concurrent review included', () => {
  assert.equal(withSibling({}).ok, true);
  assert.equal(withSibling({ reviewed_commit_sha: APPROVED }).ok, false, 'two passes on the former head decide nothing');
  assert.equal(withSibling({ reviewed_commit_sha: null }).ok, false);
});

test('a concurrent review still running is a wait, not a block', () => {
  const r = withSibling({ status: 'IN_PROGRESS' });
  assert.equal(r.ok, false);
  assert.equal(r.ok ? '' : r.blockedReason, null);
});

test('a review that found no branch at all is held, never taken for unchanged', () => {
  const r = evaluateDeps(gated(), () => reviewRow(APPROVED) as never, () => [], () => [], undefined, () => []);
  assert.equal(r.ok ? undefined : r.blockedReasonCode?.code, 'merge_held_no_branch');
});
