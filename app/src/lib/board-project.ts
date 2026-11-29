'use client';

/**
 * The project the `/general` board is focused on, chosen once for the whole
 * board instead of once per widget.
 *
 * It lives in `?focus=<slug>`, not in `?project=`: the app already reads
 * `?project=` on every view and folds it into the layout key
 * (`lib/workspace-route.ts`), so each project would get a layout of its own,
 * and a widget moved for one project would sit at its old place for the next.
 * With `?focus=` there is one board for all projects; only what the widgets
 * show changes. No parameter means all projects: the widgets behave as they
 * do anywhere else.
 *
 * Each widget that follows a project asks, in this order: the chat's project
 * (in a chat's rail), then the board's, then its own pick.
 */

import { usePathname, useSearchParams } from 'next/navigation';

/** The one view whose board has a project of its own. */
export const BOARD_VIEW = '/general';
export const FOCUS_PARAM = 'focus';
/** The last pick, per browser and per machine, so the menu entry returns to it. */
export const BOARD_FOCUS_KEY = 'timon.general.focus';

type Params = Pick<URLSearchParams, 'get'>;

/** The board's project read from the address; null outside `/general` and without `?focus=`. */
export function boardFocus(view: string | null | undefined, params: Params | null | undefined): string | null {
  if (view !== BOARD_VIEW) return null;
  return params?.get(FOCUS_PARAM)?.trim() || null;
}

/**
 * What a widget shows: the chat's project beats the board's, which beats the
 * widget's own pick. `picked` is returned as it is, so a widget whose "all"
 * is a sentinel keeps it.
 */
export function effectiveProject<P>(
  chat: string | null | undefined,
  board: string | null | undefined,
  picked: P,
): string | P {
  return chat || board || picked;
}

/** The address of the board focused on `slug`; the bare view for all projects. */
export function focusHref(slug: string | null): string {
  return slug ? `${BOARD_VIEW}?${FOCUS_PARAM}=${encodeURIComponent(slug)}` : BOARD_VIEW;
}

export function readBoardFocus(storage: Pick<Storage, 'getItem'> | null): string | null {
  try { return storage?.getItem(BOARD_FOCUS_KEY) || null; } catch { return null; }
}

export function writeBoardFocus(storage: Pick<Storage, 'setItem' | 'removeItem'> | null, slug: string | null): void {
  try {
    if (slug) storage?.setItem(BOARD_FOCUS_KEY, slug);
    else storage?.removeItem(BOARD_FOCUS_KEY);
  } catch { /* private mode: the pick just isn't kept */ }
}

/** The board's project, on `/general` only; null everywhere else. */
export function useBoardProject(): string | null {
  const view = usePathname();
  const params = useSearchParams();
  return boardFocus(view, params);
}
