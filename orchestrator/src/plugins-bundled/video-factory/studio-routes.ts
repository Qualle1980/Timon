/**
 * POST /api/video-factory/studio-jobs — the video studio as a tool of the General (`studio_job`).
 *
 * Auth: the General's own conversation (a mission token of the General) and the local command line (the daemon
 * token); a person's session, a worker's mission token and an anonymous caller are refused (same rule as
 * `speech_files`). The body holds an action and one reference, a job name or the path of a screenplay inside the
 * studio folder; nothing else is accepted, so there is no free command and no free argument. The studio folder
 * is the setting STUDIO_DIR: empty answers "not set up".
 */
import { join } from 'node:path';
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { mainAgentName } from '../../main-agent.js';
import { TIMON_HOME } from '../../paths.js';
import { settingNum, settingStr } from '../../settings.js';
import { setStudioUploadRunning } from '../../studio-hold.js';
import { sendDaemonRecap } from '../../wake.js';
import { isWorkdayEndDispatchHeld } from '../../workday-end-hold.js';
import { auditRequest } from '../../users/audit-actor.js';
import { requireAuth } from '../../users/identity.js';
import { speechCaller } from '../gemini-live/speech-files-routes.js';
import { createStudio, type Studio, type StudioDeps } from './studio-jobs.js';

export const STUDIO_DIR_SETTING = 'STUDIO_DIR';
export const STUDIO_NODE_SETTING = 'STUDIO_NODE';
export const STUDIO_RESUME_SETTING = 'STUDIO_RESUME_MINUTES';

export function defaultStudioDeps(): StudioDeps {
  return {
    studioDir: () => settingStr(STUDIO_DIR_SETTING),
    nodeBinary: () => settingStr(STUDIO_NODE_SETTING),
    file: join(TIMON_HOME, 'studio', 'jobs.json'),
    now: () => Date.now(),
    general: () => mainAgentName(),
    tell: (general, title, body, job) => sendDaemonRecap(general, title, body, { fields: { wake_reason: 'studio_job', job } }),
    workdayHeld: () => isWorkdayEndDispatchHeld(),
    setUploading: setStudioUploadRunning,
    log: (text) => console.warn(`[studio] ${text}`),
  };
}

let shared: Studio | null = null;
/** The one studio of this daemon. */
export function sharedStudio(): Studio {
  shared ??= createStudio(defaultStudioDeps());
  return shared;
}

export function resumeEveryMs(): number {
  const minutes = settingNum(STUDIO_RESUME_SETTING);
  return Math.max(5, Number.isFinite(minutes) ? minutes : 20) * 60_000;
}

const Body = z.strictObject({
  action: z.enum(['check', 'submit', 'status', 'list', 'resume']),
  ref: z.string().trim().min(1).max(4000).optional(),
});

export function registerStudioRoutes(router: Router, studio: () => Studio = sharedStudio): void {
  router.post('/api/video-factory/studio-jobs', async (req: Request, res: Response) => {
    if (!requireAuth(req, res)) return;
    if (!speechCaller(req)) {
      res.status(403).json(apiError('studio_forbidden', 'only the General and the timon command line can use the video studio'));
      return;
    }
    const parsed = Body.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(apiError('studio_invalid', 'an action (check, submit, status, list, resume) and at most one ref: a job name or the path of a drehbuch.json inside the studio folder'));
      return;
    }
    const { action, ref } = parsed.data;
    if ((action === 'check' || action === 'submit') && !ref) {
      res.status(400).json(apiError('studio_invalid', `${action} needs a ref: the path of a drehbuch.json inside the studio folder, or a known job name`));
      return;
    }
    const reply = await studio().handle(action, ref);
    // Only the action and the outcome: no path, no text of the screenplay.
    auditRequest(req, `studio.${action}`, reply.status);
    res.json(reply);
  });
}
