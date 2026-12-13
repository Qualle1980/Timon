/**
 * Preview links for the Jobs panel (`preview-links.ts`).
 *
 * POST /api/previews  — a mission announces a localhost preview URL.
 *   Auth: mission token only. The General may announce for any project;
 *   every other mission may announce only for its own project.
 * GET  /api/previews  — list current (non-expired) previews.
 *   Auth: any signed-in caller (`requireAuth`), like `GET /api/missions`
 *   that the Jobs panel already uses. Anonymous → 401.
 */
import type { Request, Response, Router } from 'express';
import { apiError } from '../../api-error.js';
import { getAgent, loadConfig } from '../../agent.js';
import { projectFromCwd } from '../../task-project.js';
import { dbApi, generalStore } from '../../db.js';
import { tokenMission } from '../../delegation-guard.js';
import {
  announcePreview,
  listPreviews,
  parsePreviewUrl,
  PreviewAnnounceSchema,
  PreviewUrlError,
} from '../../preview-links.js';
import {
  isMissionAuth,
  requireAuth,
} from '../../users/identity.js';

/** Project the authenticated mission started in (mission row, else agent). */
function missionProject(req: Request): string | null {
  const mission = tokenMission(req);
  if (!mission) return null;
  if (mission.memory_project !== null) {
    return mission.memory_project || null;
  }
  try {
    const cfg = loadConfig(mission.agent_name);
    return cfg.project ?? projectFromCwd(cfg.cwd) ?? null;
  } catch {
    try {
      return getAgent(mission.agent_name)?.project ?? null;
    } catch {
      return null;
    }
  }
}

function refuseUnlessMissionMayAnnounce(
  req: Request,
  res: Response,
  project: string,
): boolean {
  if (!isMissionAuth(req.auth) || !req.auth?.missionId) {
    res.status(403).json(apiError(
      'preview_mission_only',
      'only a mission may announce a preview',
    ));
    return true;
  }
  const missionId = req.auth.missionId;
  if (generalStore.isGeneralMission(missionId)) return false;
  const own = missionProject(req);
  if (own === project) return false;
  res.status(403).json(apiError(
    'preview_project_denied',
    `project "${project}" is not the project of this mission`,
    { project },
  ));
  return true;
}

export function registerPreviewRoutes(app: Router): void {
  app.get('/api/previews', (req, res) => {
    if (!requireAuth(req, res)) return;
    res.json({ previews: listPreviews() });
  });

  app.post('/api/previews', (req, res) => {
    if (!requireAuth(req, res)) return;
    const parsed = PreviewAnnounceSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ...apiError('invalid_body', 'invalid preview announcement'),
        issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
      return;
    }
    if (refuseUnlessMissionMayAnnounce(req, res, parsed.data.project)) return;
    let url: string;
    try {
      url = parsePreviewUrl(parsed.data.url);
    } catch (err) {
      const message = err instanceof PreviewUrlError
        ? err.message
        : 'the preview URL is refused';
      res.status(400).json(apiError('invalid_url', message));
      return;
    }
    const missionId = req.auth!.missionId!;
    // Touch the mission row so a deleted mission cannot announce after the fact.
    if (!dbApi.getMission(missionId)) {
      res.status(404).json(apiError('mission_not_found', 'mission not found'));
      return;
    }
    const entry = announcePreview({
      project: parsed.data.project,
      url,
      label: parsed.data.label ?? null,
      missionId,
    });
    res.status(200).json({ preview: entry });
  });
}
