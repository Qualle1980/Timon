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
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ModuleManifest } from '../../kernel/registry.js';
import { registerRoutes } from './routes.js';
import { startPermissionExpiry } from '../../permissions.js';
import { startStdioBridgeLifecycle } from '../../mcp-stdio-bridges.js';
import { startMissionTitles } from '../../mission-titles.js';
import { purgeChatAttachments } from '../../chat-attachments.js';
import { purgeProviderScratch, trimProviderCaches } from '../../backends/provider-scratch.js';
import { dbApi, generalStore } from '../../db.js';
import { windowsFenceOn, winfenceGitDir } from '../../fenced-landing.js';
import { purgeMissionTmpDirs, purgeOrphanAgentPackageCaches } from '../../mission-fence-target.js';
import { agentDir, TIMON_HOME } from '../../paths.js';
import { settingNum } from '../../settings.js';
import { SLOT_MISSION_SWEEP_AGE_MS, slotRootsFromManifestFile, sweepSlotMissionFolders } from '../../slot-mission-cleanup.js';
import { startEgressProxy } from '../../egress/service.js';
import { pruneEgressJournal } from '../../egress/journal.js';
import { registerEgressRoutes } from '../../egress/routes.js';
import { registerFenceGrantRoutes } from './fence-grant-routes.js';
import { registerMissionExportRoutes } from '../../mission-export.js';
import { watchMissionDurations } from '../../mission-forecast.js';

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
/** A purge step slower than this is named in the log, to see which one costs the time. */
const PURGE_STEP_SLOW_MS = 1000;

/**
 * Deletes the chat attachments of missions finished long enough ago.
 *
 * The decision is never taken on age alone: a directory is named after its
 * mission, and the lifetime below is read from the database. A running
 * mission — including one a resume brought back to life, which `reopenMission`
 * puts back to `running` with a null `ended_at` — is never touched, whatever
 * its age. That is the whole point of naming the directories: a blind cleanup
 * could always delete a file an agent still needs.
 *
 * A pinned mission, and every General mission, stay live forever for purge:
 * their native provider sessions (and chat attachments / mission tmp) must
 * survive retention. Every purge that reads this lifetime then keeps them.
 */
export function missionLifetime(missionId: string): { live: boolean; endedAt: number | null } | null {
  const mission = dbApi.getMission(missionId);
  // P13: a General conversation's files wait for its first spawn (no row yet): never an orphan.
  if (!mission) return generalStore.isConversation(missionId) ? { live: true, endedAt: null } : null; // else orphan: folder date
  // Held: a person pinned it, or it is the General's conversation.
  if (mission.pinned || generalStore.isGeneralMission(missionId)) {
    return { live: true, endedAt: mission.ended_at };
  }
  return { live: mission.status === 'running' || mission.ended_at == null, endedAt: mission.ended_at };
}

/** The egress journal's age limit and global cap (the per-mission cap holds at every insert). */
function pruneEgress(): void {
  try {
    const removed = pruneEgressJournal();
    if (removed > 0) console.log(`[egress] ${removed} journal row(s) past retention removed`);
  } catch (err) {
    console.warn(`[egress] journal sweep failed: ${(err as Error).message}`);
  }
}

function purgeOnce(): void {
  const ttl = settingNum('TIMON_CHAT_ATTACHMENT_TTL_MS');
  if (ttl <= 0) return; // cleanup disabled by configuration
  const outcome = purgeChatAttachments(missionLifetime, ttl);
  if (outcome.removed.length) {
    console.log(`[attachments] ${outcome.removed.length} mission folder(s) cleaned up `
      + `(${outcome.keptLive} live, ${outcome.keptRecent} within retention)`);
  }
}

/**
 * Same rule for the provider's per-mission folders: a CLI's session store (codex's
 * rollout) lives there, so a kill no longer removes it (TIM-0111) — this does, once
 * the mission has been over for the retention. Nothing removed them before: an
 * install kept every reaped mission's folder forever.
 */
function purgeProviderSessions(): void {
  // Not tied to the retention: what goes is downloaded again, never the conversation.
  const trim = trimProviderCaches(missionLifetime);
  if (trim.missions) {
    console.log(`[provider-scratch] ${(trim.bytes / 1_048_576).toFixed(1)} MB of CLI caches freed `
      + `in ${trim.missions} finished mission folder(s)`);
  }
  const ttl = settingNum('TIMON_PROVIDER_SESSION_TTL_MS');
  if (ttl <= 0) return;
  const outcome = purgeProviderScratch(missionLifetime, ttl);
  if (outcome.removed.length) {
    console.log(`[provider-scratch] ${outcome.removed.length} mission folder(s) cleaned up `
      + `(${outcome.keptLive} live, ${outcome.keptRecent} within retention)`);
  }
}

/** The temporary folders fenced missions were handed as `TMPDIR`, once the mission is over. */
function purgeMissionTmp(): void {
  const removed = purgeMissionTmpDirs(TIMON_HOME, missionLifetime);
  if (removed.length) console.log(`[fence] ${removed.length} temporary folder(s) of finished missions removed`);
  const caches = purgeOrphanAgentPackageCaches(TIMON_HOME, (agent) => existsSync(agentDir(agent)));
  if (caches.length) console.log(`[fence] package cache(s) of ${caches.length} deleted agent(s) removed`);
}

/**
 * Worker-slot mission folders (`<slot>\missions\<id>\`: work, review, home).
 * A finished slot mission stays resumable: the next message continues it in the
 * same folder (its clone in `work`, the CLI's session store in `home`), and a
 * landed result can come back from review with changes asked. So a folder goes
 * only with the provider-session retention (never before two days), and never
 * while that retention is off. Only inside slot roots from the manifest.
 */
function purgeSlotMissionFolders(
  lifeOf: (missionId: string) => { live: boolean; endedAt: number | null } | null,
): void {
  if (!windowsFenceOn()) return;
  const ttl = settingNum('TIMON_PROVIDER_SESSION_TTL_MS');
  if (ttl <= 0) return;
  let slotRoots: string[] = [];
  try {
    slotRoots = slotRootsFromManifestFile(() => JSON.parse(readFileSync(join(winfenceGitDir(), 'manifest.json'), 'utf8')));
  } catch {
    return;
  }
  if (slotRoots.length === 0) return;
  sweepSlotMissionFolders({
    slotRoots,
    lifeOf,
    minAgeMs: Math.max(SLOT_MISSION_SWEEP_AGE_MS, ttl),
  });
}

export function apply(ctx: Context): void {
  // Mounted at the root: the routes already carry their public prefix,
  // moving them would break the front proxy, the CLI and the agents.
  registerRoutes(ctx.http.router());
  registerEgressRoutes(ctx.http.router());
  registerFenceGrantRoutes(ctx.http.router());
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

  // Successful worker missions feed the duration ledger for Jobs-card forecasts.
  ctx.effect(() => watchMissionDurations());

  // Missions' outbound traffic, journaled per mission, never blocked (TODO #590).
  ctx.effect(() => startEgressProxy());

  ctx.effect(() => {
    const timed = (name: string, step: () => void): void => {
      const began = Date.now();
      step();
      const ms = Date.now() - began;
      if (ms >= PURGE_STEP_SLOW_MS) console.log(`[missions] slow purge step: ${name} ms=${ms}`);
    };
    const purge = (): void => {
      timed('missions', () => purgeOnce());
      timed('provider-sessions', () => purgeProviderSessions());
      timed('mission-tmp', () => purgeMissionTmp());
      timed('slot-folders', () => purgeSlotMissionFolders(missionLifetime));
      timed('egress', () => pruneEgress());
    };
    let timer: ReturnType<typeof setInterval> | null = null;
    const first = setTimeout(() => {
      purge();
      timer = setInterval(purge, PURGE_EVERY_MS);
      timer.unref?.();
    }, PURGE_FIRST_DELAY_MS);
    first.unref?.();
    return () => { clearTimeout(first); if (timer) clearInterval(timer); };
  });
}
