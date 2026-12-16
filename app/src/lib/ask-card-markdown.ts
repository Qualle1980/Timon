/**
 * Safe markdown for the question card: `**bold**` in the preamble and the
 * question text. Uses the same sanitize path as chat bubbles; never raw HTML.
 */
import { mdToSafeHtml } from '@/lib/markdown';

/** Sanitized HTML for a short card line (question or preamble). */
export function askCardHtml(text: string): string {
  if (!text) return '';
  return mdToSafeHtml(text);
}
