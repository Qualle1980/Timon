'use client';

/**
 * The project the cockpit's board is focused on, chosen once for the whole
 * board instead of once per widget. The board was `/general`'s; the General
 * talks on the cockpit `/` now (the maintainer, 13/12/2026).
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

/** The one view whose board has a project of its own: the cockpit. */
export const BOARD_VIEW = '/';
export const FOCUS_PARAM = 'focus';
/** The last pick, per browser and per machine, so the menu entry returns to it. */
export const BOARD_FOCUS_KEY = 'timon.general.focus';

type Params = Pick<URLSearchParams, 'get'>;

/** The board's project read from the address; null outside the cockpit and without `?focus=`. */
export function boardFocus(view: string | null | undefined, params: Params | null | undefined): string | null {
  if (view !== BOARD_VIEW) return null;
  return params?.get(FOCUS_PARAM)?.trim() || null;
}

/**
 * Whether the widget sits on the cockpit's board, and which project that
 * board shows. `all` is distinct from "not on the board": with no `?focus=`
 * the board's "All projects" choice must win over a widget's own remembered
 * pick (the Tasks rail, Project TO DO, Pull requests).
 */
export type BoardScope =
  | { kind: 'off' }
  | { kind: 'all' }
  | { kind: 'one'; project: string };

export function boardScope(view: string | null | undefined, params: Params | null | undefined): BoardScope {
  if (view !== BOARD_VIEW) return { kind: 'off' };
  const focus = params?.get(FOCUS_PARAM)?.trim() || null;
  return focus ? { kind: 'one', project: focus } : { kind: 'all' };
}

/**
 * What a widget shows: the chat's project beats the board's, which beats the
 * widget's own pick. `picked` is returned as it is, so a widget whose "all"
 * is a sentinel keeps it.
 *
 * Prefer `resolveBoardProject` when the board's "All projects" must suppress
 * a widget's own pick.
 */
export function effectiveProject<P>(
  chat: string | null | undefined,
  board: string | null | undefined,
  picked: P,
): string | P {
  return chat || board || picked;
}

/**
 * Project a board-aware widget shows. A chat with a project wins; on
 * the cockpit the board's focus (or "all") wins over the widget's own pick;
 * elsewhere the pick stands.
 */
export function resolveBoardProject<P>(
  chat: string | null | undefined,
  scope: BoardScope,
  picked: P,
): string | P | null {
  if (chat) return chat;
  if (scope.kind === 'one') return scope.project;
  if (scope.kind === 'all') return null;
  return picked;
}

/** The address of the board focused on `slug`; the bare view for all projects. */
export function focusHref(slug: string | null): string {
  return slug ? `${BOARD_VIEW}?${FOCUS_PARAM}=${encodeURIComponent(slug)}` : BOARD_VIEW;
}

/**
 * Where `/general` forwards to now that the General talks on the cockpit
 * (13/12/2026): `/`, keeping the link's `?focus=` and nothing else.
 */
export function generalRedirectHref(params: Params | null | undefined): string {
  return focusHref(params?.get(FOCUS_PARAM)?.trim() || null);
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

/** The global stream's event: the main agent created a project and points the owner's board at it. */
export const BOARD_FOCUS_SSE_EVENT = 'board_focus';

/**
 * Takes the main agent's new project as the board's pick: remembered for the next visit, and the
 * address to move to when the board is on screen. Elsewhere nothing moves (null): the person is
 * never pulled off the page they are on. A malformed payload changes nothing.
 */
export function applyBoardFocus(
  payload: unknown,
  view: string | null | undefined,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null,
): string | null {
  const project = payload && typeof payload === 'object' ? (payload as { project?: unknown }).project : null;
  if (typeof project !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(project)) return null;
  writeBoardFocus(storage, project);
  return view === BOARD_VIEW ? focusHref(project) : null;
}

/** The board's project, on the cockpit only; null everywhere else (and on the cockpit with "All projects"). */
export function useBoardProject(): string | null {
  const view = usePathname();
  const params = useSearchParams();
  return boardFocus(view, params);
}

/** Whether the widget is on the cockpit, and which project that board shows. */
export function useBoardScope(): BoardScope {
  const view = usePathname();
  const params = useSearchParams();
  return boardScope(view, params);
}
