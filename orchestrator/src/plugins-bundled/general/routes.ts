/**
 * P13 S2-2a — the General's HTTP routes (design Kap. 2 "HTTP", 2.3).
 *
 * Every route: only a person (session or paired device) and only the owner of the instance.
 * Mission, daemon and plugin tokens are refused even when they carry the owner's identity;
 * a foreign turn reads as not there (404). With `TIMON_GENERAL=off` every route answers 404.
 */
import type { Request, Response, Router } from 'express';
import { apiError } from '../../api-error.js';
import { skippedAttachmentsField } from '../../chat-attachments.js';
import { generalStore } from '../../db.js';
import { generalMode, submit, turnOf, type SubmitResult } from '../../general-port.js';
import { turnView } from '../../general/store.js';
import type { Surface } from '../../general/types.js';
import { isPersonAuth } from '../../users/identity.js';
import { liveAuthCheck, sessionHashOf, type LiveAuthCheck } from '../../users/live-auth.js';
import { generalStreamHandler } from './stream.js';

const SURFACES: ReadonlySet<Surface> = new Set<Surface>(['desktop', 'mobile', 'voice', 'cli', 'telegram']);

/** The person behind the request, or an answer already sent (off / not a person). */
export function personOf(req: Request, res: Response): string | null {
  if (generalMode() === 'off') {
    res.status(404).json(apiError('general_off', 'the General is switched off'));
    return null;
  }
  if (!isPersonAuth(req.auth) || !req.auth.user) {
    res.status(403).json(apiError('general_not_person', 'only the signed-in person may use the General'));
    return null;
  }
  return req.auth.user.id;
}

/**
 * The person the page believes it is talking for (p13s7codex3 H2). A tab still showing the previous
 * account names that account; after a sign-in elsewhere its cookie is the new person's, so a write or
 * a stream it starts would run under the wrong person. Absent: no check (CLI, older clients).
 * Returns false when an answer was sent (400 malformed, 409 another person).
 */
export function expectedPersonOk(raw: unknown, userId: string, res: Response): boolean {
  if (raw === undefined || raw === null) return true;
  if (typeof raw !== 'string' || !raw) {
    res.status(400).json(apiError('general_input_invalid', 'expectedPersonId must be a non-empty string'));
    return false;
  }
  if (raw !== userId) {
    res.status(409).json(apiError('general_person_changed', 'another person is signed in now'));
    return false;
  }
  return true;
}

/**
 * `?person=` of a read (p13s7codex4 H1, M3, M4): the person the page shows. An answer for the person
 * signed in now never reaches a page of another one; it reloads instead. Absent: no check.
 */
export function queryPersonOk(req: Request, userId: string, res: Response): boolean {
  const raw = req.query?.person;
  return expectedPersonOk(raw === undefined ? undefined : typeof raw === 'string' ? raw : '', userId, res);
}

export interface GeneralRouteDeps {
  /** How the stream asks again who the request's credential names (tests replace it). */
  streamAuth?: (req: Request) => LiveAuthCheck;
}

function sendFailure(res: Response, r: Extract<SubmitResult, { ok: false }>): void {
  switch (r.code) {
    case 'general_off': res.status(404).json(apiError('general_off', r.message)); return;
    case 'not_person': res.status(403).json(apiError('general_not_person', r.message)); return;
    case 'input_invalid': res.status(400).json(apiError('general_input_invalid', r.message)); return;
    case 'no_main_seat': res.status(409).json(apiError('general_no_main_seat', r.message)); return;
    case 'fingerprint_conflict': res.status(409).json(apiError('general_fingerprint_conflict', r.message)); return;
    case 'busy': res.status(503).json(apiError('general_busy', r.message)); return;
    case 'attachments_unsupported': res.status(400).json(apiError('attachments_unsupported', r.message)); return;
  }
}

export function registerGeneralRoutes(app: Router, deps: GeneralRouteDeps = {}): void {
  const streamAuth = deps.streamAuth ?? liveAuthCheck;
  app.post('/api/general/submit', async (req, res) => {
    const userId = personOf(req, res);
    if (!userId) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!expectedPersonOk(body.expectedPersonId, userId, res)) return;
    const surface = typeof body.surface === 'string' && SURFACES.has(body.surface as Surface) ? body.surface as Surface : null;
    // Only a plain integer: no coercion of objects, booleans or arrays (p13s22codex1).
    const replyTo = body.replyTo == null ? null : typeof body.replyTo === 'number' ? body.replyTo : NaN;
    const mode = body.mode == null ? undefined : body.mode === 'message' || body.mode === 'steer' ? body.mode : null;
    const attachments = body.attachments == null ? undefined : Array.isArray(body.attachments) ? body.attachments as unknown[] : null;
    if (!surface || typeof body.text !== 'string' || typeof body.idempotencyKey !== 'string' || mode === null || attachments === null
      || (replyTo !== null && !(Number.isSafeInteger(replyTo) && replyTo > 0))) {
      res.status(400).json(apiError('general_input_invalid', 'text, idempotencyKey and a known surface are required'));
      return;
    }
    const r = await submit({
      actor: { person: true, userId }, surface, text: body.text, idempotencyKey: body.idempotencyKey, replyTo, mode, attachments,
    });
    if (!r.ok) { sendFailure(res, r); return; }
    const turn = generalStore.getTurn(r.turnId)!;
    res.status(r.duplicate ? 200 : 202).json({
      generalId: r.generalId, personId: userId, duplicate: r.duplicate, turn: turnView(turn), ...skippedAttachmentsField(r.skipped ?? []),
    });
  });

  app.get('/api/general/turns/:id', (req, res) => {
    const userId = personOf(req, res);
    if (!userId) return;
    if (!queryPersonOk(req, userId, res)) return;
    const t = turnOf(userId, req.params.id);
    if (!t) { res.status(404).json(apiError('general_turn_not_found', 'no such turn')); return; }
    res.json({ personId: userId, turn: turnView(t) });
  });

  app.get('/api/general/state', (req, res) => {
    const userId = personOf(req, res);
    if (!userId) return;
    if (!queryPersonOk(req, userId, res)) return;
    // Read the cursor first: an event written while the rest is read is replayed, never lost (2.3).
    const cursor = generalStore.eventCursor(userId);
    const instance = generalStore.getInstanceByOwner(userId);
    // `personId`: the app keys this browser's chat history by the verified person (p13s7codex1 H1).
    if (!instance) { res.json({ mode: generalMode(), cursor, personId: userId, instance: null, openTurns: [] }); return; }
    res.json({
      mode: generalMode(),
      cursor,
      personId: userId,
      instance: {
        id: instance.id, conversationMissionId: instance.conversationMissionId,
        inflightTurnId: instance.inflightTurnId, createdAt: instance.createdAt,
      },
      openTurns: generalStore.listInbox(instance.id).map(turnView),
    });
  });

  app.get('/api/general/stream', (req, res) => {
    const userId = personOf(req, res);
    if (!userId) return;
    if (!queryPersonOk(req, userId, res)) return;
    generalStreamHandler(req, res, userId, {
      currentUser: streamAuth(req),
      sessionHash: req.auth?.kind === 'session' ? sessionHashOf(req) : null,
    });
  });
}
