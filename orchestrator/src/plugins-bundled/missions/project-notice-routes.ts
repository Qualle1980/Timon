/**
 * The dots on the projects (`project-notices.ts`), each person's own.
 *
 * GET /api/project-notices — auth: a signed-in person. Their projects with something new or waiting.
 *
 * POST /api/project-notices/seen — auth: a signed-in person, for themselves only. The body names a
 * project, or a chat they can read (then every project it is filed under).
 */
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { dbApi } from '../../db.js';
import { validProjectSlug } from '../../project-conversations.js';
import { markProjectsSeen, projectNotices } from '../../project-notices.js';
import { forbidden, isPersonAuth, requireAuth, viewerFromRequest } from '../../users/identity.js';
import { scopedDb } from '../../users/scoped-db.js';

const SeenSchema = z.union([
  z.strictObject({ project: z.string().refine(validProjectSlug) }),
  z.strictObject({ mission_id: z.string().min(1).max(100) }),
]);

/** The signed-in person behind the request, or null after a 401/403. */
function personOf(req: Request, res: Response): string | null {
  if (!requireAuth(req, res)) return null;
  const id = isPersonAuth(req.auth) ? req.auth.user?.id : undefined;
  if (id) return id;
  forbidden(req, res, { kind: 'scope', reason: 'only a signed-in person has project notices' });
  return null;
}

export function registerProjectNoticeRoutes(app: Router): void {
  app.get('/api/project-notices', (req, res) => {
    const person = personOf(req, res);
    if (person) res.json({ projects: projectNotices(person) });
  });

  app.post('/api/project-notices/seen', (req, res) => {
    const person = personOf(req, res);
    if (!person) return;
    const body = SeenSchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json(apiError('project_seen_invalid', 'expected { "project": "SLUG" } or { "mission_id": "ID" }'));
      return;
    }
    let projects: string[];
    if ('project' in body.data) projects = [body.data.project];
    else {
      const mission = scopedDb(viewerFromRequest(req)).getMission(body.data.mission_id);
      if (!mission) {
        res.status(404).json(apiError('mission_not_found', 'mission not found'));
        return;
      }
      projects = dbApi.projectsOfConversation(mission.id);
    }
    markProjectsSeen(projects, person);
    res.json({ projects: projectNotices(person) });
  });
}
