/**
 * Cards signed as the assistant. The name and the orange are the chat's
 * (`assistant-chat.ts`, the avatar in `chat-client.tsx`). The sender is a
 * flag from the daemon, never a name parsed out of the title.
 */
import { ASSISTANT_NAME } from '@/lib/assistant-chat';

/** The chat avatar's orange. */
export const ASSISTANT_COLOR = '#D97757';
/** One calm pulse of the ring. */
export const ASSISTANT_RING_MS = 1500;
/** Waiting assistant cards shown before the "more" line. */
export const ASSISTANT_VISIBLE = 3;

export { ASSISTANT_NAME };

export type AssistantCardFields = {
  type: string;
  urgent: number;
  created_at: number;
  as_assistant?: number | boolean | null;
  read_at?: number | null;
  dismissed_at?: number | null;
};

export function isAssistantCard(n: { as_assistant?: number | boolean | null }): boolean {
  return n.as_assistant === 1 || n.as_assistant === true;
}

/** Urgent and waiting on the person: the card that goes to the top and can blink. */
export function isAssistantAttention(n: { as_assistant?: number | boolean | null; type: string; urgent?: number }): boolean {
  return isAssistantCard(n) && n.type === 'action_required' && n.urgent === 1;
}

export type RingMode = 'blink' | 'steady' | 'none';

/** Blink until the card has been opened. A dismissed card is gone. */
export function assistantRingMode(n: AssistantCardFields): RingMode {
  if (!isAssistantAttention(n) || n.dismissed_at != null) return 'none';
  return n.read_at != null ? 'steady' : 'blink';
}

/**
 * The bell blinks while the centre is closed and at least one card would.
 * `reduced` draws a steady thick ring instead.
 */
export function bellRingMode(unseen: number, open: boolean): RingMode {
  if (unseen <= 0 || open) return 'none';
  return 'blink';
}

/** Every waiting assistant card first (a dismissed one is not waiting), the rest in the given order. */
export function waitingFirst<T extends AssistantCardFields>(rows: readonly T[]): T[] {
  const { head } = presentNotifications(rows.filter((row) => row.dismissed_at == null), true);
  return [...head, ...rows.filter((row) => !head.includes(row))];
}

/**
 * Only the ring changes. Reduced motion is a thicker steady ring, no animation.
 * The ring is inset: a scrolling list clips whatever is drawn outside a card.
 */
export function ringClass(mode: RingMode, reduced: boolean): string {
  if (mode === 'none') return '';
  if (mode === 'steady' || reduced) return 'shadow-[inset_0_0_0_3px_#D97757]';
  return 'animate-assistant-ring shadow-[inset_0_0_0_2px_#D97757] motion-reduce:animate-none motion-reduce:shadow-[inset_0_0_0_3px_#D97757]';
}

export function shownRing(mode: RingMode, reduced: boolean): RingMode {
  if (mode === 'blink' && reduced) return 'steady';
  return mode;
}

export type Presented<T> = { head: T[]; hidden: number; rest: T[] };

/**
 * Attention cards first, newest first, at most three unless `expanded`.
 * Everything else keeps the order the daemon sent.
 */
export function presentNotifications<T extends AssistantCardFields>(rows: readonly T[], expanded: boolean): Presented<T> {
  const attention: T[] = [];
  const rest: T[] = [];
  for (const row of rows) (isAssistantAttention(row) ? attention : rest).push(row);
  attention.sort((a, b) => b.created_at - a.created_at);
  const cap = expanded ? attention.length : Math.min(ASSISTANT_VISIBLE, attention.length);
  return { head: attention.slice(0, cap), hidden: attention.length - cap, rest };
}

/** Tells the daemon the person opened the card. The stamp is `read_at`. */
export function markAssistantSeen(id: string): void {
  void fetch(`/api/ui/notifications/${encodeURIComponent(id)}/read`, { method: 'POST', cache: 'no-store' }).catch(() => undefined);
}
