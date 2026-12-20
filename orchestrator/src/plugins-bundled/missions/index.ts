/**
 * Module `@timon/missions` — a mission's lifecycle: launch, resume,
 * interruption, backend swap, inter-agent messages, permission cards.
 * Tier `core`.
 *
 * Registration order is load-bearing: `/api/missions/search` MUST precede
 * `/api/missions/:id`, otherwise `search` gets captured as an id. It is
 * kept exactly as it was in `index.ts`.
 *
 * Routes extracted verbatim from `index.ts` (step 1.4).
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ModuleManifest } from '../../kernel/registry.js';
import { registerRoutes } from './routes.js';
import { startPermissionExpiry } from '../../permissions.js';
import { startStdioBridgeLifecycle } from '../../mcp-stdio-bridges.js';
import { startMissionTitles } from '../../mission-titles.js';
import { armMissionTitleBackfill } from '../../mission-title-backfill.js';
import { startEgressProxy } from '../../egress/service.js';
import { registerEgressRoutes } from '../../egress/routes.js';
import { registerFenceGrantRoutes } from './fence-grant-routes.js';
import { registerProjectChatRoutes } from './project-chat-routes.js';
import { registerProjectNoticeRoutes } from './project-notice-routes.js';
import { registerMissionExportRoutes } from '../../mission-export.js';
import { watchMissionDurations } from '../../mission-forecast.js';
import { runHourlyMissionPurge } from './purge.js';
import { armProjectConversationBackfill } from '../../project-conversations.js';
import { watchProjectNotices } from '../../project-notices.js';

export { missionLifetime } from './lifetime.js';
export { runHourlyMissionPurge } from './purge.js';

export const manifest: ModuleManifest = {
  name: '@timon/missions',
  tier: 'core',
  inject: ['http', 'db'],
};

export const name = manifest.name;
export const inject = manifest.inject;

/** How often the cleanup runs. An hour is plenty for a 30-day retention, and
 *  keeps the first pass close enough to a restart to be observable. */
const PURGE_EVERY_MS = 3_600_000;
/**
 * The first purge waits until the daemon has started: run while the module activates, it held the
 * boot for 5 to 9 s on a slow disk (14/12/2026), with the app's window waiting on it.
 */
const PURGE_FIRST_DELAY_MS = 5 * 60_000;
export function apply(ctx: Context): void {
  // Mounted at the root: the routes already carry their public prefix,
  // moving them would break the front proxy, the CLI and the agents.
  registerRoutes(ctx.http.router());
  registerEgressRoutes(ctx.http.router());
  registerFenceGrantRoutes(ctx.http.router());
  registerProjectChatRoutes(ctx.http.router());
  registerProjectNoticeRoutes(ctx.http.router());
  registerMissionExportRoutes(ctx.http.router());

  // Expiry of the permission cards must be armed BEFORE the sweep of
  // zombie missions (done by `boot.ts` after the audit): otherwise the cards of
  // dead missions would stay open forever.
  ctx.effect(() => startPermissionExpiry());

  // The stdio MCP servers the daemon runs for a mission end with it (TODO #1071).
  ctx.effect(() => startStdioBridgeLifecycle());

  // A conversation opened by hand gets a short title at the end of its first
  // turn (TODO #358); automated missions never do. Off the turn's path.
  ctx.effect(() => startMissionTitles().stop);
  // Once, late: chats that were left without a title get their first words, no model call.
  ctx.effect(() => armMissionTitleBackfill());

  // Successful worker missions feed the duration ledger for Jobs-card forecasts.
  ctx.effect(() => watchMissionDurations());

  // Missions' outbound traffic, journaled per mission, never blocked (TODO #590).
  ctx.effect(() => startEgressProxy());

  // Once, late and in small chunks: past General conversations are linked to their projects.
  // Tried again while the main agent is not known yet, or a conversation could not be read.
  ctx.effect(() => armProjectConversationBackfill());

  // The dot on a project: what arrived in its chat, and the cards that wait there.
  ctx.effect(() => watchProjectNotices());

  ctx.effect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const first = setTimeout(() => {
      runHourlyMissionPurge();
      timer = setInterval(() => { runHourlyMissionPurge(); }, PURGE_EVERY_MS);
      timer.unref?.();
    }, PURGE_FIRST_DELAY_MS);
    first.unref?.();
    return () => { clearTimeout(first); if (timer) clearInterval(timer); };
  });
}
