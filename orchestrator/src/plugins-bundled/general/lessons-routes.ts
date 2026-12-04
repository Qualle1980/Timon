/**
 * The Learning tile's read route (`lesson-summary.ts`).
 *
 * Only a signed-in person (a session, or a paired device) may read it. The
 * daemon auth middleware answers an anonymous caller with 401 and
 * `{ error: 'unauthorized' }`, including on the first-run loopback once this
 * handler sees no identity. A daemon token, a mission token or any other
 * caller is 403. The handler does not write and does not call a model.
 *
 * GET  /api/lessons/summary
 * POST /api/lessons/patterns/:id/confirm-wording
 * POST /api/lessons/patterns/:id/keep
 *
 * The two POSTs are the only writes: the person takes a model's wording over, or keeps showing a
 * rule that went quiet. Same gate, because either line reaches every task of every project: never
 * an agent, a mission or the daemon token, which could otherwise approve what a model wrote from a
 * page, or bring back a rule the person let go.
 */
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { confirmAdvice, keepRule } from '../../lesson-patterns.js';
import { lessonSummary } from '../../lesson-summary.js';
import { isPersonAuth } from '../../users/identity.js';

const PatternIdSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9-]+$/);

function personOnly(req: Request, res: Response): boolean {
  if (!req.auth) {
    res.status(401).json({ error: 'unauthorized' });
    return false;
  }
  if (isPersonAuth(req.auth) && req.auth.user) return true;
  res.status(403).json(apiError('lessons_not_person', 'only the signed-in person may read what was learned'));
  return false;
}

export function registerLessonRoutes(app: Router): void {
  app.get('/api/lessons/summary', (req, res) => {
    if (!personOnly(req, res)) return;
    res.json(lessonSummary());
  });

  app.post('/api/lessons/patterns/:id/confirm-wording', (req, res) => {
    if (!personOnly(req, res)) return;
    const id = PatternIdSchema.safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json(apiError('lessons_bad_pattern', 'the pattern id is not valid'));
      return;
    }
    if (!confirmAdvice(id.data)) {
      res.status(404).json(apiError('lessons_no_wording', 'no wording waits on this pattern'));
      return;
    }
    res.json({ confirmed: true });
  });

  app.post('/api/lessons/patterns/:id/keep', (req, res) => {
    if (!personOnly(req, res)) return;
    const id = PatternIdSchema.safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json(apiError('lessons_bad_pattern', 'the pattern id is not valid'));
      return;
    }
    if (!keepRule(id.data)) {
      res.status(404).json(apiError('lessons_not_quiet', 'this rule is not quiet'));
      return;
    }
    res.json({ kept: true });
  });
}
