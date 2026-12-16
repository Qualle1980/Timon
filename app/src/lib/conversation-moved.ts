/**
 * The General's conversation moved to a new one (its handoff, a compaction, or a new chat the
 * person opened): Timon closed the old conversation and opened another (owner decision
 * 2026-12-08). The old chat stays readable, read-only, with a way to the current one; the window
 * that shows it follows the move on its own.
 */
import { chatHref } from './chat-island-params';

/** The global stream's event: the owner's General conversation `from` moved to `to`. */
export const CONVERSATION_MOVED_SSE_EVENT = 'general_conversation_moved';

/** The thread event of the old conversation, its last word. */
export const CONVERSATION_MOVED_EVENT = 'context_conversation_moved';

/** The conversation a `context_conversation_moved` payload names (any reason), null when it names none. */
export function movedTarget(payload: unknown): string | null {
  const to = payload && typeof payload === 'object' ? (payload as { to?: unknown }).to : null;
  return typeof to === 'string' && to.trim() !== '' ? to : null;
}

/**
 * The conversation a move LOCKS: the target of a real handover, null for a person's own new chat
 * (`person_new_chat`). That one only pauses the old chat: it stays writable, and a message of the
 * person into it takes the General's place back (daemon: `claimGeneralConversation`). Applies to
 * old events from the thread as well as to live ones.
 */
export function lockingMoveTarget(payload: unknown): string | null {
  const reason = payload && typeof payload === 'object' ? (payload as { reason?: unknown }).reason : null;
  return reason === 'person_new_chat' ? null : movedTarget(payload);
}

/**
 * The successor a cached (or otherwise restored) conversation opens as read-only with
 * `ConversationMovedBar` (live test 7, L7-5). Absent or empty: the composer stays.
 */
export function cachedMovedTo(state: { movedTo?: string | null } | null | undefined): string | null {
  const to = state?.movedTo;
  return typeof to === 'string' && to.trim() !== '' ? to : null;
}

/**
 * Where the window on `current` goes after a move: the new chat when it shows the conversation that
 * moved, null otherwise (another chat or page is never pulled away). A malformed payload moves nothing.
 */
export function followConversationMove(payload: unknown, current: string): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const { agent, from, to } = payload as { agent?: unknown; from?: unknown; to?: unknown };
  if (typeof agent !== 'string' || typeof from !== 'string' || typeof to !== 'string' || !agent || !to) return null;
  let url: URL;
  try { url = new URL(current); } catch { return null; }
  if (url.pathname !== '/chat' || url.searchParams.get('mission') !== from) return null;
  return chatHref(agent, to);
}

/** What a live `context_conversation_moved` does in the chat that just saw it. */
export type LiveConversationMoveFollow =
  | { action: 'navigate'; href: string }
  | { action: 'bind'; missionId: string };

/**
 * Live follow of a conversation move (live test 7, L7-2): navigate only when the page itself is
 * `/chat` showing the old mission (same rule as {@link followConversationMove}); in any other host
 * that is bound to that mission (embedded /general, forced, compact) bind the successor in place;
 * another mission on screen does nothing.
 */
export function liveConversationMoveFollow(
  payload: unknown,
  currentUrl: string,
  boundMissionId: string | null | undefined,
): LiveConversationMoveFollow | null {
  if (!payload || typeof payload !== 'object') return null;
  const { agent, from, to } = payload as { agent?: unknown; from?: unknown; to?: unknown };
  if (typeof agent !== 'string' || typeof from !== 'string' || typeof to !== 'string' || !agent || !from || !to) {
    return null;
  }
  const href = followConversationMove(payload, currentUrl);
  if (href) return { action: 'navigate', href };
  if (boundMissionId === from) return { action: 'bind', missionId: to };
  return null;
}

/**
 * The chat the "current chat" button opens: the owner's current General conversation as the daemon
 * names it at click time, so an old chat leads to the live one after several moves; the direct
 * successor only when the daemon could not say.
 */
export function currentConversationHref(agent: string, current: { id: string } | null | undefined, successor: string): string {
  return chatHref(agent, current?.id ?? successor);
}

/** What the "current chat" button needs: the daemon's answer, and the two ways to show a chat. */
export interface CurrentConversationOpener {
  /** The owner's current conversation (`fetchLatestMission`). */
  latest(agent: string): Promise<{ id: string } | null | undefined>;
  /** Binds a conversation in the chat that shows the old one, as a pick in its rail does. */
  bind?(missionId: string): void;
  /** Opens a chat address (`openChat`). */
  navigate(href: string): void;
}

/**
 * The "current chat" button. A chat that can bind another conversation itself does so: a pick in
 * its rail binds in place and pins the address bar without telling the router, so the router may
 * still hold the very address the button asks for, and a history push to it changed nothing on
 * screen (live test 6, L6-3: the button did nothing, twice). Only a chat that cannot bind
 * navigates.
 */
export async function openCurrentConversation(agent: string, successor: string, opener: CurrentConversationOpener): Promise<void> {
  const current = await opener.latest(agent);
  const target = current?.id ?? successor;
  if (opener.bind) opener.bind(target);
  else opener.navigate(currentConversationHref(agent, current, successor));
}
