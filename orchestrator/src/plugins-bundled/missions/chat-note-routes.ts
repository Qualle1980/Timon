/**
 * Lines of a conversation that no agent receives: what the person writes to the
 * assistant beside Timon, and what the assistant writes for them to read.
 *
 * Stored as `chat_note` events, not `user` ones, on purpose: everything that
 * reads `user` events as input (titles, replay after a compaction or a backend
 * switch, evaluations, the observer, notifications, request replies) must never
 * see them, and a type of its own guarantees it.
 */
import type express from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { assistantWritingLeft, setAssistantWriting } from '../../assistant-writing.js';
import { bus } from '../../bus.js';
import { composeChatTurn, persistChatAttachments, type SkippedAttachment } from '../../chat-attachments.js';
import { dbApi } from '../../db.js';
import { forbidden, isPersonAuth, viewerFromRequest, type RequestAuth } from '../../users/identity.js';
import { scopedDb } from '../../users/scoped-db.js';
import { ASSISTANT_ORIGIN } from '../../user-origin.js';

const MAX_TEXT = 20_000;

/** A follow-up turn written as the assistant (`POST /api/agents/:id/send`): text only. */
export const AssistantTurnSchema = z.object({
  input: z.string().max(MAX_TEXT).refine((text) => text.trim() !== ''),
  as_assistant: z.literal(true),
}).strict();

const NoteSchema = z.object({
  text: z.string().max(MAX_TEXT),
  as_assistant: z.boolean().optional(),
  images: z.array(z.object({ media_type: z.string().max(100), data: z.string() })).max(20).optional(),
  attachments: z.array(z.unknown()).max(20).optional(),
  /** Long clipboard pastes the composer pulled out of the text. */
  pasted: z.array(z.unknown()).max(20).optional(),
}).strict();

const WritingSchema = z.object({ as_assistant: z.literal(true), writing: z.boolean() }).strict();

/**
 * Who may sign a line with the assistant's name: the operator's own CLI or a
 * person. Never a token issued to a mission (the General's included) or a plugin.
 */
export function mayWriteAsAssistant(auth: RequestAuth | undefined): boolean {
  if (!auth) return false;
  return auth.kind !== 'api-token' || (!auth.missionId && !auth.actorId);
}

export function registerChatNoteRoutes(app: express.IRouter): void {
  app.get('/api/missions/:id/writing', (req, res) => {
    const mission = scopedDb(viewerFromRequest(req)).getMission(req.params.id as string);
    if (!mission) {
      res.status(404).json(apiError('mission_not_found', 'mission not found'));
      return;
    }
    res.json({ left_ms: assistantWritingLeft(mission.id) });
  });

  app.post('/api/missions/:id/writing', (req, res) => {
    if (!mayWriteAsAssistant(req.auth)) {
      forbidden(req, res, { kind: 'scope', reason: 'an agent cannot write as the assistant' });
      return;
    }
    const parsed = WritingSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(apiError('invalid_request', 'expected { as_assistant: true, writing: boolean }'));
      return;
    }
    const mission = scopedDb(viewerFromRequest(req)).getMission(req.params.id as string);
    if (!mission) {
      res.status(404).json(apiError('mission_not_found', 'mission not found'));
      return;
    }
    setAssistantWriting(mission.id, parsed.data.writing);
    res.json({ ok: true, left_ms: assistantWritingLeft(mission.id) });
  });

  app.post('/api/missions/:id/notes', (req, res) => {
    const parsed = NoteSchema.safeParse(req.body ?? {});
    const asAssistant = (req.body as { as_assistant?: unknown } | undefined)?.as_assistant === true;
    // Who may write comes before what was written.
    if (asAssistant ? !mayWriteAsAssistant(req.auth) : !isPersonAuth(req.auth)) {
      forbidden(req, res, {
        kind: 'scope',
        reason: asAssistant ? 'an agent cannot write as the assistant' : 'only a signed-in person can write to the assistant',
      });
      return;
    }
    if (!parsed.success) {
      res.status(400).json(apiError('invalid_request', `expected { text: string } of ${MAX_TEXT} characters at most`));
      return;
    }
    const mission = scopedDb(viewerFromRequest(req)).getMission(req.params.id as string);
    if (!mission) {
      res.status(404).json(apiError('mission_not_found', 'mission not found'));
      return;
    }
    const { images, attachments } = parsed.data;
    const skipped: SkippedAttachment[] = [];
    const files = persistChatAttachments(mission.id, attachments, skipped);
    // As in a normal message: a file is named by its path, a picture travels in the event.
    const turn = composeChatTurn({ expanded: parsed.data.text.trim() }, files, parsed.data.pasted);
    if (!turn.text.trim() && !images?.length) {
      res.status(400).json({ ...apiError('input_required', 'nothing to keep'), skipped_attachments: skipped });
      return;
    }
    const content = images?.length
      ? [
        ...(turn.text ? [{ type: 'text', text: turn.text }] : []),
        ...images.map((image) => ({ type: 'image', source: { type: 'base64', ...image } })),
      ]
      : turn.text;
    const origin = {
      ...(asAssistant ? ASSISTANT_ORIGIN : {}),
      ...(turn.presentation ? { presentation: turn.presentation } : {}),
    };
    const row = dbApi.insertEvent(mission.id, 'chat_note', {
      type: 'chat_note',
      message: { role: 'user', content },
      ...(Object.keys(origin).length ? { origin } : {}),
      ...(asAssistant ? {} : { to: 'assistant' }),
    });
    // The stored payload, secrets masked, is what a reload will show too.
    bus.publish({
      kind: 'event', missionId: mission.id, type: 'chat_note', timestamp: row.timestamp,
      payload: JSON.parse(row.payload) as unknown, id: row.id,
    });
    if (asAssistant) setAssistantWriting(mission.id, false);
    res.status(201).json({
      ok: true, event_id: row.id, ...(skipped.length ? { skipped_attachments: skipped } : {}),
    });
  });
}
