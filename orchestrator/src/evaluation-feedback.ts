/**
 * The person's vote on an evaluation (plan: Timon-Build/reviews/PLAN-bewertungsinstanz-2026-12-14.md, §4.3, §4.8).
 *
 * One vote per person and job; a second one replaces the first. A "disagree"
 * counts as one correction by the person, except `score_too_low`: that one says
 * the evaluator was wrong, not the builder, and must not cost the builder points.
 *
 * This file is the only one that writes `evaluation_feedback` (guarded by
 * `evaluation-write-guard.test.ts`). It knows neither the scores nor the
 * lessons, so `evaluation-facts.ts` can read it without a cycle.
 */
import { randomUUID } from 'node:crypto';
import { db } from './db.js';
import type { EvaluationFeedback, FeedbackReason, FeedbackVote } from './evaluation-types.js';

db.exec(`
CREATE TABLE IF NOT EXISTS evaluation_feedback (
  id TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  vote TEXT NOT NULL CHECK (vote IN ('agree', 'disagree')),
  reason_code TEXT,
  note TEXT,
  remembered INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL,
  UNIQUE (subject_kind, subject_id, user_id)
);`);

const upsert = db.prepare(
  `INSERT INTO evaluation_feedback (id, subject_kind, subject_id, user_id, vote, reason_code, note, remembered, at)
   VALUES (@id, 'chain', @subject_id, @user_id, @vote, @reason_code, @note, @remembered, @at)
   ON CONFLICT (subject_kind, subject_id, user_id) DO UPDATE SET
     vote = excluded.vote, reason_code = excluded.reason_code, note = excluded.note,
     remembered = excluded.remembered, at = excluded.at`,
);
const selectOwn = db.prepare(
  `SELECT vote, reason_code, note, remembered, at FROM evaluation_feedback
    WHERE subject_kind = 'chain' AND subject_id = ? AND user_id = ?`,
);
const countCorrections = db.prepare(
  `SELECT COUNT(*) AS n FROM evaluation_feedback
    WHERE subject_kind = 'chain' AND subject_id = ? AND vote = 'disagree' AND reason_code IS NOT 'score_too_low'`,
);
const selectRate = db.prepare(
  `SELECT COUNT(*) AS votes, COALESCE(SUM(vote = 'agree'), 0) AS agreed
     FROM evaluation_feedback WHERE user_id = ? AND at >= ?`,
);

type FeedbackRow = { vote: FeedbackVote; reason_code: FeedbackReason | null; note: string | null; remembered: number; at: number };

/** Stores the person's vote on a job, replacing their earlier one. */
export function recordVote(rootTaskId: string, userId: string, feedback: EvaluationFeedback): void {
  upsert.run({
    id: randomUUID(),
    subject_id: rootTaskId,
    user_id: userId,
    vote: feedback.vote,
    reason_code: feedback.reasonCode,
    note: feedback.note,
    remembered: feedback.remembered ? 1 : 0,
    at: feedback.at,
  });
}

/** The person's own vote on a job, or null. */
export function voteOf(rootTaskId: string, userId: string): EvaluationFeedback | null {
  const row = selectOwn.get(rootTaskId, userId) as FeedbackRow | undefined;
  if (!row) return null;
  return { vote: row.vote, reasonCode: row.reason_code, note: row.note, remembered: row.remembered === 1, at: row.at };
}

/** The votes on a job that count as a correction of the builder. */
export function voteCorrections(rootTaskId: string): number {
  return (countCorrections.get(rootTaskId) as { n: number }).n;
}

/** Share of "agree" among the person's votes since `sinceMs`, 0 to 1; null without a vote. */
export function agreementRate(userId: string, sinceMs: number): number | null {
  const row = selectRate.get(userId, sinceMs) as { votes: number; agreed: number };
  return row.votes === 0 ? null : row.agreed / row.votes;
}
