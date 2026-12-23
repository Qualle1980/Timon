/**
 * Shared shapes for the end-of-workday run (German UI: Feierabend).
 * The daemon finishes background work; an external guard powers the PC off.
 * This package never issues a shutdown command.
 */

/**
 * `unsaved`, `finish`, `news`, `memory`, `dream` and `adviser` come after the steps that tidy up and before the backup: if time runs out,
 * only they are cut. `adviser` follows `dream`, so that it sees the proposals the two thinking steps just made.
 * `night` (off by default, `night-shift.ts`) comes after all of them and before the backup, so the backup holds its result.
 * `backup-check` follows the backup and has its own reserved time.
 */
export const WORKDAY_END_STEPS = [
  'missions', 'judge', 'cleanup', 'cli-update', 'note-links', 'unsaved', 'finish', 'news', 'memory', 'dream', 'adviser', 'night',
  'backup', 'backup-check',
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

export type UnsavedProjectReason = 'folder' | 'timeout' | 'git_failed' | 'too_large';

export type UnsavedProject = {
  slug: string;
  /** `unreadable` says it could not be read (see `reason`); it is never shown as clean. */
  state: 'unsaved' | 'unreadable';
  /** Files changed or new that no commit holds. */
  uncommitted: number;
  /** Commits on a local branch that no remote branch holds; null when the repository has no remote. */
  unpushed: number | null;
  noRemote: boolean;
  reason?: UnsavedProjectReason;
};

export type UnsavedResult = {
  /** Projects that are git repositories and were read or tried. */
  checked: number;
  clean: number;
  unreadable: number;
  noRemote: number;
  /** The projects that are not clean, at most `UNSAVED_LIST_MAX`. */
  projects: ReadonlyArray<UnsavedProject>;
};

export const UNSAVED_LIST_MAX = 50;

export type NewsProposal = {
  repo: string;
  tag: string;
  title: string;
  why: string;
  effort: 'small' | 'medium' | 'large';
  /** The upstream PR number, only when the release notes of this very release cite it. */
  pr?: number;
  /** The open item this concerns (words of our own list); only such a proposal reaches the morning report. */
  related?: string;
  /** The release page; taken from the release the proposal names, never from the model's words. */
  url: string;
};

export type NewsResult = {
  /** Repositories read, and the new releases found in them since the last look. */
  repos: number;
  releases: number;
  proposals: ReadonlyArray<NewsProposal>;
};

export const NEWS_PROPOSALS_MAX = 5;

/** What the evening adviser decided: counts per kind and the decisions with their reasons (`evening-adviser.ts`). */
export type AdviserStepEntry = {
  kind: 'rule' | 'leftover' | 'idea' | 'note' | 'todo';
  decision: string;
  label: string;
  reason: string;
  labelDe?: string | undefined;
  reasonDe?: string | undefined;
  proposalId?: number;
  /** Absolute path of an asked leftover; the morning card moves exactly this entry. */
  path?: string;
};

export type AdviserStepSummary = {
  rules: { adopted: number; dropped: number; asked: number; waiting: number };
  /**
   * `lost`: leftovers that vanished without a record in the Recycle Bin. `noBin`: leftovers not
   * moved because the Recycle Bin of their drive cannot be relied on. Both are absent in a result
   * stored before the adviser counted them.
   */
  leftovers: {
    trashed: number; left: number; asked: number; unchecked: number; lost?: number; noBin?: number; parked?: number;
    found?: number; binned?: number; busy?: number; notChecked?: number;
  };
  ideas: { dropped: number; kept: number };
  /** Open items closed with a merged commit as evidence. Absent in an older result. */
  todos?: { closed: number; kept: number };
  /** Vault duplicate proposals. Absent in a result stored before the adviser looked at them. */
  notes?: { applied: number; dropped: number; asked: number };
  asked: number;
  waitingRules: number;
  entries: ReadonlyArray<AdviserStepEntry>;
  askedEntries?: ReadonlyArray<AdviserStepEntry>;
  trashedEntries?: ReadonlyArray<{ path: string; name: string; bytes: number }>;
  /** Leftovers put aside into "Aufgehoben" after three days without an answer. */
  parkedEntries?: ReadonlyArray<{ path: string; name: string; to: string }>;
  /** Leftovers that vanished without a record in the Recycle Bin, with their real paths. */
  lostEntries?: ReadonlyArray<{ path: string; name: string }>;
  /** The drives whose Recycle Bin cannot be relied on, as the person names them (`E:`). */
  noBinDrives?: ReadonlyArray<string>;
  /** Leftovers moved into the TIMON bin of a drive without a Recycle Bin. */
  binnedEntries?: ReadonlyArray<{ path: string; name: string; to: string }>;
};

export const ADVISER_ENTRIES_MAX = 60;

/** Optional structured result of a step (cleanup leftovers; note-links preview/write). */
export type WorkdayStepResult = {
  /** Step `adviser`: what the independent model decided in the evening. */
  adviser?: AdviserStepSummary;
  /** Step `unsaved`: what a project holds that no commit or remote has yet. Only projects that are not clean. */
  unsaved?: UnsavedResult;
  /** Step `news`: what the release notes of the watched repositories could mean for Timon. */
  news?: NewsResult;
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
  unsaved: 5 * 60_000,
  finish: 9 * 60_000,
  news: 8 * 60_000,
  memory: 20 * 60_000,
  dream: 30 * 60_000,
  adviser: 15 * 60_000,
  /** Added to the run limit when the night shift is on, so that no other step pays for it (`nightShiftExtraMs`). */
  night: 120 * 60_000,
  backup: 20 * 60_000,
  /** Reserved after the backup: the backup stops that much before the run limit, so the check is never the step that is cut. */
  'backup-check': 5 * 60_000,
};

/** Whole run ends after this, even if a step is still going; the night shift adds its own time on top. */
export const RUN_LIMIT_MS = 2 * 60 * 60_000;

/** Contract file refresh while a run is active. */
export const CONTRACT_HEARTBEAT_MS = 15_000;

export const WORKDAY_END_TASK_SETTING = 'TIMON_WORKDAY_END_TASK';
export const WORKDAY_CLI_UPDATE_TASK_SETTING = 'TIMON_WORKDAY_CLI_UPDATE_TASK';
