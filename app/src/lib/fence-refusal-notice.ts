/**
 * The sentence rendered in the thread when the mission fence refused a path
 * (persisted `fence_refused` event, orchestrator/src/fence-refusal.ts).
 *
 * Pure, like `spawn-failure-notice.ts`. Before this notice a refusal of the fence
 * read as the CLI's own "Operation not permitted": nothing named the fence, the
 * path, or Settings › System › Security, where it is changed.
 */
import { t } from './i18n';
import { settingsPath } from './settings-path';

/** Payload of the `fence_refused` event: the daemon's `FenceRefusal`. Read defensively. */
export type FenceRefusedPayload = {
  path?: unknown;
  display?: unknown;
  access?: unknown;
  mechanism?: unknown;
  stage?: unknown;
  backend?: unknown;
  timonHome?: unknown;
  /** An entry of the Timon home the fence refuses on purpose (configuration, secrets, tokens), computed by the daemon. */
  kept?: unknown;
  /** A Windows worker-slot broker folder (`<slot>\in`) kept on purpose. Additive: older payloads omit it. */
  workerSlot?: unknown;
  /** A whole disk or home folder, which no exception may open. Additive: older payloads omit it. */
  tooWide?: unknown;
  accountRights?: unknown;
  grantable?: unknown;
};

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

/**
 * ICU select key for the fence's name. The daemon's `windows-account` becomes
 * `windowsAccount` (ICU select keys cannot hold a hyphen). Anything unknown
 * stays on `other` (Landlock) so a damaged payload still reads.
 */
export function fenceMechanismSelectKey(mechanism: unknown): 'seatbelt' | 'windowsAccount' | 'landlock' {
  if (mechanism === 'seatbelt') return 'seatbelt';
  if (mechanism === 'windows-account') return 'windowsAccount';
  return 'landlock';
}

/** Payload of the `fence_suspected` event: a refusal that named no path, inside the fence. Read defensively. */
export type FenceSuspectedPayload = {
  said?: unknown;
  mechanism?: unknown;
  backend?: unknown;
};

/**
 * The sentence rendered when a fenced CLI stopped on "Operation not permitted"
 * without naming a path (codex's `os error 1`): nothing to check against the
 * policy, so the fence is named as the likely cause, with where it is changed.
 */
export function fenceSuspicionNotice(payload: FenceSuspectedPayload): string {
  return t('chatPage.fenceSuspected', {
    said: text(payload.said, 'Operation not permitted'),
    mechanism: fenceMechanismSelectKey(payload.mechanism),
    backend: text(payload.backend, '?'),
    settingsPath: settingsPath('system', 'security'),
  });
}

/** `launch`: the mission never started, and this notice is all its thread says. */
export function fenceRefusalEndsTurn(payload: FenceRefusedPayload): boolean {
  return payload.stage === 'launch';
}

export function fenceRefusalNotice(payload: FenceRefusedPayload): string {
  const vars = {
    path: text(payload.display, text(payload.path, '?')),
    access: payload.access === 'write' ? 'write' : 'read',
    mechanism: fenceMechanismSelectKey(payload.mechanism),
    backend: text(payload.backend, '?'),
    stage: payload.stage === 'launch' ? 'launch' : 'run',
    settingsPath: settingsPath('system', 'security'),
  };
  // The gesture depends on where the path is: a Windows slot broker folder kept on purpose needs
  // nothing at any stage; an entry of the Timon home kept on purpose, met by a running turn, needs
  // nothing; any other path of the home (at launch, or a hole in what the fence reopens) is a defect
  // of Timon with a workaround; a credential folder has none; any other folder takes an exception.
  if (payload.workerSlot === true && payload.kept === true) {
    return t('chatPage.fenceRefusedWorkerSlotKept', vars);
  }
  if (payload.timonHome === true) {
    const kept = payload.kept === true && vars.stage === 'run';
    return t(kept ? 'chatPage.fenceRefusedTimonHomeKept' : 'chatPage.fenceRefusedTimonHome', vars);
  }
  // A whole disk or home is never granted: suggesting an exception would send the person nowhere.
  if (payload.tooWide === true) return t('chatPage.fenceRefusedTooWide', vars);
  // The Windows worker account fence follows Windows permissions, not exceptions (L13-10).
  if (payload.accountRights === true) return t('chatPage.fenceRefusedAccountRights', vars);
  if (payload.grantable === true) return t('chatPage.fenceRefusedGrantable', vars);
  return t('chatPage.fenceRefusedProtected', vars);
}
