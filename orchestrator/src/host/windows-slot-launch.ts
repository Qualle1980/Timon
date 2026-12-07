/**
 * What a launch in a worker slot learns from the daemon (P16d-5).
 *
 * `wrap()` (`windows-fence.ts`) is the only place that knows which slot a
 * launch got: the allocator hands it out there. A fenced code/merge mission
 * needs that slot at its first launch (its base bundle goes to `<slot>\in\`,
 * its landing row names the slot) and a working folder inside it at every
 * launch. The host layer knows no task and no database, so the daemon sets
 * this hook (`fenced-landing.ts`) and `wrap()` asks it, synchronously, before
 * the request is written: a hook that throws refuses the launch and frees
 * the slot.
 */
import type { WorkerSlotId } from './windows-fence-manifest.js';

export type SlotLaunch = {
  /** The request file of the launch (`run\fence\<unit>.policy`): its unit names the mission. */
  readonly policyFile: string;
  readonly slot: WorkerSlotId;
  /** The slot root, normalized (`C:\…\wN`). */
  readonly root: string;
};

/** A commit identity: who the commits of a launch are authored and committed as. */
export type SlotGitIdentity = { readonly name: string; readonly email: string };

/**
 * `cwd`: the working folder inside the slot; absent: the slot root.
 * `gitIdentity`: the project repository's own identity, which the outbox
 * checks every commit against (`pr-open.ts`); it wins over any repository's.
 * `fallbackGitIdentity`: the daemon account's own, for a launch the project
 * names none for (the General's); a repository with an identity of its own
 * keeps it. Neither: the slot's own name.
 */
export type SlotLaunchHook = (launch: SlotLaunch) => { cwd?: string; gitIdentity?: SlotGitIdentity; fallbackGitIdentity?: SlotGitIdentity };

let hook: SlotLaunchHook | null = null;

export function setSlotLaunchHook(next: SlotLaunchHook | null): void {
  hook = next;
}

export function slotLaunchHook(): SlotLaunchHook | null {
  return hook;
}

/** `<instance>-mission-<8 chars of the id>-<seq>.policy` (`missionScopeUnit`). */
const MISSION_UNIT = /-mission-([0-9a-f-]{8})-[0-9a-z]+\.policy$/i;

/**
 * The first characters of the mission id a launch's request file is named
 * after, or null for a launch that is no mission's (a script). All `wrap()`
 * knows of the mission: enough to find the folder it keeps in a slot.
 */
export function missionPrefixOfUnit(policyFile: string): string | null {
  return MISSION_UNIT.exec(policyFile.replace(/\\/g, '/').split('/').pop() ?? '')?.[1]?.toLowerCase() ?? null;
}

/**
 * Which slots a launch may take, asked before the allocator hands one out.
 * `only`: the launch belongs to a mission bound to that slot (its clone lives
 * there): no other slot, refused when it is taken. `avoid`: slots bound to
 * other live missions; a new mission must not take one, its brief would have
 * it delete that mission's clone.
 */
export type SlotChoice = { readonly only?: WorkerSlotId; readonly avoid?: readonly WorkerSlotId[] };
export type SlotChoiceHook = (policyFile: string) => SlotChoice;

let choiceHook: SlotChoiceHook | null = null;

export function setSlotChoiceHook(next: SlotChoiceHook | null): void {
  choiceHook = next;
}

export function slotChoiceHook(): SlotChoiceHook | null {
  return choiceHook;
}

/**
 * Whether a mission is the General's (`generalStore.isGeneralMission`), asked with its full id or with
 * the first characters a request file names (`missionPrefixOfUnit`). The host layer has no database:
 * the daemon sets this hook (`fenced-landing.ts`). Absent, no mission is the General's.
 */
export type GeneralMissionHook = (missionIdOrPrefix: string) => boolean;

let generalHook: GeneralMissionHook | null = null;

export function setGeneralMissionHook(next: GeneralMissionHook | null): void {
  generalHook = next;
}

export function generalMissionHook(): GeneralMissionHook | null {
  return generalHook;
}
