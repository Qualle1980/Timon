/**
 * L1 adaptive admission: the biggest running programs by RAM, so a start held
 * back for memory can tell the owner what he could close ("chrome 2.2 GB,
 * Code 2.1 GB, Discord 1.1 GB").
 *
 * ONE fixed command per OS (Windows `tasklist /FO CSV /NH`, others
 * `ps -axo pid=,rss=,comm=`), without a window, with a short timeout, cached.
 * The program is named by its ABSOLUTE path and started with `execFile`
 * directly, not through the host adapter: its binary resolver walks PATH
 * synchronously, and a stale network share in PATH would freeze the event
 * loop before the timeout even starts. Nothing on this path is synchronous.
 * A caller reads the cache synchronously; a stale cache starts a refresh in
 * the background. The admission reads it only while a start is held back for
 * memory, never per sample. Any failure is "no list" (null), never a throw:
 * the message then simply names no programs.
 */
import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import type { ExecOpts, ExecResult } from './types.js';

export type ProgramRam = { name: string; mb: number };

/** The only commands this module runs (launch inventory class S: fixed arguments). */
export const TASKLIST_ARGS = ['/FO', 'CSV', '/NH'] as const;
export const PS_ARGS = ['-axo', 'pid=,rss=,comm='] as const;
export const PS_PATH = '/bin/ps';

/** `%SystemRoot%\System32\tasklist.exe`, never a PATH lookup. */
export function tasklistPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
  return `${root.replace(/[\\/]+$/, '')}\\System32\\tasklist.exe`;
}

const PROGRAMS_MAX_BUFFER = 4 * 1024 * 1024;

/** `execFile` on an absolute path, bounded, never throwing: the one way this module starts a program. */
export function execProgramListing(file: string, args: string[], opts: ExecOpts): Promise<ExecResult> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, {
        timeout: opts.timeout ?? PROGRAMS_TIMEOUT_MS, windowsHide: true, maxBuffer: opts.maxBuffer ?? PROGRAMS_MAX_BUFFER, encoding: 'utf8', shell: false,
      }, (err, stdout, stderr) => {
        const e = err as (Error & { code?: unknown; killed?: boolean; signal?: string | null }) | null;
        resolve({
          code: e ? (typeof e.code === 'number' ? e.code : 1) : 0,
          stdout: String(stdout ?? ''), stderr: String(stderr ?? ''),
          timedOut: Boolean(e?.killed),
          outputCapped: e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        });
      });
    } catch {
      resolve({ code: 1, stdout: '', stderr: '' });
    }
  });
}

export const PROGRAMS_CACHE_MS = 30_000;
const PROGRAMS_TIMEOUT_MS = 3_000;

/** Parts of the OS nobody can close: never suggested. Lower case, without `.exe`. */
const NOT_CLOSABLE = new Set([
  'system', 'system idle process', 'memory compression', 'registry', 'secure system', 'smss', 'csrss', 'wininit',
  'winlogon', 'services', 'lsass', 'lsaiso', 'svchost', 'dwm', 'explorer', 'fontdrvhost', 'msmpeng', 'searchhost',
  'kernel_task', 'launchd', 'windowserver', 'systemd', 'kthreadd', 'xorg', 'gnome-shell', 'kwin_x11', 'kwin_wayland',
]);

function displayName(raw: string): string {
  return raw.trim().replace(/\.exe$/i, '');
}

function group(rows: Array<{ name: string; pid: number; kb: number }>, excludePids: ReadonlySet<number>): ProgramRam[] {
  const sums = new Map<string, ProgramRam>();
  for (const row of rows) {
    if (excludePids.has(row.pid) || !(row.kb > 0)) continue;
    const name = displayName(row.name);
    if (!name || NOT_CLOSABLE.has(name.toLowerCase())) continue;
    const key = name.toLowerCase();
    const prev = sums.get(key);
    if (prev) prev.mb += row.kb / 1024;
    else sums.set(key, { name, mb: row.kb / 1024 });
  }
  return [...sums.values()].sort((a, b) => b.mb - a.mb);
}

/** One CSV field list per line: `"chrome.exe","1234","Console","1","215.432 K"`. */
function csvFields(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"]|"")*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push(m[1]!.replace(/""/g, '"'));
  return out;
}

/** `tasklist /FO CSV /NH`, grouped by image name, largest first. The memory column is localized ("1,234 K", "1.234 K"). */
export function parseTasklistCsv(stdout: string, excludePids: ReadonlySet<number> = new Set()): ProgramRam[] {
  const rows: Array<{ name: string; pid: number; kb: number }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const f = csvFields(line);
    if (f.length < 5) continue;
    const pid = Number(f[1]);
    const kb = Number(f[4]!.replace(/[^\d]/g, ''));
    if (!Number.isFinite(pid) || !Number.isFinite(kb)) continue;
    rows.push({ name: f[0]!, pid, kb });
  }
  return group(rows, excludePids);
}

/** `ps -axo pid=,rss=,comm=` (rss in KB; comm may be a full path on macOS). */
export function parsePs(stdout: string, excludePids: ReadonlySet<number> = new Set()): ProgramRam[] {
  const rows: Array<{ name: string; pid: number; kb: number }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), kb: Number(m[2]), name: basename(m[3]!) });
  }
  return group(rows, excludePids);
}

/** "chrome 2.2 GB, Code 2.1 GB, Discord 1.1 GB"; null when there is nothing to name. */
export function programHint(list: readonly ProgramRam[] | null | undefined, count = 3): string | null {
  if (!list || list.length === 0) return null;
  const size = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);
  return list.slice(0, count).map((p) => `${p.name} ${size(p.mb)}`).join(', ');
}

export type ProgramLister = {
  /** The cached list (null = not known); starts a refresh when the cache is stale. Never throws. */
  read(): ProgramRam[] | null;
  /** Resolves when the refresh in flight (if any) has settled: tests only. */
  refreshing(): Promise<void>;
};

export function createProgramLister(deps: {
  platform: NodeJS.Platform;
  exec: (name: string, args: string[], opts: ExecOpts) => Promise<ExecResult>;
  now?: () => number;
  intervalMs?: number;
  /** Processes not to suggest (the daemon itself). */
  excludePids?: () => ReadonlySet<number>;
  /** Where `SystemRoot` is read from (tests). */
  env?: NodeJS.ProcessEnv;
}): ProgramLister {
  const now = deps.now ?? Date.now;
  const interval = deps.intervalMs ?? PROGRAMS_CACHE_MS;
  let value: ProgramRam[] | null = null;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | null = null;

  const refresh = (): void => {
    lastAttempt = now();
    const win = deps.platform === 'win32';
    const opts: ExecOpts = { timeout: PROGRAMS_TIMEOUT_MS, windowsHide: true, maxBuffer: PROGRAMS_MAX_BUFFER };
    let started: Promise<ExecResult>;
    try {
      started = win ? deps.exec(tasklistPath(deps.env), [...TASKLIST_ARGS], opts) : deps.exec(PS_PATH, [...PS_ARGS], opts);
    } catch {
      value = null;
      return;
    }
    inFlight = started
      .then((r) => {
        if (r.code !== 0 || r.timedOut || r.outputCapped) { value = null; return; }
        const exclude = deps.excludePids?.() ?? new Set<number>();
        const list = win ? parseTasklistCsv(r.stdout, exclude) : parsePs(r.stdout, exclude);
        value = list.length ? list : null;
      })
      .catch(() => { value = null; })
      .finally(() => { inFlight = null; });
  };

  return {
    read() {
      try {
        if (!inFlight && now() - lastAttempt >= interval) refresh();
      } catch {
        value = null;
      }
      return value;
    },
    refreshing() {
      return inFlight ?? Promise.resolve();
    },
  };
}

let shared: ProgramLister | null = null;

/** This machine's biggest programs by RAM, largest first, or null (not read yet, failed). */
export function topProgramsByRam(): ProgramRam[] | null {
  try {
    shared ??= createProgramLister({
      platform: process.platform,
      exec: execProgramListing,
      excludePids: () => new Set([process.pid]),
    });
    return shared.read();
  } catch {
    return null;
  }
}
