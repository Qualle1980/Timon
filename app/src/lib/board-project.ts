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
 * "New project" is a state of the view too (`?newproject=1`, remembered in the
 * browser like the pick), never a project: nothing of it reaches the daemon, and
 * it carries no slug a widget could ask the server about. It ends when the main
 * agent has created the project (`board_focus`) or the person picks anything else.
 *
 * Each widget that follows a project asks, in this order: the chat's project
 * (in a chat's rail), then the board's, then its own pick.
 */

import { useEffect, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { machineLocalStorage } from '@/lib/machines/machine-storage';

/** The one view whose board has a project of its own: the cockpit. */
export const BOARD_VIEW = '/';
export const FOCUS_PARAM = 'focus';
/** The board is waiting for a project that does not exist yet: the person opened "New project". */
export const NEW_PROJECT_PARAM = 'newproject';
/** The last pick, per browser and per machine, so the menu entry returns to it. */
export const BOARD_FOCUS_KEY = 'timon.general.focus';
/** Set while "New project" is the board's state, so a reload or another page and back keeps it. */
export const BOARD_NEW_PROJECT_KEY = 'timon.general.new-project';
/**
 * The General's current chat when "New project" was opened ('' = it had none). The blank chat
 * itself is stored nowhere: a reload shows it again only while the current chat is still this one.
 */
export const BOARD_NEW_PROJECT_BASE_KEY = 'timon.general.new-project-base';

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
  | { kind: 'one'; project: string }
  /** "New project": one project is coming and none exists yet. Its widgets show their empty state. */
  | { kind: 'new' };

/** Whether the address asks for the "New project" state; a focus on a real project wins over it. */
export function boardIsNew(params: Params | null | undefined): boolean {
  return params?.get(NEW_PROJECT_PARAM) === '1' && !params.get(FOCUS_PARAM)?.trim();
}

export function boardScope(view: string | null | undefined, params: Params | null | undefined): BoardScope {
  if (view !== BOARD_VIEW) return { kind: 'off' };
  const focus = params?.get(FOCUS_PARAM)?.trim() || null;
  if (focus) return { kind: 'one', project: focus };
  return boardIsNew(params) ? { kind: 'new' } : { kind: 'all' };
}

/**
 * What a widget that lists project work must show: one project, everything, or
 * nothing of any existing project (the board's "New project"). A chat's project
 * wins over the board's.
 */
export type BoardFilter =
  | { kind: 'all' }
  | { kind: 'one'; project: string }
  | { kind: 'fresh' };

export function boardFilter(chat: string | null | undefined, scope: BoardScope): BoardFilter {
  if (chat) return { kind: 'one', project: chat };
  if (scope.kind === 'one') return { kind: 'one', project: scope.project };
  if (scope.kind === 'new') return { kind: 'fresh' };
  return { kind: 'all' };
}

/**
 * The slug to ask the server for, or null for "no project filter". NOT for a `fresh`
 * filter: a widget must handle that one itself, a null slug there would show everything.
 */
export function boardFilterSlug(filter: BoardFilter): string | null {
  return filter.kind === 'one' ? filter.project : null;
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
  if (scope.kind === 'all' || scope.kind === 'new') return null;
  return picked;
}

/** The address of the board focused on `slug`; the bare view for all projects. */
export function focusHref(slug: string | null): string {
  return slug ? `${BOARD_VIEW}?${FOCUS_PARAM}=${encodeURIComponent(slug)}` : BOARD_VIEW;
}

/** The address of the board in its "New project" state. */
export function newProjectHref(): string {
  return `${BOARD_VIEW}?${NEW_PROJECT_PARAM}=1`;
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

/**
 * Any pick, including "All projects" (null), ends the "New project" state: it is only
 * ever set again by `writeBoardNewProject`, after this.
 */
export function writeBoardFocus(storage: Pick<Storage, 'setItem' | 'removeItem'> | null, slug: string | null): void {
  try {
    if (slug) storage?.setItem(BOARD_FOCUS_KEY, slug);
    else storage?.removeItem(BOARD_FOCUS_KEY);
    storage?.removeItem(BOARD_NEW_PROJECT_KEY);
    storage?.removeItem(BOARD_NEW_PROJECT_BASE_KEY);
  } catch { /* private mode: the pick just isn't kept */ }
  announceBoardPick();
}

export function readBoardNewProject(storage: Pick<Storage, 'getItem'> | null): boolean {
  try { return storage?.getItem(BOARD_NEW_PROJECT_KEY) === '1'; } catch { return false; }
}

/** "New project" becomes the board's state: no project is picked, and the menu entry returns here. */
export function writeBoardNewProject(storage: Pick<Storage, 'setItem' | 'removeItem'> | null): void {
  try {
    storage?.removeItem(BOARD_FOCUS_KEY);
    storage?.setItem(BOARD_NEW_PROJECT_KEY, '1');
    // The chat that was current is not known yet: the General's card records it.
    storage?.removeItem(BOARD_NEW_PROJECT_BASE_KEY);
  } catch { /* private mode: the state just isn't kept */ }
  announceBoardPick();
}

/** Remembers which chat was the General's current one when "New project" opened (null: none). */
export function writeBoardNewProjectBase(storage: Pick<Storage, 'setItem'> | null, missionId: string | null): void {
  try { storage?.setItem(BOARD_NEW_PROJECT_BASE_KEY, missionId ?? ''); } catch { /* not kept */ }
}

/** The remembered chat as `{ id }` (`id` null: it had none); null when nothing was recorded. */
export function readBoardNewProjectBase(storage: Pick<Storage, 'getItem'> | null): { id: string | null } | null {
  try {
    const v = storage?.getItem(BOARD_NEW_PROJECT_BASE_KEY);
    return v === null || v === undefined ? null : { id: v || null };
  } catch { return null; }
}

/**
 * Whether "New project" still has no chat of its own after a reload: the General's current chat
 * is the one it was when the state began, so nobody has written yet. Once a first message
 * started a new chat, that chat is the current one and is shown instead. A failed lookup
 * (undefined) keeps the usual behaviour.
 */
export function newProjectChatIsBlank(
  base: { id: string | null } | null,
  latestId: string | null | undefined,
): boolean {
  if (latestId === undefined) return false;
  return base === null || base.id === latestId;
}

/**
 * Where the bare cockpit goes back to: the project picked last, else "New project" while that is
 * still the state, else nowhere (all projects).
 */
export function boardRestoreHref(storage: Pick<Storage, 'getItem'> | null): string | null {
  const last = readBoardFocus(storage);
  if (last) return focusHref(last);
  return readBoardNewProject(storage) ? newProjectHref() : null;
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

/** Whether the widget is on the cockpit, and which project that board shows. */
export function useBoardScope(): BoardScope {
  const view = usePathname();
  const params = useSearchParams();
  return boardScope(view, params);
}

/** Fired on `window` when the cockpit's pick changes in this window (the `storage` event covers other windows). */
export const BOARD_PICK_EVENT = 'timon:board-pick-changed';

function announceBoardPick(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(BOARD_PICK_EVENT));
}

/**
 * The project picked in the cockpit (null: all projects), for pages that open on it: Kanban,
 * Missions, Projects. It follows a change made while the page is open, in this window or another,
 * without a reload. Null until the browser has read it, so a page never paints with a stale value.
 */
export function useBoardPick(): { pick: string | null; ready: boolean } {
  const [state, setState] = useState<{ pick: string | null; ready: boolean }>({ pick: null, ready: false });
  useEffect(() => {
    const read = () => {
      let pick: string | null = null;
      try { pick = readBoardFocus(machineLocalStorage()); } catch { /* private mode: all projects */ }
      setState((prev) => (prev.ready && prev.pick === pick ? prev : { pick, ready: true }));
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key.endsWith(BOARD_FOCUS_KEY)) read();
    };
    read();
    window.addEventListener(BOARD_PICK_EVENT, read);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(BOARD_PICK_EVENT, read);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  return state;
}
