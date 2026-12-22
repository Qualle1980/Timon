/**
 * Fresh General session when a new project starts (or its first plan lands) and
 * the current context is already large. The route only queues a request; the
 * handoff itself runs at the next clean end of turn (`agent.ts`), never mid-turn.
 */
import { settingInt } from './settings.js';

export const GENERAL_FRESH_ON_PROJECT_MIN_SETTING = 'TIMON_GENERAL_FRESH_ON_PROJECT_MIN_TOKENS';
export const GENERAL_FRESH_ON_PROJECT_MIN_DEFAULT = 30_000;

/** The configured minimum, or the default when the registry is unavailable. 0 turns the feature off. */
export function generalFreshOnProjectMinTokens(read: (key: string) => number = settingInt): number {
  let value: number;
  try { value = read(GENERAL_FRESH_ON_PROJECT_MIN_SETTING); } catch { value = GENERAL_FRESH_ON_PROJECT_MIN_DEFAULT; }
  if (!Number.isFinite(value) || value < 0) return GENERAL_FRESH_ON_PROJECT_MIN_DEFAULT;
  return Math.round(value);
}

/**
 * Whether a live General should be asked for a `new_project` handoff: session
 * present, context at or above the minimum, this project not already handled,
 * and no handoff already in flight.
 */
export function freshOnProjectDue(input: {
  readonly tokens: number | null | undefined;
  readonly minTokens: number;
  readonly hasSession: boolean;
  readonly alreadyFiredForProject: boolean;
  readonly handoffPending: boolean;
  /**
   * Context at the session's first answer. The minimum counts what the session grew by, like the
   * threshold path: a fresh General already carries its rules and tools, and that base alone must
   * never trigger a handoff (it would hand off right after a fresh start).
   */
  readonly sessionStartTokens?: number | null;
}): boolean {
  if (input.minTokens <= 0) return false;
  if (!input.hasSession) return false;
  if (input.alreadyFiredForProject) return false;
  if (input.handoffPending) return false;
  if (typeof input.tokens !== 'number' || !Number.isFinite(input.tokens) || input.tokens <= 0) return false;
  const start = input.sessionStartTokens;
  const base = typeof start === 'number' && Number.isFinite(start) && start > 0 ? start : 0;
  return input.tokens - base >= input.minTokens;
}

/**
 * Whether a released or idle General (no live session) must be armed for a fresh
 * start right away: the end-of-turn handoff cannot run, and the person's next
 * message must not resume the old session (live install 14/12/2026).
 */
export function idleFreshOnProjectDue(input: {
  readonly minTokens: number;
  readonly hasLiveGeneral: boolean;
  readonly alreadyFiredForProject: boolean;
}): boolean {
  if (input.minTokens <= 0) return false;
  if (input.alreadyFiredForProject) return false;
  return !input.hasLiveGeneral;
}

/**
 * Whether a conversation is already filed under a project other than the one starting now. Only then is
 * its context another job's: a conversation that belongs to no other project is where this very project
 * came from, and a handoff would clear what was agreed for it.
 */
export function belongsToAnotherProject(linkedProjects: readonly string[], project: string): boolean {
  return linkedProjects.some((linked) => linked !== project);
}

/** Projects that already queued or skipped a fresh-on-project handoff this process. */
const firedProjects = new Set<string>();
/** Mission → project slug waiting for the next clean end of turn, and when it was queued. */
const pendingByMission = new Map<string, { readonly project: string; readonly since: number }>();

/**
 * Longest a queued new-project handoff waits for background helpers to finish. A helper whose end
 * notification was lost looks alive for ever; after this the handoff goes ahead anyway.
 */
export const FRESH_ON_PROJECT_HOLD_MAX_MS = 45 * 60_000;

/**
 * Whether a queued new-project handoff must keep waiting: the handoff makes the General stop what it
 * runs, so background helpers (Agent tool subagents) still running must not be cut off by it.
 */
export function freshOnProjectHeldBack(input: {
  readonly pendingSince: number | null;
  readonly now: number;
  readonly backgroundHelpers: number;
}): boolean {
  if (input.pendingSince === null || input.backgroundHelpers <= 0) return false;
  return input.now - input.pendingSince < FRESH_ON_PROJECT_HOLD_MAX_MS;
}

export function projectFreshAlreadyFired(project: string): boolean {
  return firedProjects.has(project);
}

export function markProjectFreshFired(project: string): void {
  firedProjects.add(project);
}

/** Queue a handoff for this mission at its next clean end of turn; marks the project once. */
export function notePendingFreshOnProject(missionId: string, project: string, now: number = Date.now()): void {
  pendingByMission.set(missionId, { project, since: now });
  firedProjects.add(project);
}

export function peekPendingFreshOnProject(missionId: string): string | null {
  return pendingByMission.get(missionId)?.project ?? null;
}

/** When the pending request of this mission was queued, or null when none waits. */
export function pendingFreshOnProjectSince(missionId: string): number | null {
  return pendingByMission.get(missionId)?.since ?? null;
}

/** Take and clear a pending project for this mission, or null when none waits. */
export function takePendingFreshOnProject(missionId: string): string | null {
  const pending = pendingByMission.get(missionId);
  if (pending === undefined) return null;
  pendingByMission.delete(missionId);
  return pending.project;
}

/** Test-only: forget every project and pending mission. */
export function clearFreshOnProjectForTest(): void {
  firedProjects.clear();
  pendingByMission.clear();
}
