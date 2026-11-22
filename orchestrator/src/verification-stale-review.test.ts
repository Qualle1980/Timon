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
  return evaluateDeps(gated(), (id) => rows[id] as never, () => [], () => [], undefined, () => head);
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
