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
import { setStudioDotHooks, setStudioUploadRunning } from '../../studio-hold.js';
import { isWorkdayEndDispatchHeld } from '../../workday-end-hold.js';
import { auditRequest } from '../../users/audit-actor.js';
import { rejectUnlessAny, requireAuth } from '../../users/identity.js';
import { speechCaller } from '../gemini-live/speech-files-routes.js';
import { dotMailConfig } from './dot-mail-config.js';
import { tokenMission } from '../../delegation-guard.js';
import { createDefaultFlowMusic, tellGeneral } from './flow-music-defaults.js';
import { STUDIO_DIR_SETTING } from './studio-notice-target.js';
import { createStudio, type Studio, type StudioDeps } from './studio-jobs.js';

export { STUDIO_DIR_SETTING };
export const STUDIO_NODE_SETTING = 'STUDIO_NODE';
export const STUDIO_RESUME_SETTING = 'STUDIO_RESUME_MINUTES';

export function defaultStudioDeps(): StudioDeps {
  return {
    studioDir: () => settingStr(STUDIO_DIR_SETTING),
    nodeBinary: () => settingStr(STUDIO_NODE_SETTING),
    file: join(TIMON_HOME, 'studio', 'jobs.json'),
    now: () => Date.now(),
    dotMail: dotMailConfig,
    general: () => mainAgentName(),
    tell: tellGeneral,
    workdayHeld: () => isWorkdayEndDispatchHeld(),
    setUploading: setStudioUploadRunning,
    log: (text) => console.warn(`[studio] ${text}`),
    songs: createDefaultFlowMusic(() => settingStr(STUDIO_DIR_SETTING)),
  };
}

let shared: Studio | null = null;
/** The one studio of this daemon. */
export function sharedStudio(): Studio {
  if (!shared) {
    const studio = createStudio(defaultStudioDeps());
    shared = studio;
    // The end-of-workday run may wait for an open picture order and asks for a collection now and then.
    setStudioDotHooks({
      pending: () => studio.dotPending(),
      health: () => studio.dotHealth(),
      poll: async () => { try { await studio.pollMail({ force: true }); } catch (error) { console.warn(`[studio] mail round failed: ${(error as Error).message}`); } },
    });
  }
  return shared;
}

/** Every minute: one look at the open song, if there is one (nothing otherwise). */
export const SONG_ROUND_MS = 60_000;

/** The beat that asks whether a look at the mailbox is due (`MAIL_POLL_MS`); without an open picture order it starts nothing. */
export const MAIL_ROUND_MS = 60_000;

export function resumeEveryMs(): number {
  const minutes = settingNum(STUDIO_RESUME_SETTING);
  return Math.max(5, Number.isFinite(minutes) ? minutes : 20) * 60_000;
}

const Body = z.strictObject({
  action: z.enum(['check', 'submit', 'status', 'list', 'resume', 'request_pictures', 'song', 'song_status']),
  ref: z.string().trim().min(1).max(4000).optional(),
});

export function registerStudioRoutes(router: Router, studio: () => Studio = sharedStudio): void {
  // The cockpit's line "10 of 15 pictures": names and counts of the picture orders, nothing of a mail or a path.
  router.get('/api/video-factory/picture-orders', (req: Request, res: Response) => {
    if (!requireAuth(req, res)) return;
    if (rejectUnlessAny(req, res, ['projects:manage', 'widget:video-factory', 'plugin:@timon/video-factory'])) return;
    res.json({ orders: studio().pictureOrders() });
  });
  router.post('/api/video-factory/studio-jobs', async (req: Request, res: Response) => {
    if (!requireAuth(req, res)) return;
    if (!speechCaller(req)) {
      res.status(403).json(apiError('studio_forbidden', 'only the General and the timon command line can use the video studio'));
      return;
    }
    const parsed = Body.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(apiError('studio_invalid', 'an action (check, submit, status, list, resume, request_pictures, song, song_status) and at most one ref: a job name, the path of a drehbuch.json, or for song the path of a lied-auftrag.json inside the studio folder'));
      return;
    }
    const { action, ref } = parsed.data;
    if ((action === 'check' || action === 'submit' || action === 'request_pictures') && !ref) {
      res.status(400).json(apiError('studio_invalid', action === 'request_pictures' ? 'request_pictures needs a ref: the name of a job that waits for start pictures' : `${action} needs a ref: the path of a drehbuch.json inside the studio folder, or a known job name`));
      return;
    }
    if (action === 'song' && !ref) {
      res.status(400).json(apiError('studio_invalid', 'song needs a ref: the path of a lied-auftrag.json inside the studio folder'));
      return;
    }
    // The conversation that asks, from the request's own authentication (never from the body): the notices of the job
    // go back to it. The command line has none.
    const caller = speechCaller(req);
    const origin = caller?.kind === 'general' ? tokenMission(req)?.id ?? null : null;
    const reply = await studio().handle(action, ref, origin);
    // Only the action and the outcome: no path, no text of the screenplay.
    auditRequest(req, `studio.${action}`, reply.status);
    res.json(reply);
  });
}
