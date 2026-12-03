/**
 * The daily briefing's routes (`daily-briefing.ts`). Only a signed-in person (session or paired
 * device) reads or remakes it: it lists the person's projects, missions and vault notes, so a
 * mission, plugin or daemon token is refused like an anonymous request.
 *
 * GET  /api/briefing      the latest briefing and whether the daily one is switched on.
 * POST /api/briefing/run  make one now, even when today's exists (the cockpit's "refresh").
 */
import type { Request, Response, Router } from 'express';
import { apiError } from '../../api-error.js';
import { latestBriefing, runDailyBriefing } from '../../daily-briefing.js';
import { settingBool } from '../../settings.js';
import { isPersonAuth } from '../../users/identity.js';

function personOnly(req: Request, res: Response): boolean {
  if (isPersonAuth(req.auth) && req.auth.user) return true;
  res.status(403).json(apiError('briefing_not_person', 'only the signed-in person may read the briefing'));
  return false;
}

export function registerBriefingRoutes(app: Router): void {
  app.get('/api/briefing', (req, res) => {
    if (!personOnly(req, res)) return;
    res.json({ enabled: settingBool('TIMON_BRIEFING'), briefing: latestBriefing() });
  });

  app.post('/api/briefing/run', async (req, res) => {
    if (!personOnly(req, res)) return;
    try {
      const made = await runDailyBriefing(Date.now(), { force: true });
      res.json({ enabled: settingBool('TIMON_BRIEFING'), briefing: made ?? latestBriefing() });
    } catch (err) {
      console.error(`[briefing] run failed: ${(err as Error).message}`);
      res.status(500).json(apiError('briefing_failed', 'the briefing could not be made'));
    }
  });
}
