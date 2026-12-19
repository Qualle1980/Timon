/**
 * The studio program of `D:\Projects\studio` (or wherever `STUDIO_DIR` points) is the only thing the daemon
 * starts for the video studio: `<studio>/ablauf/studio.mjs` with a fixed list of commands, no shell, no
 * window, low priority, a time limit and capped output. Never a free command, never free arguments.
 *
 * Kaggle credentials are not read here: the child inherits only the variables it needs (PATH, the profile
 * folders and `KAGGLE_*`, whose values are passed on without being looked at).
 */
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isWithin } from '../../path-delete-rules.js';
import { speechDirSyntax } from '../gemini-live/speech-dir.js';

/** Commands the daemon may run; every other word is refused. */
export const STUDIO_COMMANDS = ['pruefe-drehbuch', 'vorbereiten', 'fortsetzen', 'status', 'bilder-anfordern', 'bilder-abholen'] as const;
export type StudioCommand = (typeof STUDIO_COMMANDS)[number];
/** The two commands that read the mailbox: they get the mail login on stdin, and only they. */
export const MAIL_COMMANDS: readonly StudioCommand[] = ['bilder-anfordern', 'bilder-abholen'];
/** STUDIO_* variables that would change which program receives the mail login or where files are read from: never passed on with it. */
const MAIL_ENV_BLOCK = new Set(['STUDIO_DOT_MAIL', 'STUDIO_PYTHON', 'STUDIO_WURZEL']);

export const JOB_NAME = /^[a-z0-9][a-z0-9-]{1,35}$/;
const OUT_CAP = 512 * 1024;
const ERR_CAP = 8 * 1024;
const DRAFT_MAX_BYTES = 1024 * 1024;
const ENV_KEEP = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'TEMP', 'TMP', 'USERNAME', 'LANG',
]);

export type StudioDir = { ok: true; dir: string; program: string } | { ok: false; reason: string };

/** The studio folder from the setting: absolute, real, and holding the program. Empty = not set up. */
export function resolveStudioDir(raw: string): StudioDir {
  if (!raw.trim()) return { ok: false, reason: 'not set up: the setting STUDIO_DIR is empty' };
  const bad = speechDirSyntax(raw);
  if (bad) return { ok: false, reason: `STUDIO_DIR: ${bad}` };
  let dir: string;
  try { dir = realpathSync.native(resolve(raw)); } catch { return { ok: false, reason: 'not set up: the studio folder does not exist' }; }
  try { if (!statSync(dir).isDirectory()) return { ok: false, reason: 'STUDIO_DIR is not a folder' }; } catch { return { ok: false, reason: 'the studio folder cannot be read' }; }
  const program = join(dir, 'ablauf', 'studio.mjs');
  if (!existsSync(program)) return { ok: false, reason: 'the studio folder holds no ablauf/studio.mjs' };
  return { ok: true, dir, program };
}

export type StudioRef = { ok: true; name: string | null; file: string | null } | { ok: false; reason: string };

/**
 * A job name, or the path of a screenplay (.json) inside the studio folder. A path is resolved to its real
 * form first (links, junctions, case) and must stay inside the folder; `..`, network and device paths are refused.
 * A name resolves to the screenplay saved with that job when the caller needs a file.
 */
export function resolveStudioRef(raw: unknown, studio: { dir: string }, wantFile: boolean): StudioRef {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, reason: 'a job name or the path of a drehbuch.json is needed' };
  const text = raw.trim();
  if (JOB_NAME.test(text)) {
    if (!wantFile) return { ok: true, name: text, file: null };
    const saved = join(studio.dir, 'auftraege', text, 'drehbuch.json');
    return existsSync(saved) ? resolveStudioRef(saved, studio, true) : { ok: false, reason: `no saved screenplay for the job "${text}"; give the path of its drehbuch.json` };
  }
  const bad = speechDirSyntax(text);
  if (bad) return { ok: false, reason: bad.replace('folder', 'path') };
  let real: string;
  try { real = realpathSync.native(resolve(text)); } catch { return { ok: false, reason: 'the file does not exist' }; }
  if (!isWithin(real, studio.dir, process.platform) || real.toLowerCase() === studio.dir.toLowerCase()) return { ok: false, reason: 'the file is not inside the studio folder' };
  if (!/\.json$/i.test(basename(real))) return { ok: false, reason: 'a screenplay is a .json file' };
  try {
    const st = lstatSync(real);
    if (!st.isFile()) return { ok: false, reason: 'the path is not a file' };
    if (st.size > DRAFT_MAX_BYTES) return { ok: false, reason: 'the screenplay is larger than 1 MB' };
  } catch { return { ok: false, reason: 'the file cannot be read' }; }
  return { ok: true, name: null, file: real };
}

export type StudioRun = { code: number | null; timedOut: boolean; json: Record<string, any> | null; stderrTail: string; spawnError: string | null };

export type RunOptions = {
  cwd: string; program: string; node?: string; timeoutMs: number; onStart?: (pid: number) => void;
  /** Written to the program's stdin and closed. Only for the mail commands (the mail login as JSON); never logged. */
  stdin?: string;
};

function childEnv(mail: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const up = key.toUpperCase();
    if (mail && MAIL_ENV_BLOCK.has(up)) continue;
    if (value !== undefined && (ENV_KEEP.has(up) || up.startsWith('KAGGLE_') || up.startsWith('STUDIO_'))) env[key] = value;
  }
  env.PYTHONUTF8 = '1';
  return env;
}

/** Runs one studio command. `args` is the command and its already validated arguments; `--json` is always added. */
export function runStudio(command: StudioCommand, args: string[], opts: RunOptions): Promise<StudioRun> {
  return new Promise((done) => {
    if (!STUDIO_COMMANDS.includes(command)) { done({ code: null, timedOut: false, json: null, stderrTail: '', spawnError: 'command refused' }); return; }
    const mail = MAIL_COMMANDS.includes(command);
    if (opts.stdin !== undefined && !mail) { done({ code: null, timedOut: false, json: null, stderrTail: '', spawnError: 'stdin refused' }); return; }
    const child = spawn(opts.node || process.execPath, [opts.program, command, ...args, '--json'], {
      cwd: opts.cwd, env: childEnv(mail), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], shell: false,
    });
    // Closed at once when there is nothing to hand over; the mail login (only for the mail commands) goes in here and nowhere else.
    child.stdin.on('error', () => { /* the program ended before it read everything; its answer decides */ });
    child.stdin.end(opts.stdin);
    if (child.pid) {
      // Gentle on the machine: the studio cuts video with ffmpeg.
      try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* already gone */ }
      opts.onStart?.(child.pid);
    }
    let out = '';
    let outFull = false;
    let err = '';
    let timedOut = false;
    let spawnError: string | null = null;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, opts.timeoutMs);
    timer.unref();
    child.stdout.on('data', (chunk: Buffer) => { if (out.length < OUT_CAP) out += chunk.toString('utf8'); else outFull = true; });
    child.stderr.on('data', (chunk: Buffer) => { err = (err + chunk.toString('utf8')).slice(-ERR_CAP); });
    child.on('error', (error) => { spawnError = (error as NodeJS.ErrnoException).code ?? 'spawn failed'; });
    child.on('close', (code) => {
      clearTimeout(timer);
      let json: Record<string, any> | null = null;
      if (!outFull) {
        const line = out.trim().split('\n').filter(Boolean).at(-1);
        try { json = line ? (JSON.parse(line) as Record<string, any>) : null; } catch { json = null; }
      }
      done({ code, timedOut, json, stderrTail: err.trim().split('\n').slice(-3).join(' | ').slice(0, 400), spawnError });
    });
  });
}
