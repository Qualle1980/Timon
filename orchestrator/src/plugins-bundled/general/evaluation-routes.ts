/**
 * The Evaluation tile's read routes (`evaluation.ts`) and the experience ledger's summary.
 *
 * Only a signed-in person (a session, or a paired device) may read them: 401
 * without an identity, 403 for a daemon token, a mission token or any other
 * caller. An agent never reads its own scores (plan §4.10): the General sees
 * the rules it learned, not the marks it got. Every route only reads; nothing
 * here writes an evaluation.
 *
 * GET /api/evaluations/summary
 * GET /api/evaluations?limit=
 * GET /api/evaluations/:kind/:id?role=builder|reviewer
 * GET /api/experience/summary?sinceDays=
 */
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { evaluationSummary, getEvaluation, listEvaluations } from '../../evaluation.js';
import { summarizeExperience } from '../../experience.js';
import { isPersonAuth, viewerFromRequest } from '../../users/identity.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const ListQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }).passthrough();
const DetailParams = z.object({
  kind: z.literal('chain'),
  id: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9-]+$/),
});
const DetailQuery = z.object({ role: z.enum(['builder', 'reviewer']).optional() }).passthrough();
const ExperienceQuery = z.object({ sinceDays: z.coerce.number().int().min(1).max(365).optional() }).passthrough();

/** The person's id, or null once the refusal is sent. */
function personOnly(req: Request, res: Response): string | null {
  if (!req.auth) {
    res.status(401).json({ error: 'unauthorized' });
    return null;
  }
  if (isPersonAuth(req.auth) && req.auth.user) return req.auth.user.id;
  res.status(403).json(apiError('evaluation_not_person', 'only the signed-in person may read the evaluations'));
  return null;
}

export function registerEvaluationRoutes(app: Router): void {
  app.get('/api/evaluations/summary', (req, res) => {
    const userId = personOnly(req, res);
    if (userId === null) return;
    res.json(evaluationSummary(userId));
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
      res.status(400).json(apiError('evaluation_bad_request', 'expected /api/evaluations/chain/<task id>'));
      return;
    }
    const detail = getEvaluation(userId, params.data.id, query.data.role);
    if (!detail) {
      res.status(404).json(apiError('evaluation_not_found', 'this job has no evaluation'));
      return;
    }
    res.json(detail);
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
