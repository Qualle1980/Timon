/**
 * What the widget host shows while a workspace row is unknown: the last board
 * of the same key (cockpit return), else only the last top bar (another view
 * must not keep another project's cards as if they were current).
 */

export function layoutWhileUnknown<T>(input: {
  key: string | null;
  lastBoard: { key: string; layout: readonly T[] } | null;
  lastTopbar: readonly T[];
}): readonly T[] {
  if (input.key && input.lastBoard?.key === input.key) return input.lastBoard.layout;
  return input.lastTopbar;
}
