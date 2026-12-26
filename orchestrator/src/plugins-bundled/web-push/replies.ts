/**
 * An answer in the chat reaches the phone while the app is closed there.
 *
 * Two lines count: what the assistant beside Timon writes (`chat_note`), and the end of a turn the
 * person asked the General for, the same rule as the "mission finished" sound (`sse.ts`): never a
 * wake-up, a worker's return or a quiet ending. So does a question the General asks in the chat
 * (`questionPushOf`): it stops the work, and the person may not be sitting in front of the card.
 *
 * Subscriptions are not tied to an account, so an answer is only sent on an install that one person
 * uses: on a shared one it would land on everybody's devices.
 */
import type { BusEvent } from '../../bus.js';
import { dbApi } from '../../db.js';
import { isGeneralConversation } from '../../general-conversation.js';
import type { QuestionBusEvent } from '../../question-bus.js';
import { ASSISTANT_NAME } from '../../user-origin.js';

const MAX_BODY = 180;

export type ReplyPush = {
  missionId: string;
  title: string;
  body: string;
  /** Who receives what the person types into the notification; absent = it offers no text field. */
  answerTo?: 'assistant' | 'agent';
  /** Replaces the tag of the conversation: a question must outlive the next answer. */
  tag?: string;
};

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
  let answerTo: ReplyPush['answerTo'] = 'agent';
  if (ev.kind === 'event' && ev.type === 'chat_note') {
    title = ASSISTANT_NAME;
    answerTo = 'assistant';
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
  return { missionId: ev.missionId, title, body, answerTo };
}

export const questionTag = (id: string): string => `timon-question-${id}`;

/**
 * The question card of a General conversation. Only the attended ones (`expiresAt` null): a card that
 * expires already raises an `action_required` notification. A message answers one question, so a card
 * with several is only announced.
 */
export function questionPushOf(ev: QuestionBusEvent): ReplyPush | null {
  if (ev.type !== 'pending' || ev.question.kind !== 'question' || ev.question.expiresAt !== null) return null;
  const { id, missionId, agent, input } = ev.question;
  const mission = dbApi.getMission(missionId);
  if (!mission || mission.task_id || !isGeneralConversation(missionId) || dbApi.countUsersInUse() > 1) return null;
  const { questions } = input as { questions?: Array<{ question?: unknown; options?: Array<{ label?: unknown }> | null }> };
  const first = questions?.[0];
  if (!questions || typeof first?.question !== 'string') return null;
  const options = (first.options ?? []).flatMap((o, i) => (typeof o?.label === 'string' ? [`${i + 1}. ${replyExcerpt(o.label)}`] : []));
  return {
    missionId,
    title: agent,
    body: [replyExcerpt(first.question), ...options].join('\n'),
    tag: questionTag(id),
    ...(questions.length === 1 ? { answerTo: 'agent' as const } : {}),
  };
}
