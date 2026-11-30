/**
 * P16d-7: the resource layer (the Windows job) and the slot release for the
 * launches that go through `fenceMissionCommand` directly instead of
 * `wrapMissionLaunch`: the one-shot prompts (`summary.ts`,
 * `session-one-shot.ts`) and the repository's own check script (`pr-open.ts`).
 *
 * Without it, a one-shot started unfenced under `TIMON_WINDOWS_UNATTENDED=warn`
 * ran without a job (a stop did not reach its tree), and the repository script
 * never gave its worker slot back under `windows-account`.
 *
 * Kept apart from `resources.ts` on purpose: the same rule as
 * `wrapMissionLaunch` (`getHost().confine` around the fenced command), minus its
 * fence part, which these callers already ran with their own provenance.
 */
import { getHost, hostPlatform } from './host/index.js';
import { guardEnabled, releaseFencePolicy, type MissionLaunch } from './resources.js';

/**
 * Puts the resource layer (the Windows job) around a one-shot launch that went
 * through the fence already, or was left unfenced. A `windows-account` fence is
 * returned unchanged: its hull runs the child in a job of its own
 * (`host/windows-fence.ts`), and a job around it would nest one job in another,
 * which the broker refuses. Elsewhere on Windows the job launcher wraps the
 * command (it starts it unchanged, with a warning, when it cannot); on other
 * systems the launch is returned as it is.
 *
 * Throws only what `confine` throws, after giving back what the fence holds.
 */
export function confineOneShot(launch: MissionLaunch, unit: string, target?: { cwd?: string }): MissionLaunch {
  if (launch.fence?.state === 'fenced' && launch.fence.mechanism === 'windows-account') return launch;
  if (hostPlatform() !== 'win32' || !guardEnabled()) return launch;
  let confined: { cmd: string; args: string[]; release?: () => void };
  try {
    confined = getHost().confine(launch.cmd, launch.args, unit, target?.cwd ? { cwd: target.cwd } : undefined);
  } catch (err) {
    releaseOneShot(launch);
    throw err;
  }
  return {
    cmd: confined.cmd,
    args: confined.args,
    fence: launch.fence,
    ...(confined.release ? { release: confined.release } : {}),
  };
}

/** Launches already released: `release` and the fence's slot go back once, whoever asks again. */
const released = new WeakSet<MissionLaunch>();

/**
 * Gives back what a one-shot launch holds: the job request (`release`) and the
 * fence policy with its worker slot (`releaseFencePolicy`). Idempotent: a second
 * call would hand back a slot another launch holds by then. For `execAsync`
 * callers, from a `finally`.
 */
export function releaseOneShot(launch: MissionLaunch): void {
  if (released.has(launch)) return;
  released.add(launch);
  try {
    launch.release?.();
  } finally {
    releaseFencePolicy(launch.fence);
  }
}

/** `releaseOneShot` once `proc` is over, or never started (`error` without `close`). */
export function releaseOneShotWhenOver(
  proc: { once(e: 'close' | 'error', l: () => void): unknown },
  launch: MissionLaunch,
): void {
  const done = (): void => releaseOneShot(launch);
  proc.once('close', done);
  proc.once('error', done);
}
