/**
 * P16a launch boundary: pure decideLaunch + refusal types.
 *
 * launchAgent / gateTurn land in later P16a slices. Callers pass every input
 * (including the Windows unattended setting); this module reads no env or DB.
 */
import type { FenceStatus } from './host/fence.js';

/** Who asked for this turn. Built only at daemon entry points. Per turn, not per mission. */
export type LaunchProvenance =
  | { readonly attended: true; readonly userId: string; readonly via: 'ui-session'; readonly requestId: string }
  | { readonly attended: false; readonly cause: 'dispatcher' | 'wake' | 'resume' | 'retry' | 'backend-switch'
      | 'workflow' | 'trigger' | 'memory-job' | 'delegation' | 'integration' | 'plugin' | 'api-token'
      | 'recovery' | 'queued-turn' | 'repo-script' };

export type LaunchRefusal =
  | 'fence_unavailable' | 'fence_stale' | 'fence_wrap_failed' | 'broker_failed' | 'slot_busy'
  | 'low_memory' | 'low_commit' | 'main_checkout_exposed' | 'api_setup_open'
  | 'host_tool_refused' | 'unfenced_live_process' | 'out_of_job_detected';

/** The label of an unattended run without a fence under the Windows transition (ASCII: the English guard). */
export const WINDOWS_UNPROTECTED_LABEL = 'UNFENCED' as const;

export type LaunchDecision =
  | { ok: true; fenced: true; mechanism: 'landlock' | 'seatbelt' | 'windows-account' | 'remote' }
  | { ok: true; fenced: false; label: 'UNFENCED' }
  | { ok: false; code: LaunchRefusal; reason: string; nextStep: string; retryable: boolean };

/** Minimal Windows fence shape until P16d owns the full type. */
export type WindowsFenceStatus =
  | { readonly state: 'ready'; readonly mechanism: 'windows-account' }
  | { readonly state: 'unsupported' | 'provisioning' | 'failed'; readonly reason: string };

export type AdmissionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: Extract<LaunchRefusal, 'low_memory' | 'low_commit' | 'slot_busy' | 'main_checkout_exposed' | 'fence_wrap_failed'>;
      readonly reason?: string;
      readonly nextStep?: string;
    };

export class LaunchRefusedError extends Error {
  readonly code: LaunchRefusal;
  readonly reason: string;
  readonly nextStep: string;
  constructor(code: LaunchRefusal, reason: string, nextStep: string) {
    super(reason);
    this.name = 'LaunchRefusedError';
    this.code = code;
    this.reason = reason;
    this.nextStep = nextStep;
  }
}

/**
 * A launch refusal that is a wait (a worker slot taken for now, a commit budget
 * that is full), not a failure: the dispatcher tries the task again on a later
 * tick, and the mission row it leaves reads `launch_deferred`, never `crash`.
 */
export function isLaunchWait(err: unknown): err is LaunchRefusedError {
  return err instanceof LaunchRefusedError && (err.code === 'slot_busy' || err.code === 'low_commit');
}

function attendedOf(p: LaunchProvenance): boolean {
  return p.attended === true;
}

function refuse(
  code: LaunchRefusal,
  reason: string,
  nextStep: string,
  retryable: boolean,
): LaunchDecision {
  return { ok: false, code, reason, nextStep, retryable };
}

function unfencedDecision(): LaunchDecision {
  return { ok: true, fenced: false, label: 'UNFENCED' };
}

function fenceReady(fence: FenceStatus | WindowsFenceStatus): boolean {
  return fence.state === 'ready';
}

function mechanismFor(
  fence: FenceStatus | WindowsFenceStatus,
  platform: NodeJS.Platform,
  remote: boolean,
): 'landlock' | 'seatbelt' | 'windows-account' | 'remote' {
  if (remote) return 'remote';
  if ('mechanism' in fence && fence.state === 'ready' && fence.mechanism === 'windows-account') {
    return 'windows-account';
  }
  if (platform === 'darwin') return 'seatbelt';
  if (platform === 'win32') return 'windows-account';
  return 'landlock';
}

/**
 * Precedence table (§4 rows 1–7, first match wins). Pure: every input is
 * passed in. `windowsUnattended` only affects win32 unattended rows 2 and 3.
 */
export function decideLaunch(input: {
  provenance: LaunchProvenance;
  fence: FenceStatus | WindowsFenceStatus;
  filesystem: 'auto' | 'enforce' | 'off';
  admission: AdmissionResult;
  apiAuth: { required: boolean; users: number };
  remote: boolean;
  platform?: NodeJS.Platform;
  /** From setting TIMON_WINDOWS_UNATTENDED; default 'warn'. Ignored off win32. */
  windowsUnattended?: 'warn' | 'block';
}): LaunchDecision {
  const attended = attendedOf(input.provenance);
  const platform = input.platform ?? 'linux';
  const windowsUnattended = input.windowsUnattended ?? 'warn';
  const onWindows = platform === 'win32';

  // Row 1: API still in first-run setup (required false, zero users).
  if (input.apiAuth.required === false && input.apiAuth.users === 0) {
    if (attended) return unfencedDecision();
    return refuse(
      'api_setup_open',
      'The API is still in first-run setup with no user accounts.',
      'Finish setup in the UI (create the first account) before starting unattended work.',
      true,
    );
  }

  // Remote backends are not fenced on this PC: skip local fence / filesystem / wrap rows.
  if (!input.remote) {
    // Row 2: fence not ready.
    if (!fenceReady(input.fence)) {
      if (attended) {
        if (input.filesystem === 'enforce') {
          return refuse(
            'fence_unavailable',
            'Filesystem isolation is set to enforce and no fence is ready on this machine.',
            'Install or repair the mission fence, or set host.isolation.filesystem to auto.',
            false,
          );
        }
        return unfencedDecision();
      }
      // Unattended: defer, unless the Windows transition setting says otherwise.
      // `enforce` is the person's own "never unfenced": the transition never overrides it.
      if (onWindows && windowsUnattended === 'warn' && input.filesystem !== 'enforce') return unfencedDecision();
      if (onWindows && windowsUnattended === 'block') {
        return refuse(
          'fence_unavailable',
          'No mission fence is ready on Windows, and unattended launches are blocked.',
          'Provision the Windows worker fence (P16d), or set TIMON_WINDOWS_UNATTENDED=warn to allow labelled unfenced runs.',
          true,
        );
      }
      return refuse(
        'fence_unavailable',
        'No mission fence is ready on this machine.',
        'Install or repair the mission fence, then retry; unattended work waits until it is ready.',
        true,
      );
    }

    // Row 3: filesystem isolation turned off.
    if (input.filesystem === 'off') {
      if (attended) return unfencedDecision();
      if (onWindows && windowsUnattended === 'warn') return unfencedDecision();
      if (onWindows && windowsUnattended === 'block') {
        return refuse(
          'fence_unavailable',
          'Filesystem isolation is off, and unattended launches are blocked on Windows.',
          'Set host.isolation.filesystem to auto, or set TIMON_WINDOWS_UNATTENDED=warn to allow labelled unfenced runs.',
          true,
        );
      }
      return refuse(
        'fence_unavailable',
        'Filesystem isolation is turned off, so an unattended launch cannot run fenced.',
        'Set host.isolation.filesystem to auto (or enforce), then retry.',
        true,
      );
    }

    // Row 4: wrapper failed after a ready probe.
    if (!input.admission.ok && input.admission.code === 'fence_wrap_failed') {
      // enforce never runs unfenced, attended or not (same as fenceMissionCommand).
      if (attended && input.filesystem !== 'enforce') return unfencedDecision();
      return refuse(
        'fence_wrap_failed',
        input.admission.reason
          ?? 'The fence reported ready but wrapping the command failed.',
        input.admission.nextStep
          ?? 'Fix the fence policy or launcher, then retry; unattended work never falls back to unfenced.',
        false,
      );
    }
  } else if (!input.admission.ok && input.admission.code === 'fence_wrap_failed') {
    // Remote: wrap failure does not apply locally; ignore for fencing, still
    // fall through to other admission codes below if present — but wrap is local-only.
  }

  // Row 5: protected path exposed in the write set.
  if (!input.admission.ok && input.admission.code === 'main_checkout_exposed') {
    return refuse(
      'main_checkout_exposed',
      input.admission.reason
        ?? 'A protected path is writable to the mission.',
      input.admission.nextStep
        ?? 'Remove the main checkout from the mission write set, then retry.',
      false,
    );
  }

  // Row 6: memory / commit / slot admission.
  if (!input.admission.ok) {
    const code = input.admission.code;
    if (code === 'low_memory' || code === 'low_commit' || code === 'slot_busy') {
      const defaults: Record<typeof code, { reason: string; nextStep: string }> = {
        low_memory: {
          reason: 'The machine has too little free physical memory to start another mission.',
          nextStep: 'Free RAM or lower resources.minFreeRamMb, then retry.',
        },
        low_commit: {
          reason: 'The machine has too little free commit charge to start another mission.',
          nextStep: 'Free commit memory or wait for other work to finish, then retry.',
        },
        slot_busy: {
          reason: 'The worker slot is already in use.',
          nextStep: 'Wait for the slot to free, then retry.',
        },
      };
      const d = defaults[code];
      return refuse(
        code,
        input.admission.reason ?? d.reason,
        input.admission.nextStep ?? d.nextStep,
        true,
      );
    }
  }

  // Row 7: fenced (or remote).
  return {
    ok: true,
    fenced: true,
    mechanism: mechanismFor(input.fence, platform, input.remote),
  };
}
