/**
 * The General's quiet ending: a model cannot end a turn without writing something, so it writes this
 * one word when the person has nothing to know or decide. The event is stored and traced like any
 * answer, marked `timon_silent`; the chat draws nothing for it and it rings nothing.
 */
export const SILENT_ANSWER = 'NO_UPDATE';

type Block = { type?: unknown; text?: unknown };

/** Whether an `assistant` event says {@link SILENT_ANSWER} and nothing else (thinking aside). */
export function isSilentAnswer(payload: unknown): boolean {
  const p = payload as { parent_tool_use_id?: unknown; message?: { content?: unknown } } | null;
  const content = p?.message?.content;
  if (p?.parent_tool_use_id || !Array.isArray(content)) return false;
  let text = '';
  for (const block of content as Block[]) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
    else if (block?.type !== 'thinking' && block?.type !== 'redacted_thinking') return false;
  }
  return text.trim() === SILENT_ANSWER;
}
