/**
 * Where the caret sits in a `/token`, and what inserting it gives.
 *
 * The autocomplete popup only opened for an input equal to exactly `/xxx`:
 * typing `/` mid-sentence did nothing. The rule is now positional — a slash
 * that OPENS A WORD, wherever it is — and the insertion only touches the span
 * of that token.
 *
 * Worth knowing: opening the menu mid-sentence is a TYPING aid. The skill
 * expansion stays anchored at the start of the message
 * (`orchestrator/src/slash.ts`): a mid-sentence `/id` is written, not run.
 * That is deliberate — recognising a `/token` anywhere would run a skill's
 * gated `!`cmd`` blocks on a mere `and/or`.
 */

/** The token the caret is composing, if it is composing one. */
export type SlashSpan = {
  /** What follows the slash, lower-cased — the filter query. */
  query: string;
  /** Index of the slash itself, left bound of the replacement. */
  start: number;
};

export function slashSpanAt(input: string, caret: number): SlashSpan | null {
  const upto = input.slice(0, Math.max(0, Math.min(caret, input.length)));
  const m = /(?:^|\s)\/([a-z0-9._:-]*)$/i.exec(upto);
  if (!m) return null;
  return { query: m[1]!.toLowerCase(), start: upto.length - m[1]!.length - 1 };
}

/** The text after insertion, and where to put the caret. Replaces ONLY the
 *  token: the rest of the sentence, before and after, is left intact. */
export function applySlash(
  input: string, caret: number, span: SlashSpan, id: string,
): { text: string; caret: number } {
  const end = Math.max(0, Math.min(caret, input.length));
  const inserted = `/${id} `;
  return {
    text: input.slice(0, span.start) + inserted + input.slice(end),
    caret: span.start + inserted.length,
  };
}

/**
 * Commands the provider CLI answers itself (not skills, so not in the skill list). Typed
 * exactly, Enter sends them as typed (LT8 L8-4: `/context` became `/ahmad-context`).
 */
export const CLI_BUILTIN_SLASH_COMMANDS: readonly string[] = Object.freeze([
  'clear', 'compact', 'context', 'cost', 'help', 'memory', 'model', 'status', 'usage',
]);

export type SlashEnterDecision =
  | { kind: 'send-as-typed' }
  | { kind: 'accept'; id: string };

/**
 * What Enter does while the slash popup is open.
 *
 * An exact known command (e.g. `/context`) is sent as typed — the popup must
 * not rewrite it to a longer sibling (`/ahmad-context`). A partial query takes
 * the highlighted suggestion. Arrow/Tab picking always takes that suggestion.
 */
export function slashEnterDecision(input: {
  query: string;
  knownIds: readonly string[];
  suggestionIds: readonly string[];
  selectedIndex: number;
  /** True after ArrowUp/ArrowDown moved the highlight. */
  selectionMoved: boolean;
}): SlashEnterDecision {
  const selected = input.suggestionIds[input.selectedIndex];
  if (input.selectionMoved && selected) return { kind: 'accept', id: selected };
  const q = input.query.toLowerCase();
  if (input.knownIds.some((id) => id.toLowerCase() === q)) {
    return { kind: 'send-as-typed' };
  }
  if (selected) return { kind: 'accept', id: selected };
  return { kind: 'send-as-typed' };
}
