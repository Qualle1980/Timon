/**
 * POST /api/general/path-delete — the General asks to delete folders or files.
 *
 * Auth: a mission token of the General only (the main agent's own mission, or a P13 General
 * mission). A person, the daemon token, a worker and an anonymous caller are refused: a person
 * answers the card itself. The route only opens the card (`general-path-delete.ts`); nothing is
 * deleted until a person clicks Allow.
 */
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { isGeneralConversation } from '../../general-conversation.js';
import { requestPathDelete } from '../../general-path-delete.js';
import { mainAgentName } from '../../main-agent.js';
import { MAX_PATHS } from '../../path-delete-rules.js';
import { tokenMission } from '../../delegation-guard.js';
import { auditRequest } from '../../users/audit-actor.js';
import { isMissionAuth, requireAuth } from '../../users/identity.js';

const BodySchema = z.strictObject({
  paths: z.array(z.string().min(1).max(4000)).min(1).max(MAX_PATHS),
  reason: z.string().trim().max(300).optional(),
});

export function requireGeneralDeletionMission(req: Request, res: Response): ReturnType<typeof tokenMission> {
  const auth = requireAuth(req, res);
  if (!auth) return null;
  const mission = isMissionAuth(auth) && auth.missionId ? tokenMission(req) : null;
  const general = mainAgentName();
  const isGeneral = !!mission && (isGeneralConversation(mission.id)
    || (!!general && mission.agent_name.toLowerCase() === general.toLowerCase()));
  if (!mission || !isGeneral) {
    res.status(403).json(apiError('general_only', 'only the General can request deletion, and only a person can allow it'));
    return null;
  }
  return mission;
}

export function registerPathDeleteRoutes(app: Router): void {
  app.post('/api/general/path-delete', async (req, res) => {
    const mission = requireGeneralDeletionMission(req, res);
    if (!mission) return;
    const body = BodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      const detail = `The body takes "paths" (1 to ${MAX_PATHS} absolute paths) and an optional short "reason".`;
      res.status(400).json(apiError('path_delete_invalid', detail, { detail }));
      return;
    }
    try {
      const result = await requestPathDelete({ agent: mission.agent_name, missionId: mission.id }, body.data.paths, body.data.reason ?? '');
      if (result.status === 'refused') {
        auditRequest(req, 'path_delete.refused', body.data.paths.join(' | ').slice(0, 500));
        res.json({
          ...result,
          message: 'Nothing was deleted and no card was opened: the paths listed were refused for the reason given. '
            + 'Tell the person; do not try another way to delete them.',
        });
        return;
      }
      auditRequest(req, 'path_delete.requested', `${result.request_id} ${body.data.paths.join(' | ')}`.slice(0, 500));
      res.status(202).json({
        ...result,
        message: 'The person decides on an approval card; that card is their yes, do not ask in the chat as well. '
          + 'You will be woken with the answer. On a yes Timon moves the paths to the Recycle Bin itself. '
          + 'Do not call path_delete again for these paths meanwhile.',
      });
    } catch (err) {
      // Not echoed: an unexpected failure may quote a path of this machine.
      console.error(`[path-delete] request failed: ${(err as Error).message}`);
      if (!res.headersSent) res.status(500).json(apiError('path_delete_failed', 'The deletion could not be prepared.'));
    }
  });
}
