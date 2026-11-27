/**
 * P13 S2-2a — the General's HTTP routes (design Kap. 2 "HTTP", 2.3).
 *
 * Every route: only a person (session or paired device) and only the owner of the instance.
 * Mission, daemon and plugin tokens are refused even when they carry the owner's identity;
 * a foreign turn reads as not there (404). With `TIMON_GENERAL=off` every route answers 404.
 */
import type { Request, Response, Router } from 'express';
import { apiError } from '../../api-error.js';
import { generalStore } from '../../db.js';
import { generalMode, submit, turnOf, type SubmitResult } from '../../general-port.js';
import type { TurnReceiptRow } from '../../general/store.js';
import type { Surface } from '../../general/types.js';
import { isPersonAuth } from '../../users/identity.js';

const SURFACES: ReadonlySet<Surface> = new Set<Surface>(['desktop', 'mobile', 'voice', 'cli', 'telegram']);

/** The person behind the request, or an answer already sent (off / not a person). */
function personOf(req: Request, res: Response): string | null {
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

/** What a client sees of a receipt (never the fingerprint or the key). */
export function turnView(t: TurnReceiptRow): Record<string, unknown> {
  return {
    id: t.id, kind: t.kind, state: t.state, surface: t.surface, missionId: t.missionId,
    userEventId: t.userEventId, answerEventId: t.answerEventId, outcome: t.outcome, error: t.error,
    mergedInto: t.mergedInto, createdAt: t.createdAt, updatedAt: t.updatedAt,
  };
}

function sendFailure(res: Response, r: Extract<SubmitResult, { ok: false }>): void {
  switch (r.code) {
    case 'general_off': res.status(404).json(apiError('general_off', r.message)); return;
    case 'not_person': res.status(403).json(apiError('general_not_person', r.message)); return;
    case 'input_invalid': res.status(400).json(apiError('general_input_invalid', r.message)); return;
    case 'no_main_seat': res.status(409).json(apiError('general_no_main_seat', r.message)); return;
    case 'fingerprint_conflict': res.status(409).json(apiError('general_fingerprint_conflict', r.message)); return;
    case 'busy': res.status(503).json(apiError('general_busy', r.message)); return;
  }
}

export function registerGeneralRoutes(app: Router): void {
  app.post('/api/general/submit', async (req, res) => {
    const userId = personOf(req, res);
    if (!userId) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const surface = typeof body.surface === 'string' && SURFACES.has(body.surface as Surface) ? body.surface as Surface : null;
    // Only a plain integer: no coercion of objects, booleans or arrays (p13s22codex1).
    const replyTo = body.replyTo == null ? null : typeof body.replyTo === 'number' ? body.replyTo : NaN;
    if (!surface || typeof body.text !== 'string' || typeof body.idempotencyKey !== 'string'
      || (replyTo !== null && !(Number.isSafeInteger(replyTo) && replyTo > 0))) {
      res.status(400).json(apiError('general_input_invalid', 'text, idempotencyKey and a known surface are required'));
      return;
    }
    const r = await submit({
      actor: { person: true, userId }, surface, text: body.text, idempotencyKey: body.idempotencyKey, replyTo,
    });
    if (!r.ok) { sendFailure(res, r); return; }
    const turn = generalStore.getTurn(r.turnId)!;
    res.status(r.duplicate ? 200 : 202).json({ generalId: r.generalId, duplicate: r.duplicate, turn: turnView(turn) });
  });

  app.get('/api/general/turns/:id', (req, res) => {
    const userId = personOf(req, res);
    if (!userId) return;
    const t = turnOf(userId, req.params.id);
    if (!t) { res.status(404).json(apiError('general_turn_not_found', 'no such turn')); return; }
    res.json({ turn: turnView(t) });
  });

  app.get('/api/general/state', (req, res) => {
    const userId = personOf(req, res);
    if (!userId) return;
    const instance = generalStore.getInstanceByOwner(userId);
    if (!instance) { res.json({ mode: generalMode(), instance: null, openTurns: [] }); return; }
    res.json({
      mode: generalMode(),
      instance: {
        id: instance.id, conversationMissionId: instance.conversationMissionId,
        inflightTurnId: instance.inflightTurnId, createdAt: instance.createdAt,
      },
      openTurns: generalStore.listInbox(instance.id).map(turnView),
    });
  });
}
