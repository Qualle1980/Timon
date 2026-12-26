/**
 * An answer in the chat reaches the phone while the app is closed there.
 *
 * Two lines count: what the assistant beside Timon writes (`chat_note`), and the end of a turn the
 * person asked the General for, the same rule as the "mission finished" sound (`sse.ts`): never a
 * wake-up, a worker's return or a quiet ending.
 *
 * Subscriptions are not tied to an account, so an answer is only sent on an install that one person
 * uses: on a shared one it would land on everybody's devices.
 */
import type { BusEvent } from '../../bus.js';
import { dbApi } from '../../db.js';
import { isGeneralConversation } from '../../general-conversation.js';
import { ASSISTANT_NAME } from '../../user-origin.js';

const MAX_BODY = 180;

export type ReplyPush = { missionId: string; title: string; body: string };

/** Markdown reads badly in a system notification: plain words, cut at a word. */
export function replyExcerpt(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(#{1,6}|[-*>])\s+/gm, '')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= MAX_BODY) return plain;
  const cut = plain.slice(0, MAX_BODY);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), MAX_BODY - 40)).trimEnd()}…`;
}

function noteText(payload: unknown): string | null {
  const p = payload as { origin?: { kind?: unknown }; message?: { content?: unknown } } | null;
  if (p?.origin?.kind !== 'assistant') return null;
  return typeof p.message?.content === 'string' ? p.message.content : null;
}

/** What to send for this bus event, or null when the person has nothing to read. */
export function replyPushOf(ev: BusEvent): ReplyPush | null {
  let title: string;
  let text: string | null;
  if (ev.kind === 'event' && ev.type === 'chat_note') {
    title = ASSISTANT_NAME;
    text = noteText(ev.payload);
  } else if (ev.kind === 'turn_complete' && ev.outcome !== 'failed' && ev.outcome !== 'cancelled') {
    const mission = dbApi.getMission(ev.missionId);
    if (!mission || mission.task_id || !isGeneralConversation(ev.missionId)) return null;
    if (dbApi.lastInputNotByPerson(ev.missionId) || dbApi.lastAnswerSilent(ev.missionId)) return null;
    title = mission.agent_name;
    text = dbApi.lastAnswerText(ev.missionId);
  } else return null;
  const body = replyExcerpt(text ?? '');
  if (!body || dbApi.countUsersInUse() > 1) return null;
  return { missionId: ev.missionId, title, body };
}
