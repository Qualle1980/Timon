/**
 * The local half of a song on a finished beat: strip the vocal from a template with the studio's own tool, then make an
 * MP3 of the instrumental (under 10 MB, the limit of Flow Music) for the upload.
 *
 * No model, no shell, no free argument: the programs are the tool found INSIDE the studio folder
 * (`werkzeuge/stimmvergleich`) and `ffmpeg` from the PATH, started with fixed argument lists, below normal priority, with
 * a hard time limit, and ended with the driver. Every failure is a short code; nothing has been sent when one is thrown.
 *
 * Files in `lieder/<name>/`: beat.mp3 (for the upload), nur-musik.wav, nur-stimme.wav. `beat-meta.json` says which order
 * they belong to: a restart in the middle repeats the work, a finished beat is reused only when the template is unchanged.
 */
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { join } from 'node:path';
import { isWithin } from '../../path-delete-rules.js';

/** What a local program did. `aborted` = the driver was ended meanwhile. */
export type LocalRunResult = { code: number | null; timedOut: boolean; aborted: boolean; spawnError: string | null; stderrTail: string };
export type LocalRun = (program: string, args: string[], opts: { cwd: string; timeoutMs: number; signal: AbortSignal }) => Promise<LocalRunResult>;

/** Raised for a problem that stops the song before anything was sent; `code` is short and never contains foreign text. */
export class BeatError extends Error {
  constructor(readonly code: string) { super(code); }
}
/** The driver ended while the local program ran. */
export class BeatAborted extends Error {}

export const BEAT_FILE = 'beat.mp3';
export const MUSIC_FILE = 'nur-musik.wav';
export const VOCAL_FILE = 'nur-stimme.wav';
const META_FILE = 'beat-meta.json';
/** Hard limit of the vocal stripping (about 2 minutes on this machine). */
export const STRIP_TIMEOUT_MS = 10 * 60_000;
const ENCODE_TIMEOUT_MS = 5 * 60_000;
/** Flow Music takes files under 10 MB; a margin stays below that. */
export const BEAT_MAX_BYTES = 9_500_000;
const BITRATES = [320, 256, 192, 160, 128, 96, 64];
/** Variables the local programs may see; TORCH_HOME is passed when the person set it, never invented here. */
const ENV_KEEP = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP', 'USERNAME', 'LANG', 'TORCH_HOME', 'XDG_CACHE_HOME', 'HF_HOME',
]);
const ERR_CAP = 4 * 1024;

/** The production runner: no shell, no window, below normal priority, hard time limit, killed on abort. */
export const runLocal: LocalRun = (program, args, opts) => new Promise((done) => {
  const result = (r: Partial<LocalRunResult>): void => done({ code: null, timedOut: false, aborted: false, spawnError: null, stderrTail: '', ...r });
  if (opts.signal.aborted) { result({ aborted: true }); return; }
  const env: NodeJS.ProcessEnv = { PYTHONUTF8: '1' };
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && ENV_KEEP.has(key.toUpperCase())) env[key] = value;
  const child = spawn(program, args, { cwd: opts.cwd, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], shell: false });
  if (child.pid) { try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* already gone */ } }
  let err = '';
  let timedOut = false;
  let aborted = false;
  let spawnError: string | null = null;
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, opts.timeoutMs);
  timer.unref();
  const onAbort = (): void => { aborted = true; child.kill(); };
  opts.signal.addEventListener('abort', onAbort, { once: true });
  child.stderr?.on('data', (chunk: Buffer) => { err = (err + chunk.toString('utf8')).slice(-ERR_CAP); });
  child.on('error', (error) => { spawnError = (error as NodeJS.ErrnoException).code ?? 'spawn_failed'; });
  child.on('close', (code) => {
    clearTimeout(timer);
    opts.signal.removeEventListener('abort', onAbort);
    result({ code, timedOut, aborted, spawnError, stderrTail: err.trim().split('\n').slice(-3).join(' | ').slice(0, 400) });
  });
});

export type BeatPlan = {
  /** The template file, next to the order file. */
  source: string;
  /** The folder of the order file: the template must stay inside it. */
  orderDir: string;
  /** `lieder/<name>` inside the studio folder. */
  outDir: string;
  studioDir: string;
  hasVocal: boolean;
};

type Meta = { source: string; size: number; mtimeMs: number; hasVocal: boolean; done: boolean };

/** The python and the script of the tool, found inside the studio folder; null when missing. */
export function findStripTool(studioDir: string): { python: string; script: string; dir: string } | null {
  const dir = join(studioDir, 'werkzeuge', 'stimmvergleich');
  const script = join(dir, 'ohne_stimme.py');
  const python = [join(dir, '.venv', 'Scripts', 'python.exe'), join(dir, '.venv', 'bin', 'python')].find((p) => existsSync(p));
  try {
    if (!python || !existsSync(script)) return null;
    // Real paths must stay inside the studio folder: a link elsewhere is not our tool.
    const root = realpathSync.native(studioDir);
    if (!isWithin(realpathSync.native(script), root, process.platform)) return null;
  } catch { return null; }
  return { python, script, dir };
}

/** The template as a real file inside the folder of the order; refuses a link out of it. */
export function checkSource(orderDir: string, name: string): { ok: true; file: string; size: number; mtimeMs: number } | { ok: false; code: string } {
  try {
    const file = join(orderDir, name);
    if (!lstatSync(file).isFile()) return { ok: false, code: 'beat_source_missing' };
    const real = realpathSync.native(file);
    if (!isWithin(real, realpathSync.native(orderDir), process.platform)) return { ok: false, code: 'beat_source_missing' };
    const st = statSync(real);
    return st.size > 0 ? { ok: true, file: real, size: st.size, mtimeMs: st.mtimeMs } : { ok: false, code: 'beat_source_missing' };
  } catch { return { ok: false, code: 'beat_source_missing' }; }
}

function readMeta(file: string): Meta | null {
  try {
    const m = JSON.parse(readFileSync(file, 'utf8')) as Meta;
    return m && typeof m.source === 'string' && typeof m.size === 'number' && typeof m.mtimeMs === 'number' ? m : null;
  } catch { return null; }
}

/** Seconds of a WAV from its header (the same rule as the song download), or null. */
function wavLength(file: string, parse: (head: Buffer, size: number) => number | null): number | null {
  try {
    const head = readFileSync(file).subarray(0, 4096);
    return parse(head, statSync(file).size);
  } catch { return null; }
}

export type BeatResult = { file: string; name: string; reused: boolean; hasVocal: boolean };

/**
 * Makes `beat.mp3` for the plan (strips the vocal first when the template has one). `step` reports where the work is.
 * Throws BeatError (code), BeatAborted.
 */
export async function prepareBeat(plan: BeatPlan, run: LocalRun, signal: AbortSignal, step: (name: string) => void, wavSeconds: (head: Buffer, size: number) => number | null): Promise<BeatResult> {
  const src = checkSource(plan.orderDir, plan.source);
  if (!src.ok) throw new BeatError(src.code);
  const tool = plan.hasVocal ? findStripTool(plan.studioDir) : null;
  if (plan.hasVocal && !tool) throw new BeatError('beat_tool_missing');
  mkdirSync(plan.outDir, { recursive: true });
  const beat = join(plan.outDir, BEAT_FILE);
  const music = join(plan.outDir, MUSIC_FILE);
  const vocal = join(plan.outDir, VOCAL_FILE);
  const metaFile = join(plan.outDir, META_FILE);
  const mine: Meta = { source: plan.source, size: src.size, mtimeMs: src.mtimeMs, hasVocal: plan.hasVocal, done: false };
  const meta = readMeta(metaFile);
  const same = meta !== null && meta.source === mine.source && meta.size === mine.size && meta.mtimeMs === mine.mtimeMs && meta.hasVocal === mine.hasVocal;
  if (same && meta.done && existsSync(beat) && statSync(beat).size > 0 && statSync(beat).size <= BEAT_MAX_BYTES) return { file: beat, name: BEAT_FILE, reused: true, hasVocal: plan.hasVocal };
  const own = [beat, music, vocal, `${beat}.part`];
  // Files of ours (there is a meta file) are made again; files that nobody of ours made are never touched.
  if (!meta && own.some((f) => existsSync(f))) throw new BeatError('beat_files_not_ours');
  writeFileSync(metaFile, JSON.stringify(mine), 'utf8');
  for (const f of own) rmSync(f, { force: true });

  let input = src.file;
  let seconds: number | null = null;
  if (tool) {
    step('stripping');
    const r = await run(tool.python, [tool.script, src.file, music, vocal], { cwd: tool.dir, timeoutMs: STRIP_TIMEOUT_MS, signal });
    if (r.aborted) throw new BeatAborted();
    if (r.spawnError) throw new BeatError('beat_tool_missing');
    if (r.timedOut) throw new BeatError('beat_strip_timeout');
    if (r.code !== 0 || !existsSync(music) || statSync(music).size === 0) throw new BeatError('beat_strip_failed');
    input = music;
    seconds = wavLength(music, wavSeconds);
  }

  step('encoding');
  const part = `${beat}.part`;
  for (const kbps of BITRATES) {
    // Skip rates that cannot fit when the length is known; the real size is checked either way.
    if (seconds !== null && (kbps * 1000 / 8) * seconds > BEAT_MAX_BYTES && kbps !== BITRATES[BITRATES.length - 1]) continue;
    rmSync(part, { force: true });
    const r = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-vn', '-map_metadata', '-1', '-codec:a', 'libmp3lame', '-b:a', `${kbps}k`, '-f', 'mp3', part],
      { cwd: plan.outDir, timeoutMs: ENCODE_TIMEOUT_MS, signal });
    if (r.aborted) throw new BeatAborted();
    if (r.spawnError) throw new BeatError('beat_ffmpeg_missing');
    if (r.timedOut) throw new BeatError('beat_encode_timeout');
    if (r.code !== 0 || !existsSync(part) || statSync(part).size === 0) { rmSync(part, { force: true }); throw new BeatError('beat_encode_failed'); }
    if (statSync(part).size <= BEAT_MAX_BYTES) {
      renameSync(part, beat);
      writeFileSync(metaFile, JSON.stringify({ ...mine, done: true }), 'utf8');
      return { file: beat, name: BEAT_FILE, reused: false, hasVocal: plan.hasVocal };
    }
  }
  rmSync(part, { force: true });
  throw new BeatError('beat_too_large');
}
