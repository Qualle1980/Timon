/**
 * The hourly mission retention pass, shared by the missions plugin timer and
 * the end-of-workday cleanup step. Kept beside the plugin so both call the
 * same functions instead of copying them.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { purgeChatAttachments } from '../../chat-attachments.js';
import { purgeProviderScratch, trimProviderCaches } from '../../backends/provider-scratch.js';
import { windowsFenceOn, winfenceGitDir } from '../../fenced-landing.js';
import { purgeMissionTmpDirs, purgeOrphanAgentPackageCaches } from '../../mission-fence-target.js';
import { agentDir, TIMON_HOME } from '../../paths.js';
import { settingNum } from '../../settings.js';
import { SLOT_MISSION_SWEEP_AGE_MS, slotRootsFromManifestFile, sweepSlotMissionFolders } from '../../slot-mission-cleanup.js';
import { pruneEgressJournal } from '../../egress/journal.js';
import { missionLifetime } from './lifetime.js';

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
  if (ttl <= 0) return;
  const outcome = purgeChatAttachments(missionLifetime, ttl);
  if (outcome.removed.length) {
    console.log(`[attachments] ${outcome.removed.length} mission folder(s) cleaned up `
      + `(${outcome.keptLive} live, ${outcome.keptRecent} within retention)`);
  }
}

function purgeProviderSessions(): void {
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

function purgeMissionTmp(): void {
  const removed = purgeMissionTmpDirs(TIMON_HOME, missionLifetime);
  if (removed.length) console.log(`[fence] ${removed.length} temporary folder(s) of finished missions removed`);
  const caches = purgeOrphanAgentPackageCaches(TIMON_HOME, (agent) => existsSync(agentDir(agent)));
  if (caches.length) console.log(`[fence] package cache(s) of ${caches.length} deleted agent(s) removed`);
}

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

const PURGE_STEP_SLOW_MS = 1000;

/** One pass of the hourly missions cleanup (attachments, sessions, tmp, slots, egress). */
export function runHourlyMissionPurge(): void {
  const timed = (name: string, step: () => void): void => {
    const began = Date.now();
    step();
    const ms = Date.now() - began;
    if (ms >= PURGE_STEP_SLOW_MS) console.log(`[missions] slow purge step: ${name} ms=${ms}`);
  };
  timed('missions', () => purgeOnce());
  timed('provider-sessions', () => purgeProviderSessions());
  timed('mission-tmp', () => purgeMissionTmp());
  timed('slot-folders', () => purgeSlotMissionFolders(missionLifetime));
  timed('egress', () => pruneEgress());
}
