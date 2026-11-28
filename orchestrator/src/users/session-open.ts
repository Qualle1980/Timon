/**
 * Opening a browser session: the row and the cookie, the same way for a login,
 * a setup, an accepted invitation and an account provider (`ctx.accountProvider`).
 * Moved out of the users routes so the account provider seam opens a session
 * exactly as `/api/auth/login` does, without seeing the token.
 */
import type { Request, Response } from 'express';
import { config } from '../config/load.js';
import { dbApi } from '../db.js';
import { SESSION_COOKIE, SESSION_TTL_MS, hashSessionToken, issueSessionToken, readCookie, serializeSessionCookie } from './session.js';
import { closeSessionConnections } from './session-connections.js';

export function cookieSecure(): boolean {
  const { listen, behindTlsProxy } = config().daemon;
  return behindTlsProxy || listen.host !== '127.0.0.1';
}

export function cookieOpts(): { maxAgeSec: number; secure: boolean } {
  return { maxAgeSec: Math.floor(SESSION_TTL_MS / 1000), secure: cookieSecure() };
}

export function setSession(res: Response, userId: string, userAgent: string | undefined): void {
  const token = issueSessionToken();
  const now = Date.now();
  dbApi.createSession({
    tokenHash: hashSessionToken(token),
    userId,
    expiresAt: now + SESSION_TTL_MS,
    userAgent: userAgent ?? null,
    createdAt: now,
  });
  dbApi.touchUserLogin(userId, now);
  res.setHeader('Set-Cookie', serializeSessionCookie(token, cookieOpts()));
}

/**
 * A login over a browser that already holds a session retires that session (p13s7codex5 H1):
 * its row is deleted and the streams it holds are closed, whether the same person or another
 * signs in. Otherwise the old row stays live and a stream opened under it keeps delivering the
 * previous person's events, because the new cookie does not change the credential it holds.
 */
export function retireRequestSession(req: Pick<Request, 'headers'>): void {
  const raw = readCookie(typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined, SESSION_COOKIE);
  if (!raw) return;
  const hash = hashSessionToken(raw);
  dbApi.deleteSession(hash);
  closeSessionConnections(hash);
}
