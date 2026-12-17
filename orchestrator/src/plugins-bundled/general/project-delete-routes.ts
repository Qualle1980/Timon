import type { Router } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { MAX_PROJECTS, requestProjectDelete } from '../../general-project-delete.js';
import { auditRequest } from '../../users/audit-actor.js';
import { requireGeneralDeletionMission } from './path-delete-routes.js';

const BodySchema = z.strictObject({
  slugs: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).refine((slug) => slug !== '.' && slug !== '..')).min(1).max(MAX_PROJECTS),
  delete_folders: z.boolean().default(false),
  reason: z.string().trim().min(1).max(300),
});

export function registerProjectDeleteRoutes(app: Router): void {
  // Auth: General mission token. A separate person-only card authorizes the removal.
  app.post('/api/general/project-delete', async (req, res) => {
    const mission = requireGeneralDeletionMission(req, res);
    if (!mission) return;
    const body = BodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json(apiError('project_delete_invalid', `Provide 1 to ${MAX_PROJECTS} project slugs, a reason, and optionally delete_folders.`));
      return;
    }
    const { slugs, delete_folders, reason } = body.data;
    try {
      const result = await requestProjectDelete({ agent: mission.agent_name, missionId: mission.id }, slugs, delete_folders, reason);
      if (result.status === 'refused') {
        auditRequest(req, 'project_delete.refused', result.refused.map(({ slug }) => slug).join(' | ').slice(0, 500));
        res.json({ ...result, message: 'No card was opened. Tell the person why the listed projects were refused.' });
        return;
      }
      auditRequest(req, 'project_delete.requested', `${result.request_id} ${slugs.join(' | ')}`.slice(0, 500));
      res.status(202).json({ ...result, message: 'The person decides on the card. You will be woken with the result for each project.' });
    } catch (error) {
      console.error('[project-delete] could not prepare approval:', error);
      if (!res.headersSent) res.status(500).json(apiError('project_delete_failed', 'The project removal could not be prepared.'));
    }
  });
}
