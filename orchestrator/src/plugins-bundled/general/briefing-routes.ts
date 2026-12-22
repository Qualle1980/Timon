/**
 * The daily briefing's routes (`daily-briefing.ts`). Only a signed-in person (session or paired
 * device) reads or remakes it: it lists the person's projects, missions and vault notes, so a
 * mission, plugin or daemon token is refused like an anonymous request.
 *
 * GET  /api/briefing              the latest briefing and whether the daily one is switched on
 * POST /api/briefing/run         make one now, even when today's exists (the cockpit's "refresh")
 * GET  /api/briefing/archive     list archived briefings (newest first)
 * GET  /api/briefing/archive/:id one archived briefing
 * POST /api/briefing/archive/:id/seen     mark seen (morning card stays away that day)
 * POST /api/briefing/archive/:id/remove   soft-remove from the live list (row kept)
 * GET  /api/briefing/unseen      today's archive row when it is still unseen
 */
import type { Request, Response, Router } from 'express';
import { apiError } from '../../api-error.js';
import {
  getBriefingArchiveById,
  listBriefingArchive,
  markBriefingSeen,
  removeBriefingFromList,
  unseenBriefingForDay,
} from '../../briefings-store.js';
import { latestBriefing, localDay, runDailyBriefing, sectionsFor } from '../../daily-briefing.js';
import { settingBool } from '../../settings.js';
import { isPersonAuth } from '../../users/identity.js';
import { isNonSameOriginMutation } from '../http/auth.js';
import { rememberBriefingReader } from '../../briefing-reader.js';

function personOnly(req: Request, res: Response): boolean {
  if (isPersonAuth(req.auth) && req.auth.user) return true;
  res.status(403).json(apiError('briefing_not_person', 'only the signed-in person may read the briefing'));
  return false;
}

/** The briefing without the sections that are another account's own (a job search). */
function forReader<T extends { sections: Array<{ ownerUserId?: string }> } | null>(briefing: T, req: Request): T {
  return briefing && { ...briefing, sections: sectionsFor(briefing.sections, req.auth?.user?.id ?? '') };
}

function archivePayload(row: NonNullable<ReturnType<typeof getBriefingArchiveById>>, req: Request) {
  return {
    id: row.id,
    day: row.day,
    createdAt: row.createdAt,
    seenAt: row.seenAt,
    removedFromListAt: row.removedFromListAt,
    briefing: forReader(row.data, req),
  };
}

export function registerBriefingRoutes(app: Router): void {
  app.get('/api/briefing', (req, res) => {
    if (!personOnly(req, res)) return;
    rememberBriefingReader(req.auth!.user!.id, req.query.locale);
    res.json({ enabled: settingBool('TIMON_BRIEFING'), briefing: forReader(latestBriefing(), req) });
  });

  app.post('/api/briefing/run', async (req, res) => {
    if (!personOnly(req, res)) return;
    try {
      const made = await runDailyBriefing(Date.now(), { force: true });
      res.json({ enabled: settingBool('TIMON_BRIEFING'), briefing: forReader(made ?? latestBriefing(), req) });
    } catch (err) {
      console.error(`[briefing] run failed: ${(err as Error).message}`);
      res.status(500).json(apiError('briefing_failed', 'the briefing could not be made'));
    }
  });

  app.get('/api/briefing/unseen', (req, res) => {
    if (!personOnly(req, res)) return;
    rememberBriefingReader(req.auth!.user!.id, req.query.locale);
    const row = unseenBriefingForDay(localDay(Date.now()));
    res.json({
      enabled: settingBool('TIMON_BRIEFING'),
      briefing: row ? archivePayload(row, req) : null,
    });
  });

  app.get('/api/briefing/archive', (req, res) => {
    if (!personOnly(req, res)) return;
    const includeRemoved = req.query.includeRemoved === '1' || req.query.includeRemoved === 'true';
    const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : NaN;
    const limit = Number.isFinite(limitRaw) ? limitRaw : undefined;
    res.json({ items: listBriefingArchive({ includeRemoved, limit, readerId: req.auth?.user?.id ?? '' }) });
  });

  app.get('/api/briefing/archive/:id', (req, res) => {
    if (!personOnly(req, res)) return;
    const row = getBriefingArchiveById(String(req.params.id));
    if (!row) {
      res.status(404).json(apiError('briefing_not_found', 'no briefing with that id'));
      return;
    }
    res.json(archivePayload(row, req));
  });

  app.post('/api/briefing/archive/:id/seen', (req, res) => {
    if (!personOnly(req, res)) return;
    if (isNonSameOriginMutation(req)) {
      res.status(403).json(apiError('cross_site_refused', 'cross-site request refused'));
      return;
    }
    const row = markBriefingSeen(String(req.params.id));
    if (!row) {
      res.status(404).json(apiError('briefing_not_found', 'no briefing with that id'));
      return;
    }
    res.json(archivePayload(row, req));
  });

  app.post('/api/briefing/archive/:id/remove', (req, res) => {
    if (!personOnly(req, res)) return;
    if (isNonSameOriginMutation(req)) {
      res.status(403).json(apiError('cross_site_refused', 'cross-site request refused'));
      return;
    }
    const row = removeBriefingFromList(String(req.params.id));
    if (!row) {
      res.status(404).json(apiError('briefing_not_found', 'no briefing with that id'));
      return;
    }
    res.json(archivePayload(row, req));
  });
}
