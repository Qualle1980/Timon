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

/** The conversation a `context_conversation_moved` payload names, null when it names none. */
export function movedTarget(payload: unknown): string | null {
  const to = payload && typeof payload === 'object' ? (payload as { to?: unknown }).to : null;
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

/**
 * The chat the "current chat" button opens: the owner's current General conversation as the daemon
 * names it at click time, so an old chat leads to the live one after several moves; the direct
 * successor only when the daemon could not say.
 */
export function currentConversationHref(agent: string, current: { id: string } | null | undefined, successor: string): string {
  return chatHref(agent, current?.id ?? successor);
}
