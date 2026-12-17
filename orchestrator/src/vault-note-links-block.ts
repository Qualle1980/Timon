/**
 * Marked block Timon owns inside a vault note for automatic project links.
 * The person's text outside the markers is never rewritten.
 */

export const NOTE_LINKS_BLOCK_START = '<!-- timon-note-links:start -->';
export const NOTE_LINKS_BLOCK_END = '<!-- timon-note-links:end -->';

/** One wikilink line inside the block (target without `.md`). */
export function formatNoteLinksBlock(wikilinkTarget: string): string {
  return `${NOTE_LINKS_BLOCK_START}\n[[${wikilinkTarget}]]\n${NOTE_LINKS_BLOCK_END}\n`;
}

/**
 * Replaces Timon's marked block, or appends one when the note has none.
 * Returns null when the markers are broken (start without end, or the reverse).
 */
export function upsertNoteLinksBlock(body: string, wikilinkTarget: string): string | null {
  const block = formatNoteLinksBlock(wikilinkTarget).trimEnd();
  const start = body.indexOf(NOTE_LINKS_BLOCK_START);
  const end = body.indexOf(NOTE_LINKS_BLOCK_END);
  if (start === -1 && end === -1) {
    const base = body.endsWith('\n') ? body : `${body}\n`;
    return `${base}\n${block}\n`;
  }
  if (start === -1 || end === -1 || end < start) return null;
  const afterEnd = end + NOTE_LINKS_BLOCK_END.length;
  return `${body.slice(0, start)}${block}${body.slice(afterEnd).replace(/^\r?\n/, '')}`;
}

/** True when the note already holds Timon's marked block (idempotent skip). */
export function hasNoteLinksBlock(body: string): boolean {
  return body.includes(NOTE_LINKS_BLOCK_START) && body.includes(NOTE_LINKS_BLOCK_END);
}
