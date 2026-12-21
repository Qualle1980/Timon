/** Foreign mail text is reduced to plain, short, harmless lines before anything stores or shows it. */
import { SNIPPET_MAX } from './types.js';

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** One line: no control or direction-changing characters, collapsed spaces, cut at `max`. */
export function cleanLine(text: string, max: number): string {
  return text.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Tags and entities out of a text that may still hold HTML (Graph's preview is text; this is the second guard). */
export function stripMarkup(text: string): string {
  return text
    .replace(/<(script|style|head)[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'");
}

/** Like `stripMarkup`, with a line break where the HTML starts a new line: for a text that is read as a whole. */
export function markupToLines(html: string): string {
  return stripMarkup(html.replace(/\s+/g, ' ').replace(/<(?:br|\/?p|\/?div|\/?tr|\/?li|\/?h[1-6])\b[^>]*>/gi, '\n'));
}

export const snippetOf = (text: string): string => cleanLine(stripMarkup(text), SNIPPET_MAX);

/** A text of several lines: control and direction-changing characters out, line breaks kept (at most two empty lines in a row). */
export function cleanBlock(text: string, max: number): string {
  return text.replace(/\r\n?/g, '\n').replace(CONTROL, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}

/** A plain address of one mailbox: no name, no angle brackets, no list, no space or line break. */
export const MAIL_ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
export const isMailAddress = (value: string): boolean => value.length <= 254 && MAIL_ADDRESS.test(value);
