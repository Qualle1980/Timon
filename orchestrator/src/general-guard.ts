/**
 * P13 S3a — the request side of the General mission's closed list (design 2.1).
 *
 * Called by the auth middleware for every mission token, before any route and before the
 * rights check: a developer owner's mission skips the mission cap, so the cap is no barrier
 * here. Applies in every General mode (off, shadow, on). A mission not in `general_missions`
 * is untouched.
 */
import type { Request, Response } from 'express';
import { generalStore } from './db.js';
import { apiError } from './api-error.js';
import { auditRequest } from './users/audit-actor.js';
import { GENERAL_NO_DIRECT_WORK, GENERAL_NO_DIRECT_WORK_HINT, generalFormRefusal, generalRouteAllowed } from './general/guard.js';

/** The General mission behind a mission token, or null. */
export function generalMissionOfRequest(req: Request): string | null {
  const auth = req.auth;
  if (!auth || auth.kind !== 'api-token' || !auth.missionId) return null;
  return generalStore.isGeneralMission(auth.missionId) ? auth.missionId : null;
}

/** 403 `general_no_direct_work`. Returns true so a caller can `return refuseGeneralWork(...)`. */
export function refuseGeneralWork(req: Request, res: Response, reason: string): true {
  auditRequest(req, 'authz.denied', GENERAL_NO_DIRECT_WORK);
  res.status(403).json({ ...apiError('general_no_direct_work', reason), hint: GENERAL_NO_DIRECT_WORK_HINT });
  return true;
}

/** True when the response has been sent: the General mission's request is outside its list. */
export function rejectGeneralRoute(req: Request, res: Response): boolean {
  if (!generalMissionOfRequest(req)) return false;
  if (generalRouteAllowed(req.method, req.path)) return false;
  return refuseGeneralWork(req, res, `the General mission may not call ${req.method} ${req.path}`);
}

/** True when the response has been sent: a General mission asked for a typed form. */
export function rejectGeneralForm(req: Request, res: Response, input: unknown): boolean {
  if (!generalMissionOfRequest(req)) return false;
  const reason = generalFormRefusal(input);
  return reason === null ? false : refuseGeneralWork(req, res, reason);
}
