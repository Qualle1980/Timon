'use client';

/**
 * Lets a page hide the decorative texture of the per-account backdrop while
 * it is mounted, keeping the chosen colour or photo.
 *
 * A dense page (the projects grid) reads its cards over the pattern: there
 * the texture is noise behind content, not decoration. The backdrop portal
 * lives on `document.body`, outside the page's tree, so the page marks the
 * body and the stylesheet drops the pattern's SVG (`globals.css`).
 */
import { useEffect } from 'react';

export const PLAIN_BACKDROP_ATTRIBUTE = 'data-plain-backdrop';

/** Pages holding the mark: two mounted at once must not unmark each other. */
let holders = 0;

/** Marks the body; returns the release. Exposed for the tests. */
export function holdPlainBackdrop(body: HTMLElement): () => void {
  holders += 1;
  body.setAttribute(PLAIN_BACKDROP_ATTRIBUTE, '');
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders -= 1;
    if (holders === 0) body.removeAttribute(PLAIN_BACKDROP_ATTRIBUTE);
  };
}

export function usePlainBackdrop(): void {
  useEffect(() => holdPlainBackdrop(document.body), []);
}
