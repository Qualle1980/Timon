/**
 * Helpers started outside Timon (a detached local worker) publish one JSON
 * state file each. The cockpit line and the Jobs tab already list a running
 * mission's helpers, so a live run is attached there and nowhere else.
 *
 * The folder is a setting, empty by default. Empty means the feature is off:
 * this module does not touch the filesystem. A run is shown only when its
 * state says it is still working AND its process is alive. The bytes we
 * return are the short name, the state and the start time — never the prompt,
 * the output, a path, a command or a token.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import type { SettingDef } from './settings.js';
import { pidAlive } from './host/pid-alive.js';

export const EXTERNAL_HELPER_STATE_DIR_SETTING = 'TIMON_EXTERNAL_HELPER_STATE_DIR';

/** How many state files one read will open, the most recently written first. */
export const EXTERNAL_HELPER_MAX_FILES = 32;
/** A state file larger than this is skipped, not parsed. */
export const EXTERNAL_HELPER_MAX_BYTES = 64 * 1024;
/**
 * A file whose last write is older than this is skipped. A live worker
 * rewrites its file at every step, so a quiet file is not a live run.
 */
export const EXTERNAL_HELPER_MAX_AGE_MS = 48 * 60 * 60 * 1000;
/** How long the missions list will wait for the folder before answering without these runs. */
export const EXTERNAL_HELPER_READ_TIMEOUT_MS = 1_500;

/** States in which the worker is still doing the task. A finished file never counts. */
const WORKING_STATES = new Set(['RUNNING', 'TESTING', 'REVISING']);
/** The writer's task ids: the file name is `<id>.json` and nothing else is opened. */
const FILE_NAME = /^([A-Za-z0-9_-]{1,64})\.json$/;
/** A display name: one path segment, no separators, so a folder path cannot leak through it. */
const SAFE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export const externalHelperStateDirSetting: SettingDef = {
  key: EXTERNAL_HELPER_STATE_DIR_SETTING,
  type: 'string',
  default: '',
  group: 'Missions',
  input: 'directory',
  absolutePath: true,
  advanced: true,
  label: 'External helper state folder',
  description: 'Folder of JSON state files for helpers started outside Timon, one file per run, named with its id. '
    + 'Empty (the default) turns this off and Timon does not open any folder. '
    + 'A run is shown only while its file says it is working and its process is still alive. '
    + 'Only a signed-in person may change this.',
};

/** One run, as far as the reader needs it. `taskId` stays internal. */
export type ExternalHelperRun = {
  taskId: string;
  name: string;
  state: string;
  started_at: number;
};

/** What a response may carry for one run: the three fields the screen shows. */
export type ExternalHelperView = {
  name: string;
  state: string;
  started_at: number;
};

/**
 * The helper row the Jobs tab and the cockpit line already render.
 * `subagent_type` is the state, `description` is the short name.
 * No step and no token count: those are not known, and must not be invented.
 */
export type ExternalHelperRow = {
  task_id: string;
  subagent_type: string;
  description: string;
  started_at: number;
};

type Listed = { name: string; isFile: () => boolean; isSymbolicLink: () => boolean };
type FileStat = { size: number; mtimeMs: number; birthtimeMs?: number };

export type ExternalHelperFs = {
  readdir: (dir: string) => Promise<Listed[]>;
  stat: (file: string) => Promise<FileStat>;
  readFile: (file: string) => Promise<string>;
  alive: (pid: number) => boolean;
};

const defaultFs: ExternalHelperFs = {
  readdir: async (dir) => readdir(dir, { withFileTypes: true }),
  stat: async (file) => stat(file),
  readFile: async (file) => readFile(file, 'utf8'),
  alive: pidAlive,
};

export function publicExternalHelper(run: ExternalHelperRun): ExternalHelperView {
  return { name: run.name, state: run.state, started_at: run.started_at };
}

export function externalHelperRows(runs: readonly ExternalHelperRun[]): ExternalHelperRow[] {
  return runs.map((run) => ({
    task_id: run.taskId,
    subagent_type: run.state,
    description: run.name,
    started_at: run.started_at,
  }));
}

/**
 * The running-mission list this belongs on: no agent, project or task filter,
 * and not the archive-only page. A filtered page must not grow a row the
 * filter did not ask for.
 */
export function attachExternalHelpers(query: {
  status: string | null;
  agent: string | null;
  project: string | null;
  taskId: string | undefined;
  archived: string;
}): boolean {
  return query.status === 'running'
    && !query.agent
    && !query.project
    && !query.taskId
    && query.archived !== 'only';
}

/** Stable id of the grouping row when no wake mission is already on the page. */
export const EXTERNAL_HELPER_MISSION_ID = 'external-helpers';

type MissionLike = {
  id: string;
  source_channel?: string | null;
  helpers?: readonly ExternalHelperRow[] | null;
};

/**
 * Fold live external runs into the list the cockpit and Jobs already read.
 * A wake mission (the General) gains the rows. Otherwise one wake row carries
 * them, so they stay visible while nothing else is running.
 */
export function mergeExternalHelperMissions<T extends MissionLike>(
  missions: readonly T[],
  runs: readonly ExternalHelperRun[],
  agentName: string,
): T[] {
  if (runs.length === 0) return [...missions];
  const helpers = externalHelperRows(runs);
  const wake = missions.findIndex((m) => m.source_channel === 'wake');
  if (wake >= 0) {
    return missions.map((m, i) => (
      i === wake ? { ...m, helpers: [...(m.helpers ?? []), ...helpers] } : m
    ));
  }
  const started = Math.min(...runs.map((run) => run.started_at));
  const synthetic = {
    id: EXTERNAL_HELPER_MISSION_ID,
    agent_name: agentName,
    status: 'running',
    source_channel: 'wake',
    started_at: started,
    running: true,
    mission: '',
    title: null,
    task_id: null,
    task_title: null,
    helpers,
  } as unknown as T;
  return [...missions, synthetic];
}

function shortName(taskId: string, worktree: unknown): string {
  if (typeof worktree === 'string') {
    const base = basename(worktree);
    if (SAFE_NAME.test(base)) return base;
  }
  return taskId;
}

function startedAtOf(file: FileStat, now: number): number | null {
  const birth = typeof file.birthtimeMs === 'number' && file.birthtimeMs > 0 ? file.birthtimeMs : file.mtimeMs;
  if (!Number.isFinite(birth) || birth <= 0) return null;
  return Math.min(Math.round(birth), now);
}

async function readOne(
  dir: string,
  fileName: string,
  info: FileStat,
  fs: ExternalHelperFs,
  now: number,
): Promise<ExternalHelperRun | null> {
  const taskId = FILE_NAME.exec(fileName)?.[1];
  if (!taskId) return null;
  const file = join(dir, fileName);
  let text: string;
  try {
    text = await fs.readFile(file);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const state = typeof record.state === 'string' ? record.state.trim() : '';
  if (!WORKING_STATES.has(state)) return null;
  const pid = record.pid;
  if (typeof pid !== 'number' || !fs.alive(pid)) return null;
  const started = startedAtOf(info, now);
  if (started === null) return null;
  return { taskId, name: shortName(taskId, record.worktree), state, started_at: started };
}

/** The file's stat when it is small and recent enough to open, else null. */
async function openable(
  dir: string,
  name: string,
  fs: ExternalHelperFs,
  now: number,
): Promise<{ name: string; info: FileStat } | null> {
  try {
    const info = await fs.stat(join(dir, name));
    if (!Number.isFinite(info.size) || info.size > EXTERNAL_HELPER_MAX_BYTES) return null;
    if (!Number.isFinite(info.mtimeMs) || now - info.mtimeMs > EXTERNAL_HELPER_MAX_AGE_MS) return null;
    return { name, info };
  } catch {
    return null;
  }
}

/**
 * Live external runs in `dir`. A blank or relative folder is off and reads
 * nothing. A missing folder, a broken file or a file past the bounds is
 * skipped. Never throws.
 */
export async function readExternalHelperRuns(
  dir: string,
  fs: Partial<ExternalHelperFs> = {},
  now = Date.now(),
): Promise<ExternalHelperRun[]> {
  const root = dir.trim();
  if (!root || !isAbsolute(root)) return [];
  const io: ExternalHelperFs = { ...defaultFs, ...fs };
  let listed: Listed[];
  try {
    listed = await io.readdir(root);
  } catch {
    return [];
  }
  const names = listed
    .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && FILE_NAME.test(entry.name))
    .map((entry) => entry.name);
  // Finished runs keep their file, so the folder outgrows the bound. The bound
  // applies after the newest-first order, or old files would hide a live run.
  const recent = (await Promise.all(names.map((name) => openable(root, name, io, now))))
    .filter((file) => file !== null)
    .sort((a, b) => b.info.mtimeMs - a.info.mtimeMs || a.name.localeCompare(b.name))
    .slice(0, EXTERNAL_HELPER_MAX_FILES);
  const runs: ExternalHelperRun[] = [];
  for (const { name, info } of recent) {
    const run = await readOne(root, name, info, io, now);
    if (run) runs.push(run);
  }
  return runs;
}

/** The list read, bounded so a stuck folder cannot hold the missions response. */
export function readExternalHelperRunsBounded(
  dir: string,
  timeoutMs = EXTERNAL_HELPER_READ_TIMEOUT_MS,
  fs: Partial<ExternalHelperFs> = {},
): Promise<ExternalHelperRun[]> {
  const root = dir.trim();
  if (!root || !isAbsolute(root)) return Promise.resolve([]);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve([]), timeoutMs);
    readExternalHelperRuns(root, fs).then(
      (runs) => { clearTimeout(timer); resolve(runs); },
      () => { clearTimeout(timer); resolve([]); },
    );
  });
}
