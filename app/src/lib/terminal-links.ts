/**
 * Web links in the terminal.
 *
 * xterm's own handler for OSC 8 links asks, then opens an empty window and
 * sends it to the address afterwards: the desktop shell refuses the empty
 * window, so nothing happens. And an address printed as plain text is not a
 * link at all without a provider.
 */

import type { IBuffer, IBufferRange } from '@xterm/xterm';

/** Stops at blanks, quotes, box-drawing frames, CJK punctuation and the `](` of a markdown link. */
const ADDRESS = /https?:\/\/(?:(?!\]\()[^\s"'<>`\\|„“”‘’\u00ab\u00bb\u2500-\u257f\u3000-\u303f\uff00-\uff65])+/gi;
const OPENER: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
/** How far a wrapped line is read around the row asked for: hovering must stay cheap. */
const WRAPPED_ROWS_MAX = 30;

/** Drops what belongs to the sentence or the markdown around an address. */
function trimAddress(found: string): string {
  const depth: Record<string, number> = { '(': 0, '[': 0, '{': 0 };
  let end = 0;
  for (; end < found.length; end++) {
    const char = found[end]!;
    if (char in depth) depth[char]! += 1;
    const opener = OPENER[char];
    if (!opener) continue;
    // A bracket the address did not open closes the text around it.
    if (depth[opener] === 0) break;
    depth[opener]! -= 1;
  }
  return found.slice(0, end).replace(/[.,;:!?*~…]+$/, '');
}

function isWebAddress(url: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/**
 * The plain-text addresses on buffer row `y` (1-based), a line the terminal
 * wrapped being read whole. Positions come from the cells, not from the string:
 * a wide character takes two columns and an accented one may be two code units.
 */
export function webLinksAt(buffer: IBuffer, y: number): { text: string; range: IBufferRange }[] {
  let first = y - 1;
  while (first > y - 1 - WRAPPED_ROWS_MAX && buffer.getLine(first)?.isWrapped) first--;
  let text = '';
  // The cell behind each code unit of `text`.
  const cells: { x: number; y: number; width: number }[] = [];
  for (let row = first; row < y + WRAPPED_ROWS_MAX; row++) {
    const line = buffer.getLine(row);
    if (!line || (row > first && !line.isWrapped)) break;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x)!;
      const width = cell.getWidth();
      if (width === 0) continue; // The second column of a wide character.
      const chars = cell.getChars() || ' ';
      text += chars;
      for (let i = 0; i < chars.length; i++) cells.push({ x: x + 1, y: row + 1, width });
    }
  }
  const links: { text: string; range: IBufferRange }[] = [];
  for (const match of text.matchAll(ADDRESS)) {
    const url = trimAddress(match[0]);
    if (!isWebAddress(url)) continue;
    const start = cells[match.index]!;
    const last = cells[match.index + url.length - 1]!;
    const range = { start: { x: start.x, y: start.y }, end: { x: last.x + last.width - 1, y: last.y } };
    if (range.start.y <= y && range.end.y >= y) links.push({ text: url, range });
  }
  return links;
}

/**
 * Opens an http(s) address on a plain click. Not on another button (the right
 * one opens the menu), nor at the end of a drag that selected text.
 */
export function openWebLink(event: MouseEvent, url: string, selecting: boolean): void {
  if (event.button !== 0 || selecting || !isWebAddress(url)) return;
  window.open(url, '_blank', 'noopener,noreferrer');
}
