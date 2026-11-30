/**
 * P16a-2: the impure side of the launch boundary. `launch-boundary.ts` decides
 * (pure); this module gathers what the decision reads on this machine (the API
 * auth state, the Windows transition setting), records what it holds back in
 * `launch_deferrals`, and gates every turn sent to a live process (§3.2).
 *
 * Every agent process starts through `fenceMissionCommand` (missions) or
 * `admitOneShot` (one-shot CLIs, scripts): both ask `decideLaunchHere` first
 * and throw `LaunchRefusedError` before any effect. `launch-inventory.test.ts`
 * holds the list of every place the daemon runs a program.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config/load.js';
import { dbApi } from './db.js';
import type { FenceStatus } from './host/fence.js';
import {
  decideLaunch,
  LaunchRefusedError,
  type AdmissionResult,
  type LaunchDecision,
  type LaunchProvenance,
} from './launch-boundary.js';
import { accountsFellBackToNone, clearLaunchDeferral, recordLaunchDeferral, type DeferralSubject } from './launch-deferrals.js';
import { TIMON_HOME } from './paths.js';
import { resolve } from './settings.js';
import { apiAuthRequired } from './users/setup-token.js';

export type WindowsUnattended = 'warn' | 'block';

/**
 * Whether `TIMON_HOME\winfence\binding.json` is present and parseable.
 * A stale binding still counts: otherwise a Windows update silently opens
 * the unprotected path (P16d-8).
 */
export function defaultBindingPresent(home: string = TIMON_HOME): boolean {
  try {
    const file = join(home, 'winfence', 'binding.json');
    if (!existsSync(file)) return false;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { brokerSha256?: unknown; windowsBuild?: unknown };
    return typeof parsed?.brokerSha256 === 'string' && typeof parsed?.windowsBuild === 'string';
  } catch {
    return false;
  }
}

/**
 * `TIMON_WINDOWS_UNATTENDED`: explicit `block` → block; explicit `warn` → warn;
 * setting empty (registry default): a binding file present → block, else warn.
 */
export function windowsUnattendedMode(binding?: () => boolean): WindowsUnattended {
  try {
    const resolved = resolve('TIMON_WINDOWS_UNATTENDED');
    const raw = String(resolved?.value ?? 'warn').trim().toLowerCase();
    if (resolved && resolved.source !== 'default') {
      if (raw === 'block') return 'block';
      if (raw === 'warn') return 'warn';
    }
    return (binding ?? (() => defaultBindingPresent()))() ? 'block' : 'warn';
  } catch {
    return 'warn';
  }
}

/**
 * Row 1 of the precedence table reads it: an open API with no account. Only
 * the fall back to zero accounts counts (`accountsFellBackToNone`): before the
 * very first account nothing unattended exists to hold back.
 */
export function apiAuthState(): { required: boolean; users: number } {
  let required = true;
  try { required = apiAuthRequired(config()); } catch { /* unreadable config: treat as required */ }
  let users = 1;
  try { users = dbApi.countUsers(); } catch { /* no database yet: not the setup case */ }
  if (users === 0 && !accountsFellBackToNone(0)) return { required, users: 1 };
  if (users > 0) accountsFellBackToNone(users);
  return { required, users };
}

export type LaunchHere = {
  fence: FenceStatus;
  filesystem: 'auto' | 'enforce' | 'off';
  admission?: AdmissionResult;
  remote?: boolean;
  platform?: NodeJS.Platform;
  windowsUnattended?: WindowsUnattended;
  apiAuth?: { required: boolean; users: number };
};

/**
 * Test suites only: `tests/helpers/unfenced-transition-preload.mjs` sets this,
 * so a suite about something else than the fence launches its missions on a
 * machine without one (a CI runner) the way a Windows machine does under the
 * `warn` transition: labelled UNFENCED instead of waiting. Only code in the
 * process can set it (no setting, config or environment variable reads it),
 * and a caller that pins `platform` or the Windows mode (the suites about
 * the fence) always gets the real rule, as does a suite that configures
 * `TIMON_WINDOWS_UNATTENDED=block`. `enforce` is never overridden.
 */
const TEST_UNFENCED_TRANSITION = Symbol.for('timon.test.unattendedWithoutFence');
/**
 * Read once, when this module loads: the test preload runs before it, a plugin
 * loads after it. Setting the symbol later (a plugin in the daemon's process)
 * lifts nothing.
 */
const TEST_TRANSITION_AT_LOAD = (globalThis as Record<symbol, unknown>)[TEST_UNFENCED_TRANSITION] === true;

function testTransitionApplies(pinned: boolean): boolean {
  if (pinned || !TEST_TRANSITION_AT_LOAD) return false;
  // A suite that sets `TIMON_WINDOWS_UNATTENDED=block` asks for the refusal.
  return windowsUnattendedMode() !== 'block';
}

/** `decideLaunch` with this machine's API auth state and Windows setting filled in. */
export function decideLaunchHere(provenance: LaunchProvenance, here: LaunchHere): LaunchDecision {
  const decision = decideLaunch({
    provenance,
    fence: here.fence,
    filesystem: here.filesystem,
    admission: here.admission ?? { ok: true },
    apiAuth: here.apiAuth ?? apiAuthState(),
    remote: here.remote ?? false,
    platform: here.platform ?? process.platform,
    windowsUnattended: here.windowsUnattended ?? windowsUnattendedMode(),
  });
  if (!decision.ok && decision.code === 'fence_unavailable' && here.filesystem !== 'enforce'
    && testTransitionApplies(here.platform !== undefined || here.windowsUnattended !== undefined)) {
    return { ok: true, fenced: false, label: 'UNFENCED' };
  }
  return decision;
}

/**
 * Turns a refusal into the error the callers handle, after recording it as a
 * deferral of `subject` (F2: the app says why and what to do next).
 */
export function refuseLaunch(
  decision: Extract<LaunchDecision, { ok: false }>,
  subject: { kind: DeferralSubject; id: string } | null,
): LaunchRefusedError {
  if (subject) {
    recordLaunchDeferral({
      subjectKind: subject.kind,
      subjectId: subject.id,
      code: decision.code,
      reason: decision.reason,
      nextStep: decision.nextStep,
    });
  }
  return new LaunchRefusedError(decision.code, decision.reason, decision.nextStep);
}

/** The subject launched: a deferral it had is over. */
export function launchAdmitted(subject: { kind: DeferralSubject; id: string } | null): void {
  if (subject) clearLaunchDeferral(subject.kind, subject.id);
}

/** The label line an unfenced launch carries (UI, run history, log). */
export function unprotectedLabel(provenance: LaunchProvenance, platform: NodeJS.Platform = process.platform): string {
  if (!provenance.attended && platform === 'win32') {
    return 'UNFENCED: this unattended run has no fence, because the Windows worker fence is not set up yet (TIMON_WINDOWS_UNATTENDED=warn).';
  }
  return 'UNFENCED: this run has no fence on this machine.';
}

/**
 * §3.2: may a turn go to the LIVE process of a mission? `live` is how that
 * process was started. An unfenced process only takes a turn somebody watches
 * (or, on Windows under the `warn` transition, any turn, labelled). Refused:
 * the caller keeps the message, ends the process and relaunches, which the
 * launch boundary then fences or defers.
 */
export function gateTurn(
  missionId: string,
  provenance: LaunchProvenance,
  live: 'fenced' | 'unfenced' | 'remote',
  deps: { platform?: NodeJS.Platform; windowsUnattended?: WindowsUnattended; apiAuth?: { required: boolean; users: number } } = {},
): LaunchDecision {
  const platform = deps.platform ?? process.platform;
  const apiAuth = deps.apiAuth ?? apiAuthState();
  if (!provenance.attended && apiAuth.required === false && apiAuth.users === 0) {
    return {
      ok: false,
      code: 'api_setup_open',
      reason: 'The API is still in first-run setup with no user accounts.',
      nextStep: 'Finish setup in the UI (create the first account) before starting unattended work.',
      retryable: true,
    };
  }
  if (live === 'fenced') {
    return { ok: true, fenced: true, mechanism: platform === 'darwin' ? 'seatbelt' : platform === 'win32' ? 'windows-account' : 'landlock' };
  }
  if (live === 'remote') return { ok: true, fenced: true, mechanism: 'remote' };
  if (provenance.attended) return { ok: true, fenced: false, label: 'UNFENCED' };
  const windowsUnattended = deps.windowsUnattended ?? windowsUnattendedMode();
  if (platform === 'win32' && windowsUnattended === 'warn') return { ok: true, fenced: false, label: 'UNFENCED' };
  if (testTransitionApplies(deps.platform !== undefined || deps.windowsUnattended !== undefined)) return { ok: true, fenced: false, label: 'UNFENCED' };
  return {
    ok: false,
    code: 'unfenced_live_process',
    reason: `The process of mission ${missionId.slice(0, 8)} runs without a fence, and nobody is watching this turn.`,
    nextStep: 'Timon ends that process and starts the mission again inside the fence; if no fence is ready, the message waits until one is.',
    retryable: true,
  };
}
