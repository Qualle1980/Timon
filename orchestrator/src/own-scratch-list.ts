/**
 * Read-only list of what the General may offer on a `path_delete` card from its own scratch
 * folders (`cache`, `tmp`, `scratch`, and the children of `cache/tmp`). Same protection as
 * `inspectPath` — never a second rule list. Nothing is deleted here; the evening run only stores
 * the result, and the General asks with the normal card after the person confirms.
 *
 * Listing bound: `LIST_MAX_MS` (8 s). Kept equal to today's cap so the evening step, the backup
 * and the shutdown are never held longer than before. Candidates are named first (cheap readdir);
 * each inspect then gets an equal share of the remaining time so one slow folder cannot hide the
 * others. A size walk that times out still keeps the entry (size marked unmeasured); protection
 * that never finishes leaves the entry out and increments `undecidedCount`.
 */
import { buildProtectionContext, type ProtectionAsking } from './general-path-delete.js';
import { loadConfig } from './agent.js';
import { dbApi } from './db.js';
import { mainAgentName } from './main-agent.js';
import { settingStr } from './settings.js';
import {
  COUNT_MAX_ENTRIES,
  COUNT_MAX_MS,
  OWN_SCRATCH_NAMES,
  compareKey,
  inspectPath,
  isWithin,
  nodeDisk,
  pathApiFor,
  type DiskApi,
  type PathSnapshot,
  type ProtectionContext,
} from './path-delete-rules.js';

/** Younger than this is "recent", not forgotten. */
export const RECENT_MAX_MS = 24 * 60 * 60_000;
/** Cap on how many offerable entries one list returns. */
export const LIST_MAX_ENTRIES = 600;
/**
 * Whole-list inspect budget. Same 8 s as before: each candidate gets a fair slice of this window
 * so the evening step stays in the same order of magnitude of stall; a hard stop at 2× still
 * aborts if a single syscall overshoots every slice.
 */
export const LIST_MAX_MS = 8_000;

export type LeftoverAge = 'recent' | 'forgotten';

/** One direct child that `path_delete` would accept (or accept once size is known). */
export type OwnScratchEntry = {
  path: string;
  name: string;
  kind: 'file' | 'directory';
  files: number;
  dirs: number;
  bytes: number;
  /**
   * False when the size walk did not finish in time. `bytes` must not be treated as a real total
   * (never summed into forgottenBytes as if it were 0 of measured content).
   */
  sizeMeasured: boolean;
  empty: boolean;
  /** mtime of the entry itself (not of nested files). */
  mtimeMs: number;
  age: LeftoverAge;
  /** Parent scratch name: cache | tmp | scratch, or `cache/tmp` for children of that container. */
  under: string;
  /** A short sample of direct child names. */
  sampleNames?: string[];
};

export type OwnScratchListResult = {
  workDir: string | null;
  listedAt: number;
  entries: OwnScratchEntry[];
  /** Forgotten entries only (age), for the evening summary and Needs you. */
  forgotten: OwnScratchEntry[];
  forgottenCount: number;
  /** Sum of measured sizes only; unmeasured entries contribute nothing here. */
  forgottenBytes: number;
  recentCount: number;
  /** True when the list stopped early (time or entry cap) before every candidate was decided. */
  truncated: boolean;
  /** Candidates whose protection check could not finish in time; not offered. */
  undecidedCount: number;
  /** Why there is no work folder, when the list is empty for that reason. */
  reason?: string;
};

export type OwnScratchListDeps = {
  context: (asking?: ProtectionAsking) => ProtectionContext;
  disk: DiskApi;
  now: () => number;
  /** Resolve the General's work folder when no asking mission is given. */
  resolveWorkDir: () => string | null;
  limits?: { maxEntries: number; maxMs: number; recentMaxMs: number; inspectMaxEntries: number; inspectMaxMs: number };
};

function defaultResolveWorkDir(): string | null {
  const main = mainAgentName();
  if (!main) return null;
  // A running main-agent mission already carries the live cwd (override or config).
  for (const m of dbApi.listRunningMissions()) {
    if (m.agent_name.toLowerCase() !== main.toLowerCase()) continue;
    if (m.cwd_override) return m.cwd_override;
    try {
      const cwd = loadConfig(m.agent_name).cwd;
      if (cwd) return cwd;
    } catch { /* agent gone */ }
  }
  try {
    const cwd = loadConfig(main).cwd;
    return cwd && cwd.trim() ? cwd : null;
  } catch {
    return null;
  }
}

const defaultDeps = (): OwnScratchListDeps => ({
  context: buildProtectionContext,
  disk: nodeDisk,
  now: () => Date.now(),
  resolveWorkDir: defaultResolveWorkDir,
});

let testDeps: Partial<OwnScratchListDeps> = {};
/** Tests only. */
export function setOwnScratchListDepsForTest(deps: Partial<OwnScratchListDeps>): void {
  testDeps = deps;
}

/**
 * Asking for the protection context of a list call.
 * With a mission: that mission's scratch exception.
 * Without: the main agent's work folder as `ownWorkDir` (evening), same rules, not looser.
 */
export function askingForList(missionId?: string, workDir?: string | null): ProtectionAsking | undefined {
  if (missionId) return { missionId };
  if (workDir) return { ownWorkDir: workDir };
  return undefined;
}

function ageOf(mtimeMs: number, now: number, recentMaxMs: number): LeftoverAge {
  return now - mtimeMs < recentMaxMs ? 'recent' : 'forgotten';
}

function toEntry(
  snap: PathSnapshot,
  mtimeMs: number,
  under: string,
  now: number,
  recentMaxMs: number,
  sizeMeasured: boolean,
): OwnScratchEntry {
  return {
    path: snap.path,
    name: snap.name,
    kind: snap.kind,
    files: sizeMeasured ? snap.files : 0,
    dirs: sizeMeasured ? snap.dirs : 0,
    bytes: sizeMeasured ? snap.bytes : 0,
    sizeMeasured,
    empty: sizeMeasured ? snap.empty : false,
    mtimeMs,
    age: ageOf(mtimeMs, now, recentMaxMs),
    under,
  };
}

type Candidate = { full: string; under: string; mtimeMs: number; directory: boolean };

/**
 * Direct children of the General's scratch folders that `path_delete` would accept.
 * `cache/tmp` is a container only: its children are listed, never the folder itself.
 * File contents are never read.
 */
export function listOwnScratchLeftovers(
  opts: { missionId?: string; workDir?: string | null; maxEntries?: number; sampleNames?: boolean; besideRunning?: boolean } = {},
  injected: Partial<OwnScratchListDeps> = {},
): OwnScratchListResult {
  const deps: OwnScratchListDeps = { ...defaultDeps(), ...testDeps, ...injected };
  const limits = {
    maxEntries: opts.maxEntries ?? LIST_MAX_ENTRIES,
    maxMs: LIST_MAX_MS,
    recentMaxMs: RECENT_MAX_MS,
    inspectMaxEntries: COUNT_MAX_ENTRIES,
    inspectMaxMs: COUNT_MAX_MS,
    ...deps.limits,
  };
  const now = deps.now();
  const workDir = opts.workDir !== undefined ? opts.workDir : (opts.missionId ? null : deps.resolveWorkDir());
  // When a mission asks, its cwd comes from the protection context; evening passes workDir.
  const asking = askingForList(opts.missionId, workDir ?? deps.resolveWorkDir());
  const empty = (extra: Partial<OwnScratchListResult> = {}): OwnScratchListResult => ({
    workDir: workDir ?? (asking && 'ownWorkDir' in asking ? asking.ownWorkDir : null),
    listedAt: now,
    entries: [],
    forgotten: [],
    forgottenCount: 0,
    forgottenBytes: 0,
    recentCount: 0,
    truncated: false,
    undecidedCount: 0,
    ...extra,
  });
  if (!asking) return empty({ reason: 'no General work folder to list' });

  // `besideRunning`: name what is there also while a mission works in the folder, so that a report can
  // count it. Listing only: every move is checked again with the protection that refuses such a folder.
  const full = deps.context(asking);
  const ctx = opts.besideRunning ? { ...full, workDirs: [] } : full;
  const resolvedWork = ctx.ownWorkDirs?.[0] ?? ('ownWorkDir' in asking ? asking.ownWorkDir : null);
  if (!resolvedWork) return empty({ workDir: null, reason: 'no General work folder to list' });

  const api = pathApiFor(ctx.platform);
  const started = deps.now();
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  let truncated = false;
  let undecidedCount = 0;

  // The TIMON bin (`leftover-park.ts`) is no leftover, wherever it was set to.
  const parked = settingStr('TIMON_PARKED_DIR').trim();
  const pushCandidate = (full: string, under: string): void => {
    if (parked && (isWithin(full, parked, ctx.platform) || isWithin(parked, full, ctx.platform))) return;
    const key = compareKey(full, ctx.platform);
    if (seen.has(key)) return;
    seen.add(key);
    try {
      const stat = deps.disk.lstat(full);
      candidates.push({ full, under, mtimeMs: stat.mtimeMs, directory: stat.isDirectory() });
    } catch { /* the entry disappeared while listing */ }
  };

  // Phase 1: name every candidate (cheap readdir + mtime). Always finish naming so a slow
  // inspect later cannot hide siblings; the wall budget is spent in phase 2.
  const scratchDirs = ctx.ownScratchDirs ?? [];
  for (const scratch of scratchDirs) {
    const scratchName = api.basename(scratch);
    if (!OWN_SCRATCH_NAMES.includes(scratchName)) continue;
    let names: string[];
    try { names = deps.disk.readdir(scratch); } catch { continue; }
    // cache/tmp is a container: list its children, never offer the folder itself.
    if (scratchName === 'cache') {
      const tmpInside = api.join(scratch, 'tmp');
      let tmpIsRealDir = false;
      try {
        const st = deps.disk.lstat(tmpInside);
        tmpIsRealDir = !st.isSymbolicLink() && st.isDirectory();
      } catch { /* absent */ }
      if (tmpIsRealDir) {
        let inner: string[];
        try { inner = deps.disk.readdir(tmpInside); } catch { inner = []; }
        for (const name of inner) pushCandidate(api.join(tmpInside, name), 'cache/tmp');
      }
    }
    for (const name of names) {
      if (scratchName === 'cache' && name === 'tmp') continue;
      pushCandidate(api.join(scratch, name), scratchName);
    }
  }

  // Inspect forgotten entries first, with cheap files ahead of directory walks.
  candidates.sort((a, b) => Number(ageOf(a.mtimeMs, now, limits.recentMaxMs) === 'recent')
    - Number(ageOf(b.mtimeMs, now, limits.recentMaxMs) === 'recent')
    || Number(a.directory) - Number(b.directory));

  // Phase 2: each candidate gets an equal share of the time still left, so one slow folder cannot
  // spend the whole evening cap, and what quick ones leave over goes to those after them.
  // A hard ceiling (2× the list budget) still stops runaway overshoot from a single syscall.
  const entries: OwnScratchEntry[] = [];
  const hardDeadline = started + limits.maxMs * 2;
  for (let i = 0; i < candidates.length; i++) {
    if (entries.length >= limits.maxEntries) {
      truncated = true;
      undecidedCount += candidates.length - i;
      break;
    }
    if (deps.now() > hardDeadline) {
      truncated = true;
      undecidedCount += candidates.length - i;
      break;
    }
    const cand = candidates[i]!;
    const timeLeft = Math.max(0, started + limits.maxMs - deps.now());
    const fairMs = Math.min(limits.inspectMaxMs, Math.max(1, Math.floor(timeLeft / (candidates.length - i))));
    const inspected = inspectPath(cand.full, ctx, deps.disk, {
      maxEntries: limits.inspectMaxEntries,
      maxMs: fairMs,
      unmeasuredOnTimeout: true,
    });
    if (!inspected.ok) {
      // Protection refused (runtime, link, repo, ...) — not offered, not undecided.
      continue;
    }
    const entry = toEntry(
      inspected.snapshot,
      cand.mtimeMs,
      cand.under,
      now,
      limits.recentMaxMs,
      inspected.sizeMeasured,
    );
    if (opts.sampleNames && entry.kind === 'directory') {
      try { entry.sampleNames = deps.disk.readdir(entry.path).slice(0, 4); } catch { /* the folder may have gone */ }
    }
    entries.push(entry);
  }

  const forgotten = entries.filter((e) => e.age === 'forgotten');
  const forgottenBytes = forgotten.reduce((sum, e) => (e.sizeMeasured ? sum + e.bytes : sum), 0);
  return {
    workDir: resolvedWork,
    listedAt: now,
    entries,
    forgotten,
    forgottenCount: forgotten.length,
    forgottenBytes,
    recentCount: entries.length - forgotten.length,
    truncated,
    undecidedCount,
  };
}

/**
 * Byte size in decimal units, English short form — same thresholds as `app/src/lib/intl.ts`
 * `formatBytes` (1 000 / 1 000 000), so the evening detail and Needs you show the same number.
 */
export function formatLeftoverBytes(bytes: number): string {
  const [value, unit] = bytes < 1000
    ? [bytes, 'byte' as const]
    : bytes < 1_000_000
      ? [bytes / 1000, 'kilobyte' as const]
      : bytes < 1_000_000_000
        ? [bytes / 1_000_000, 'megabyte' as const]
        : [bytes / 1_000_000_000, 'gigabyte' as const];
  return new Intl.NumberFormat('en', {
    style: 'unit',
    unit,
    unitDisplay: 'short',
    maximumFractionDigits: value < 10 ? 1 : 0,
  }).format(value);
}

/** Short English line for a workday-end step detail (≤400 chars after the purge text). */
export function leftoversDetail(list: OwnScratchListResult): string {
  if (list.forgottenCount === 0) return 'no forgotten leftovers';
  const unmeasured = list.forgotten.filter((e) => !e.sizeMeasured).length;
  let size: string;
  if (list.forgotten.every((e) => !e.sizeMeasured)) {
    size = 'size not measured';
  } else {
    size = formatLeftoverBytes(list.forgottenBytes);
    if (unmeasured > 0) size += ' (some sizes not measured)';
  }
  const cap = list.truncated ? ' (list truncated)' : '';
  const undecided = list.undecidedCount > 0 ? `, ${list.undecidedCount} undecided` : '';
  return `${list.forgottenCount} leftover${list.forgottenCount === 1 ? '' : 's'}, ${size}${undecided}${cap}`;
}
