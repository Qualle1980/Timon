/**
 * Read-only list of what the General may offer on a `path_delete` card from its own scratch
 * folders (`cache`, `tmp`, `scratch`, and the children of `cache/tmp`). Same protection as
 * `inspectPath` — never a second rule list. Nothing is deleted here; the evening run only stores
 * the result, and the General asks with the normal card after the person confirms.
 */
import { buildProtectionContext, type ProtectionAsking } from './general-path-delete.js';
import { loadConfig } from './agent.js';
import { dbApi } from './db.js';
import { mainAgentName } from './main-agent.js';
import {
  COUNT_MAX_ENTRIES,
  COUNT_MAX_MS,
  OWN_SCRATCH_NAMES,
  compareKey,
  inspectPath,
  nodeDisk,
  pathApiFor,
  type DiskApi,
  type PathSnapshot,
  type ProtectionContext,
} from './path-delete-rules.js';

/** Younger than this is "recent", not forgotten. */
export const RECENT_MAX_MS = 24 * 60 * 60_000;
/** Cap on how many offerable entries one list returns. */
export const LIST_MAX_ENTRIES = 100;
/** Whole-list wall clock; a slow disk must not hold the evening step. */
export const LIST_MAX_MS = 8_000;

export type LeftoverAge = 'recent' | 'forgotten';

/** One direct child that `path_delete` would accept. */
export type OwnScratchEntry = {
  path: string;
  name: string;
  kind: 'file' | 'directory';
  files: number;
  dirs: number;
  bytes: number;
  empty: boolean;
  /** mtime of the entry itself (not of nested files). */
  mtimeMs: number;
  age: LeftoverAge;
  /** Parent scratch name: cache | tmp | scratch, or `cache/tmp` for children of that container. */
  under: string;
};

export type OwnScratchListResult = {
  workDir: string | null;
  listedAt: number;
  entries: OwnScratchEntry[];
  /** Forgotten entries only (age), for the evening summary and Needs you. */
  forgotten: OwnScratchEntry[];
  forgottenCount: number;
  forgottenBytes: number;
  recentCount: number;
  /** True when the list stopped early (time or entry cap). */
  truncated: boolean;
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

function toEntry(snap: PathSnapshot, mtimeMs: number, under: string, now: number, recentMaxMs: number): OwnScratchEntry {
  return {
    path: snap.path,
    name: snap.name,
    kind: snap.kind,
    files: snap.files,
    dirs: snap.dirs,
    bytes: snap.bytes,
    empty: snap.empty,
    mtimeMs,
    age: ageOf(mtimeMs, now, recentMaxMs),
    under,
  };
}

/**
 * Direct children of the General's scratch folders that `path_delete` would accept.
 * `cache/tmp` is a container only: its children are listed, never the folder itself.
 * File contents are never read.
 */
export function listOwnScratchLeftovers(
  opts: { missionId?: string; workDir?: string | null } = {},
  injected: Partial<OwnScratchListDeps> = {},
): OwnScratchListResult {
  const deps: OwnScratchListDeps = { ...defaultDeps(), ...testDeps, ...injected };
  const limits = {
    maxEntries: LIST_MAX_ENTRIES,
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
    ...extra,
  });
  if (!asking) return empty({ reason: 'no General work folder to list' });

  const ctx = deps.context(asking);
  const resolvedWork = ctx.ownWorkDirs?.[0] ?? ('ownWorkDir' in asking ? asking.ownWorkDir : null);
  if (!resolvedWork) return empty({ workDir: null, reason: 'no General work folder to list' });

  const api = pathApiFor(ctx.platform);
  const started = deps.now();
  const entries: OwnScratchEntry[] = [];
  let truncated = false;
  const seen = new Set<string>();

  const pushIfOk = (full: string, under: string): void => {
    if (truncated) return;
    if (deps.now() - started > limits.maxMs) { truncated = true; return; }
    if (entries.length >= limits.maxEntries) { truncated = true; return; }
    const key = compareKey(full, ctx.platform);
    if (seen.has(key)) return;
    let mtimeMs = 0;
    try {
      mtimeMs = deps.disk.lstat(full).mtimeMs;
    } catch {
      return;
    }
    const inspected = inspectPath(full, ctx, deps.disk, {
      maxEntries: limits.inspectMaxEntries,
      maxMs: limits.inspectMaxMs,
    });
    if (!inspected.ok) return;
    seen.add(key);
    entries.push(toEntry(inspected.snapshot, mtimeMs, under, now, limits.recentMaxMs));
  };

  const scratchDirs = ctx.ownScratchDirs ?? [];
  for (const scratch of scratchDirs) {
    if (truncated) break;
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
        for (const name of inner) {
          pushIfOk(api.join(tmpInside, name), 'cache/tmp');
          if (truncated) break;
        }
      }
    }
    for (const name of names) {
      if (truncated) break;
      // Skip the cache/tmp container itself; its children were listed above.
      if (scratchName === 'cache' && name === 'tmp') continue;
      pushIfOk(api.join(scratch, name), scratchName);
    }
  }

  const forgotten = entries.filter((e) => e.age === 'forgotten');
  const forgottenBytes = forgotten.reduce((sum, e) => sum + e.bytes, 0);
  return {
    workDir: resolvedWork,
    listedAt: now,
    entries,
    forgotten,
    forgottenCount: forgotten.length,
    forgottenBytes,
    recentCount: entries.length - forgotten.length,
    truncated,
  };
}

/** Short English line for a workday-end step detail (≤400 chars after the purge text). */
export function leftoversDetail(list: OwnScratchListResult): string {
  if (list.forgottenCount === 0) return 'no forgotten leftovers';
  const mb = Math.max(1, Math.round(list.forgottenBytes / (1024 * 1024)));
  const size = list.forgottenBytes < 1024 * 1024
    ? `${Math.max(1, Math.round(list.forgottenBytes / 1024))} KB`
    : `${mb} MB`;
  const cap = list.truncated ? ' (list truncated)' : '';
  return `${list.forgottenCount} leftover${list.forgottenCount === 1 ? '' : 's'}, ${size}${cap}`;
}
