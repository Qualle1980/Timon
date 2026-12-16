/**
 * Whether a form preamble bubble (`timon_posted` = `question` / `kanban_plan`)
 * should appear in the thread. The posted message arrives before its card;
 * decide when drawing so history pages and a later-recovered card payload
 * still agree.
 *
 * - `kanban_plan`: always show — SeriesPlanForm has no `message` slot.
 * - `question`: hide only when a question card in the same thread carries
 *   the same message text (shown inside the card). Older cards that were
 *   stored without `message` keep the thread bubble.
 */
export function showFormPreambleInThread(
  via: 'question' | 'kanban_plan',
  preambleText: string,
  cardMessages: readonly (string | null | undefined)[],
): boolean {
  if (via === 'kanban_plan') return true;
  const text = preambleText.trim();
  if (!text) return true;
  return !cardMessages.some((message) => (message ?? '').trim() === text);
}

/** `message` fields of ask_user / AskUserQuestion cards in a thread. */
export function questionCardMessages(
  cards: readonly { tool_name?: string; input?: unknown }[],
): string[] {
  const out: string[] = [];
  for (const card of cards) {
    if (card.tool_name !== 'ask_user' && card.tool_name !== 'AskUserQuestion') continue;
    const input = card.input as { form?: unknown; message?: unknown } | null | undefined;
    if (input?.form) continue;
    if (typeof input?.message === 'string' && input.message.trim()) out.push(input.message);
  }
  return out;
}
