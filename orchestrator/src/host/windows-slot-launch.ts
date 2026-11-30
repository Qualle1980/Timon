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

/** `cwd`: the working folder inside the slot; absent: the slot root. */
export type SlotLaunchHook = (launch: SlotLaunch) => { cwd?: string };

let hook: SlotLaunchHook | null = null;

export function setSlotLaunchHook(next: SlotLaunchHook | null): void {
  hook = next;
}

export function slotLaunchHook(): SlotLaunchHook | null {
  return hook;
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
