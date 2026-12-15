/**
 * In-memory dispatch hold for the end-of-workday run.
 * Kept tiny and free of heavy imports so the dispatcher can read it without
 * cycles. Never survives a process restart.
 */

let held = false;

export function isWorkdayEndDispatchHeld(): boolean {
  return held;
}

export function workdayEndAllowsDispatch(): boolean {
  return !held;
}

export function setWorkdayEndDispatchHold(value: boolean): void {
  held = value;
}
