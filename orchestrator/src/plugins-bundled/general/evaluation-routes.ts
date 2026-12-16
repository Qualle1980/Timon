/**
 * The Evaluation tile's routes (`evaluation.ts`) and the experience ledger's summary.
 *
 * Only a signed-in person (a session, or a paired device) may read them: 401
 * without an identity, 403 for a daemon token, a mission token or any other
 * caller. An agent never reads its own scores (plan §4.10): the General sees
 * the rules it learned, not the marks it got. The one write is the person's own
 * vote: it names no score, and the store decides what follows from it.
 *
 * GET /api/evaluations/summary
 * GET /api/evaluations/ranking?sinceDays=
 * GET /api/evaluations/trend?weeks=
 * GET /api/evaluations?limit=
 * GET /api/evaluations/chain/:id?role=builder|reviewer
 * GET /api/evaluations/plan/:id
 * GET /api/evaluations/run/:id
 * POST /api/evaluations/chain/:id/feedback  { vote, reasonCode?, note?, remember? }
 * GET /api/experience/summary?sinceDays=
 */
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { evaluationSummary, getEvaluation, giveFeedback, listEvaluations } from '../../evaluation.js';
import { evaluationRanking, evaluationTrend } from '../../evaluation-ranking.js';
import { FEEDBACK_NOTE_MAX, FEEDBACK_REASONS } from '../../evaluation-types.js';
import { summarizeExperience } from '../../experience.js';
import { isPersonAuth, viewerFromRequest } from '../../users/identity.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const ListQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }).passthrough();
const SubjectId = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9-]+$/);
const DetailParams = z.object({ kind: z.enum(['chain', 'plan', 'run']), id: SubjectId });
/** A vote answers a job: its note can become a rule for tasks of that kind. */
const FeedbackParams = z.object({ kind: z.literal('chain'), id: SubjectId });
const DetailQuery = z.object({ role: z.enum(['builder', 'reviewer']).optional() }).passthrough();
const ExperienceQuery = z.object({ sinceDays: z.coerce.number().int().min(1).max(365).optional() }).passthrough();

const RankingQuery = z.object({ sinceDays: z.coerce.number().int().min(1).max(365).optional() }).passthrough();
const TrendQuery = z.object({ weeks: z.coerce.number().int().min(1).max(52).optional() }).passthrough();

const FeedbackBody = z.discriminatedUnion('vote', [
  z.object({ vote: z.literal('agree') }).strict(),
  z.object({
    vote: z.literal('disagree'),
    reasonCode: z.enum(FEEDBACK_REASONS),
    note: z.string().trim().min(1).max(FEEDBACK_NOTE_MAX).optional(),
    remember: z.boolean().optional(),
  }).strict(),
]);

/** The person's id, or null once the refusal is sent. */
function personOnly(req: Request, res: Response): string | null {
  if (!req.auth) {
    res.status(401).json({ error: 'unauthorized' });
    return null;
  }
  if (isPersonAuth(req.auth) && req.auth.user) return req.auth.user.id;
  res.status(403).json(apiError('evaluation_not_person', 'only the signed-in person may read or answer the evaluations'));
  return null;
}

export function registerEvaluationRoutes(app: Router): void {
  app.get('/api/evaluations/summary', (req, res) => {
    const userId = personOnly(req, res);
    if (userId === null) return;
    res.json(evaluationSummary(userId));
  });

  app.get('/api/evaluations/ranking', (req, res) => {
    const userId = personOnly(req, res);
    if (userId === null) return;
    const query = RankingQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json(apiError('evaluation_bad_request', 'sinceDays must be a whole number from 1 to 365'));
      return;
    }
    res.json(evaluationRanking(userId, query.data.sinceDays));
  });

  app.get('/api/evaluations/trend', (req, res) => {
    const userId = personOnly(req, res);
    if (userId === null) return;
    const query = TrendQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json(apiError('evaluation_bad_request', 'weeks must be a whole number from 1 to 52'));
      return;
    }
    res.json(evaluationTrend(userId, query.data.weeks));
  });

  app.get('/api/evaluations', (req, res) => {
    const userId = personOnly(req, res);
    if (userId === null) return;
    const query = ListQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json(apiError('evaluation_bad_request', 'limit must be a whole number from 1 to 200'));
      return;
    }
    res.json({ evaluations: listEvaluations(userId, query.data.limit) });
  });

  app.get('/api/evaluations/:kind/:id', (req, res) => {
    const userId = personOnly(req, res);
    if (userId === null) return;
    const params = DetailParams.safeParse(req.params);
    const query = DetailQuery.safeParse(req.query);
    if (!params.success || !query.success) {
      res.status(400).json(apiError('evaluation_bad_request', 'expected /api/evaluations/chain/<task id>, /api/evaluations/plan/<plan id> or /api/evaluations/run/<mission id>'));
      return;
    }
    const kind = params.data.kind;
    const role = kind === 'plan' || kind === 'run' ? 'general' : query.data.role;
    const detail = getEvaluation(userId, params.data.id, role, kind);
    if (!detail) {
      res.status(404).json(apiError('evaluation_not_found', 'this job has no evaluation'));
      return;
    }
    res.json(detail);
  });

  app.post('/api/evaluations/:kind/:id/feedback', (req, res) => {
    const userId = personOnly(req, res);
    if (userId === null) return;
    const params = FeedbackParams.safeParse(req.params);
    const body = FeedbackBody.safeParse(req.body ?? {});
    if (!params.success || !body.success) {
      res.status(400).json(apiError('evaluation_bad_request', 'expected { vote: "agree" } or { vote: "disagree", reasonCode, note?, remember? }'));
      return;
    }
    const given = body.data;
    const result = giveFeedback(userId, params.data.id, given.vote === 'agree'
      ? { vote: 'agree', reasonCode: null, note: null, remember: false }
      : { vote: 'disagree', reasonCode: given.reasonCode, note: given.note ?? null, remember: given.remember ?? false });
    if (result.ok) {
      res.json(result.detail);
      return;
    }
    switch (result.why) {
      case 'not_found':
        res.status(404).json(apiError('evaluation_not_found', 'this job has no evaluation'));
        return;
      case 'secret_note':
        res.status(400).json(apiError('evaluation_note_secret', 'the note looks like it holds a secret: nothing was stored'));
        return;
      case 'cannot_remember':
        res.status(409).json(apiError('evaluation_cannot_remember', 'a rule needs a note, and learning switched on with a vault: nothing was stored'));
    }
  });

  app.get('/api/experience/summary', (req, res) => {
    if (personOnly(req, res) === null) return;
    const query = ExperienceQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json(apiError('evaluation_bad_request', 'sinceDays must be a whole number from 1 to 365'));
      return;
    }
    const filter = query.data.sinceDays ? { sinceMs: Date.now() - query.data.sinceDays * DAY_MS } : {};
    res.json({ summary: summarizeExperience(filter, viewerFromRequest(req)) });
  });
}
