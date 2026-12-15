/**
 * Person-only end-of-workday (Feierabend) routes. Authentication declared
 * here: every route requires a signed-in superadmin session (`isSessionAuth` +
 * `isSuperadmin`, as maintenance routes do); the daemon token, mission tokens,
 * paired devices and other users are refused with 403. Anonymous → 401.
 * POST mutations also refuse non-same-origin browsers.
 */
import type { IRouter, Request, Response } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { auditRequest } from '../../users/audit-actor.js';
import { forbidden, isSessionAuth, rejectUnlessAskedByPerson } from '../../users/identity.js';
import {
  cancelWorkdayEnd,
  dismissWorkdayReport,
  recoverWorkdayEndOnBoot,
  startWorkdayEnd,
  workdayEndStatus,
} from '../../workday-end.js';
import { isNonSameOriginMutation } from './auth.js';

function rejectUnlessSessionSuperadmin(req: Request, res: Response): boolean {
  if (rejectUnlessAskedByPerson(req, res)) return true;
  if (!isSessionAuth(req.auth) || !req.auth.isSuperadmin) {
    return forbidden(req, res, {
      kind: 'operator',
      reason: 'only a superadmin signed in to this app may run the end-of-workday action',
      hint: 'Sign in as the owner in the TIMON interface and try again.',
    });
  }
  return false;
}

function rejectUnlessSameOriginMutation(req: Request, res: Response): boolean {
  if (isNonSameOriginMutation(req)) {
    res.status(403).json(apiError('cross_site_refused', 'cross-site request refused'));
    return true;
  }
  return false;
}

const StartBody = z.object({ probe: z.boolean() });
const DismissBody = z.object({ runId: z.string().min(1) });

export function registerWorkdayEndRoutes(app: IRouter): void {
  // Unfinished runs from a previous process: interrupted, hold never restored.
  recoverWorkdayEndOnBoot();

  app.get('/api/workday-end', (req, res) => {
    if (rejectUnlessSessionSuperadmin(req, res)) return;
    res.json(workdayEndStatus());
  });

  app.post('/api/workday-end', async (req, res) => {
    if (rejectUnlessSessionSuperadmin(req, res)) return;
    if (rejectUnlessSameOriginMutation(req, res)) return;
    const body = StartBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json(apiError('workday_end_invalid', 'body needs { probe: boolean }'));
      return;
    }
    const started = await startWorkdayEnd({ probe: body.data.probe });
    if (!started.ok) {
      // Literal codes: the app's translation check reads them from the source.
      if (started.code === 'workday_end_busy') {
        res.status(409).json(apiError('workday_end_busy', started.message));
      } else if (started.code === 'workday_end_not_configured') {
        res.status(409).json(apiError('workday_end_not_configured', started.message));
      } else {
        res.status(500).json(apiError('workday_end_guard_failed', started.message, { detail: started.detail ?? '' }));
      }
      return;
    }
    auditRequest(req, 'workday_end.start', started.run.id);
    res.status(202).json({ accepted: true, run: started.run });
  });

  app.post('/api/workday-end/cancel', (req, res) => {
    if (rejectUnlessSessionSuperadmin(req, res)) return;
    if (rejectUnlessSameOriginMutation(req, res)) return;
    const cancelled = cancelWorkdayEnd();
    if (!cancelled.ok) {
      res.status(409).json(apiError('workday_end_idle', cancelled.message));
      return;
    }
    auditRequest(req, 'workday_end.cancel', cancelled.run?.id ?? '');
    res.json({ cancelled: true, run: cancelled.run });
  });

  app.post('/api/workday-end/dismiss-report', (req, res) => {
    if (rejectUnlessSessionSuperadmin(req, res)) return;
    if (rejectUnlessSameOriginMutation(req, res)) return;
    const body = DismissBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json(apiError('workday_end_invalid', 'body needs { runId: string }'));
      return;
    }
    const ok = dismissWorkdayReport(body.data.runId);
    if (!ok) {
      res.status(404).json(apiError('workday_end_not_found', 'that workday-end run was not found'));
      return;
    }
    auditRequest(req, 'workday_end.dismiss_report', body.data.runId);
    res.json({ dismissed: true, runId: body.data.runId });
  });
}
