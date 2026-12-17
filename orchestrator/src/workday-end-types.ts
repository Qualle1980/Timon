/**
 * Shared shapes for the end-of-workday run (German UI: Feierabend).
 * The daemon finishes background work; an external guard powers the PC off.
 * This package never issues a shutdown command.
 */

/** `memory` and `dream` come after the steps that tidy up and before the backup: if time runs out, only they are cut. */
export const WORKDAY_END_STEPS = [
  'missions', 'judge', 'cleanup', 'cli-update', 'note-links', 'memory', 'dream', 'backup',
] as const;
export type WorkdayStepId = (typeof WORKDAY_END_STEPS)[number];

export type WorkdayStepState =
  | 'waiting'
  | 'running'
  | 'done'
  | 'failed'
  | 'skipped'
  | 'timeout';

/** Public run states written to the guard contract file. */
export type WorkdayContractState = 'running' | 'ready' | 'cancelled';

/** Stored run states (includes restart recovery). */
export type WorkdayRunState = WorkdayContractState | 'interrupted';

/** Optional structured result of a step (cleanup leftovers; note-links preview/write). */
export type WorkdayStepResult = {
  leftovers?: {
    forgottenCount: number;
    forgottenBytes: number;
    recentCount: number;
    truncated: boolean;
    workDir: string | null;
    entries: ReadonlyArray<{
      path: string;
      name: string;
      kind: 'file' | 'directory';
      bytes: number;
      age: 'recent' | 'forgotten';
      under: string;
      mtimeMs: number;
      files: number;
      dirs: number;
      empty: boolean;
    }>;
  };
  noteLinks?: {
    preview: boolean;
    linked: number;
    leftWithoutReason: number;
    skipped: number;
    entries: ReadonlyArray<{
      path: string;
      action: 'linked' | 'left_without_reason' | 'skipped';
      link: string | null;
      reason: string;
    }>;
  };
};

export type WorkdayStep = {
  id: WorkdayStepId;
  state: WorkdayStepState;
  startedAt: string | null;
  endedAt: string | null;
  detail: string;
  done: number | null;
  total: number | null;
  result?: WorkdayStepResult | null;
};

export type WorkdayRun = {
  id: string;
  state: WorkdayRunState;
  probe: boolean;
  startedAt: string;
  endedAt: string | null;
  deadlineAt: string;
  steps: WorkdayStep[];
  reportDismissed: boolean;
};

/** Guard contract the daemon writes under `<TIMON_HOME>/tmp/workday-end.json`. */
export type WorkdayEndContract = {
  runId: string;
  state: WorkdayContractState;
  probe: boolean;
  step: WorkdayStepId | null;
  updatedAt: string;
  deadlineAt: string;
};

/** Guard status file written outside the daemon; read tolerantly. */
export type WorkdayGuardState = {
  runId: string;
  state: 'watching' | 'countdown' | 'cancelled' | 'off';
  shutdownAt: string | null;
  reason: string;
  at: string;
};

export const STEP_LIMIT_MS: Readonly<Record<WorkdayStepId, number>> = {
  missions: 30 * 60_000,
  judge: 45 * 60_000,
  cleanup: 15 * 60_000,
  'cli-update': 15 * 60_000,
  'note-links': 10 * 60_000,
  memory: 20 * 60_000,
  dream: 30 * 60_000,
  backup: 20 * 60_000,
};

/** Whole run ends after this, even if a step is still going. */
export const RUN_LIMIT_MS = 2 * 60 * 60_000;

/** Contract file refresh while a run is active. */
export const CONTRACT_HEARTBEAT_MS = 15_000;

export const WORKDAY_END_TASK_SETTING = 'TIMON_WORKDAY_END_TASK';
export const WORKDAY_CLI_UPDATE_TASK_SETTING = 'TIMON_WORKDAY_CLI_UPDATE_TASK';
