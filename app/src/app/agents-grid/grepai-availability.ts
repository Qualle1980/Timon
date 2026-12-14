/**
 * Whether the daemon serves the grepai routes at all, and what a card's index
 * row shows for it.
 *
 * The `@timon/grepai` module requires the `grepai` binary and `systemd`: on a
 * machine without them (every Windows install) `/api/ui/grepai` is never
 * mounted and answers 404. Reading that 404 as "no watcher" made every card
 * claim "no working directory" while the project had one, and the grid kept
 * asking every 8 s for a route that cannot appear without a restart.
 */
import type { Capabilities } from '@/lib/capabilities';
import type { Watcher } from './types';

export const GREPAI_MODULE = '@timon/grepai';

/** `unknown` until the first answer: the row is not drawn on a guess. */
export type GrepaiApi = 'unknown' | 'available' | 'unavailable';

/** The module is listed and switched off, or its requirements are missing. */
export function grepaiOffInCapabilities(caps: Capabilities | null): boolean {
  const mod = caps?.modules.find((m) => m.id === GREPAI_MODULE);
  return mod ? !mod.active : false;
}

/**
 * The API state after an answer of `GET /api/ui/grepai`. Only a 404 means the
 * route is not mounted; any other failure (a daemon restarting, a 500) keeps
 * what was known, so a hiccup neither hides the row nor stops the poll.
 */
export function grepaiApiAfter(status: number, previous: GrepaiApi): GrepaiApi {
  if (status === 404) return 'unavailable';
  if (status >= 200 && status < 300) return 'available';
  return previous;
}

export type GrepaiRowView = 'hidden' | 'pending' | 'watcher';

/**
 * `hidden` when the routes are missing or not answered yet, `pending` while
 * the watcher of this project is not known, `watcher` once it is. Only the
 * watcher's own state may say "no working directory".
 */
export function grepaiRowView(api: GrepaiApi, watcher: Watcher | null): GrepaiRowView {
  if (api !== 'available') return 'hidden';
  return watcher ? 'watcher' : 'pending';
}
