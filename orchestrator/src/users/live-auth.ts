/**
 * Who a request's credential names NOW, for a connection that outlives its request (p13s7codex4 H2).
 * The auth middleware resolves the session cookie or the device Bearer once; a stream open for an
 * hour must ask again, or it keeps serving a person who has logged out or whose cookie now names
 * someone else. No side effect: asking does not slide a session's or a device's expiry.
 */
import type { Request } from 'express';
import { dbApi } from '../db.js';
import { isDeviceToken, lookupDevice } from './devices.js';
import { freeAccountAllowed } from './free-access.js';
import { hashSessionToken, readCookie, SESSION_COOKIE } from './session.js';

/** Current user of a request's credential, or null when it no longer holds one. */
export type LiveAuthCheck = () => string | null;

function bearerOf(req: Pick<Request, 'headers'>): string | undefined {
  const header = req.headers.authorization;
  return typeof header === 'string' ? /^Bearer\s+(\S+)/i.exec(header)?.[1] || undefined : undefined;
}

/** The token hash of the request's session cookie, when it carries one. */
export function sessionHashOf(req: Pick<Request, 'headers'>): string | null {
  const raw = readCookie(typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined, SESSION_COOKIE);
  return raw ? hashSessionToken(raw) : null;
}

/**
 * The check for a person's request (session or paired device). Fail-closed: a request whose
 * credential cannot be found again answers null on every call.
 */
export function liveAuthCheck(req: Pick<Request, 'headers' | 'auth'>): LiveAuthCheck {
  if (req.auth?.kind === 'device') {
    const bearer = bearerOf(req);
    if (!bearer || !isDeviceToken(bearer)) return () => null;
    return () => {
      const found = lookupDevice(bearer);
      return found.kind === 'live' && freeAccountAllowed(found.user.id) ? found.user.id : null;
    };
  }
  if (req.auth?.kind === 'session') {
    const hash = sessionHashOf(req);
    if (!hash) return () => null;
    return () => {
      const live = dbApi.getLiveSession(hash);
      return live && freeAccountAllowed(live.user.id) ? live.user.id : null;
    };
  }
  return () => null;
}
