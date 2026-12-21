/**
 * The Google module over HTTP. Only the General of the person who owns the installation may use these routes: anyone else,
 * also the daemon token that agents hold, is refused with 403 and anonymous callers with 401. Nothing here creates or
 * deletes a document, and no event is ever given guests.
 *
 * GET  /api/google/calendar/list     calendar_list     events of a period (at most 92 days) from all calendars
 * POST /api/google/calendar/create   calendar_create   one event (reports an identical one instead of entering it twice)
 * POST /api/google/calendar/update   calendar_update   one event, named by id and etag
 * POST /api/google/calendar/delete   calendar_delete   one event, named by id and etag
 * GET  /api/google/docs/find         gdoc_find         Google documents by name
 * GET  /api/google/docs/read         gdoc_read         the whole text with positions, tables and tabs included
 * POST /api/google/docs/edit         gdoc_edit         a list of changes in one step, with a copy kept first
 */
import type { Request, Response, Router } from 'express';
import { ZodError } from 'zod';
import { apiError } from '../../api-error.js';
import { seatOwner } from '../../jobs-briefing.js';
import { tokenMission } from '../../delegation-guard.js';
import { requireAuth } from '../../users/identity.js';
import { speechCaller } from '../gemini-live/speech-files-routes.js';
import { createEvent, deleteEvent, listEvents, updateEvent } from './calendar.js';
import { createGoogleClient, defaultGoogleDeps, type GoogleClient } from './client.js';
import { googleEnabled } from './config.js';
import { editDoc, findDocs, readDoc } from './docs.js';
import { ERROR_HTTP, GoogleError, type GoogleErrorCode } from './errors.js';

export type GoogleRouteDeps = { client: GoogleClient; now: () => number };
export const defaultRouteDeps = (): GoogleRouteDeps => ({ client: createGoogleClient(defaultGoogleDeps), now: () => Date.now() });

/** The General's own conversation (never the daemon token, never a worker), for the account that owns the installation. */
function generalOwner(req: Request, res: Response): string | null {
  if (!requireAuth(req, res)) return null;
  if (speechCaller(req)?.kind !== 'general') {
    res.status(403).json(apiError('google_not_general', 'only the General may use this route'));
    return null;
  }
  const owner = tokenMission(req)?.owner_user_id ?? seatOwner();
  if (!owner || owner !== seatOwner()) {
    res.status(403).json(apiError('google_not_general', 'the Google account belongs to another person'));
    return null;
  }
  if (!googleEnabled()) {
    res.status(409).json(apiError('google_disabled', 'the Google module is switched off (GOOGLE_ENABLED)'));
    return null;
  }
  return owner;
}

/** One literal per code, so the app's check of the error texts sees every one of them. */
const ERROR_BODY: Record<GoogleErrorCode, (message: string) => ReturnType<typeof apiError>> = {
  google_not_configured: (message) => apiError('google_not_configured', message),
  google_relogin: (message) => apiError('google_relogin', message),
  google_denied: (message) => apiError('google_denied', message),
  google_not_found: (message) => apiError('google_not_found', message),
  google_conflict: (message) => apiError('google_conflict', message),
  google_rate_limited: (message) => apiError('google_rate_limited', message),
  google_unavailable: (message) => apiError('google_unavailable', message),
  google_unknown_outcome: (message) => apiError('google_unknown_outcome', message),
  google_too_large: (message) => apiError('google_too_large', message),
  google_invalid_response: (message) => apiError('google_invalid_response', message),
  google_bad_request: (message) => apiError('google_bad_request', message),
  google_backup_failed: (message) => apiError('google_backup_failed', message),
  google_locked: (message) => apiError('google_locked', message),
};

function fail(res: Response, error: unknown): void {
  if (error instanceof ZodError) {
    const what = error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
    res.status(400).json(apiError('google_invalid', `the input is not valid (${what})`));
    return;
  }
  if (error instanceof GoogleError) {
    res.status(ERROR_HTTP[error.code]).json(ERROR_BODY[error.code](error.message));
    return;
  }
  // Nothing of the request or of Google's answer goes into the log or the reply.
  console.warn('[google] a request failed unexpectedly');
  res.status(500).json(apiError('google_failed', 'the request failed'));
}

export function registerGoogleRoutes(router: Router, deps: GoogleRouteDeps = defaultRouteDeps()): void {
  const calendar = { client: deps.client, now: deps.now };
  const guarded = (handle: (req: Request) => Promise<unknown>) => async (req: Request, res: Response): Promise<void> => {
    if (!generalOwner(req, res)) return;
    res.setHeader('cache-control', 'no-store');
    try { res.json(await handle(req)); } catch (error) { fail(res, error); }
  };
  router.get('/api/google/calendar/list', guarded((req) => listEvents(calendar, req.query)));
  router.post('/api/google/calendar/create', guarded((req) => createEvent(calendar, req.body ?? {})));
  router.post('/api/google/calendar/update', guarded((req) => updateEvent(calendar, req.body ?? {})));
  router.post('/api/google/calendar/delete', guarded((req) => deleteEvent(calendar, req.body ?? {})));
  router.get('/api/google/docs/find', guarded((req) => findDocs(deps.client, req.query)));
  router.get('/api/google/docs/read', guarded((req) => readDoc(deps.client, req.query)));
  router.post('/api/google/docs/edit', guarded((req) => editDoc(calendar, req.body ?? {})));
}
