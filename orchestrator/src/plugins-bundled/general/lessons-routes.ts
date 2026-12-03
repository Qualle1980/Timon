/**
 * The Learning tile's read route (`lesson-summary.ts`).
 *
 * Only a signed-in person (a session, or a paired device) may read it. The
 * daemon auth middleware answers an anonymous caller with 401 and
 * `{ error: 'unauthorized' }`, including on the first-run loopback once this
 * handler sees no identity. A daemon token, a mission token or any other
 * caller is 403. The handler does not write and does not call a model.
 *
 * GET /api/lessons/summary
 */
import type { Request, Response, Router } from 'express';
import { apiError } from '../../api-error.js';
import { lessonSummary } from '../../lesson-summary.js';
import { isPersonAuth } from '../../users/identity.js';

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
}
