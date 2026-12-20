/**
 * The production wiring of the song driver: settings, the dedicated browser profile and its owner, the desktop browser.
 * Kept apart from `flow-music.ts` so that the driver itself needs no database.
 */
import { join } from 'node:path';
import { heldBrowserHandoff } from '../../browser-handoffs.js';
import { createBrowserProfile, listBrowserProfiles, type BrowserProfile } from '../../browser-profiles.js';
import { dbApi } from '../../db.js';
import { mainAgentName } from '../../main-agent.js';
import { callNativeBrowser } from '../../native-browser-provider.js';
import { profileInUseByPerson } from '../../native-browser-control.js';
import { TIMON_HOME } from '../../paths.js';
import { settingBool, settingInt, settingStr } from '../../settings.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { sendDaemonRecap } from '../../wake.js';
import { isWorkdayEndDispatchHeld } from '../../workday-end-hold.js';
import { createFlowMusic, type FlowDeps, type FlowMusic } from './flow-music.js';
import { STUDIO_DIR_SETTING, studioNoticeTarget } from './studio-notice-target.js';

export const STUDIO_LIBRARY_DIR_SETTING = 'STUDIO_LIBRARY_DIR';
export const FLOW_MUSIC_ENABLED_SETTING = 'FLOW_MUSIC_ENABLED';
export const FLOW_MUSIC_VOICE_SETTING = 'FLOW_MUSIC_VOICE';
export const FLOW_MUSIC_MAX_SETTING = 'FLOW_MUSIC_MAX_PER_DAY';
/** The name of the profile; the song driver finds it by this name and its owner. */
export const FLOW_PROFILE_NAME = 'Flow Music';

/**
 * Who owns the profile: the owner of the General's seat (the account its latest conversation belongs to), else the
 * first active superadmin, else nobody (a machine without accounts).
 */
export function flowMusicOwner(general: string | null = mainAgentName()): string | null {
  const fromSeat = general ? dbApi.listMissions(1, [general])[0]?.owner_user_id : null;
  if (fromSeat) return fromSeat;
  return dbApi.listUsers().find((u) => u.is_superadmin && u.status === 'active')?.id ?? null;
}

/**
 * The profile "Flow Music" of that owner, created when missing. Its grants are `{ agent_names: [] }`: an empty list
 * admits nobody, so no agent or worker mission can resolve or use it; only the daemon (this driver) and the owner in
 * the browser panel reach it.
 */
export function flowMusicProfile(owner: string | null = flowMusicOwner()): BrowserProfile {
  const found = listBrowserProfiles().find((p) => p.name === FLOW_PROFILE_NAME && p.scope_kind === 'custom' && p.owner_user_id === owner);
  if (found) return found;
  return createBrowserProfile({ name: FLOW_PROFILE_NAME, owner_user_id: owner, scope_kind: 'custom', grants: { agent_names: [] } });
}

/**
 * Tells the General about a song or a studio job, in the conversation that ordered it (`chat`), else in the studio
 * project's newest conversation, else in the main one (see `studio-notice-target.ts`). The notice names the account of
 * that conversation: `wake.ts` delivers only when agent and account of message and conversation agree, and without an
 * account the wake opens a conversation that belongs to nobody (a person who writes on in it is refused).
 */
export function tellGeneral(general: string, title: string, body: string, job: string, chat?: string | null): void {
  const seat = flowMusicOwner(general);
  const target = studioNoticeTarget(general, chat ?? null, seat, settingStr(STUDIO_DIR_SETTING));
  sendDaemonRecap(general, title, body, {
    toMission: target?.missionId ?? null,
    ownerUserId: target ? target.ownerUserId : seat,
    fields: { wake_reason: 'studio_job', job },
  });
}

export function defaultFlowDeps(studioDir: () => string): FlowDeps {
  return {
    studioDir,
    libraryDir: () => settingStr(STUDIO_LIBRARY_DIR_SETTING),
    file: join(TIMON_HOME, 'studio', 'songs.json'),
    now: () => Date.now(),
    sleep: async (ms) => { await sleep(ms); },
    settings: () => ({ enabled: settingBool(FLOW_MUSIC_ENABLED_SETTING), voice: settingStr(FLOW_MUSIC_VOICE_SETTING).trim(), maxPerDay: settingInt(FLOW_MUSIC_MAX_SETTING) }),
    profile: () => flowMusicProfile(),
    call: callNativeBrowser,
    inUse: (profileId) => profileInUseByPerson(profileId) || heldBrowserHandoff(profileId) !== null,
    general: () => mainAgentName(),
    tell: tellGeneral,
    workdayHeld: () => isWorkdayEndDispatchHeld(),
    log: (text) => console.warn(`[studio] ${text}`),
  };
}

export function createDefaultFlowMusic(studioDir: () => string): FlowMusic { return createFlowMusic(defaultFlowDeps(studioDir)); }
