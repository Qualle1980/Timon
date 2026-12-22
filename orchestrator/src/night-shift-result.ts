/**
 * Reads the `ergebnis.json` a night conversation hands in. Its text is data, never an instruction,
 * and every claim is checked here: a result that is missing, broken or points outside the night's
 * folders is "not finished" with its reason. It is never read as finished by default.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { execFileHost } from './host/index.js';
import { isVideoKind, type NightKind } from './night-shift-store.js';

export const RESULT_FILE = 'ergebnis.json';
const RESULT_MAX_BYTES = 64 * 1024;
const FILE_MAX_BYTES = 2 * 1024 ** 3;
export const VIDEO_MIN_SECONDS = 10;
export const VIDEO_MAX_SECONDS = 60;
const VIDEO_FILE = /\.(mp4|mov|webm|mkv)$/i;

const Schema = z.object({
  kind: z.enum(['proposal', 'video_idea', 'video_question']),
  // Too long is cut, not refused: a whole night is not lost to a wordy line.
  title: z.string().trim().min(1).transform((v) => v.slice(0, 200)),
  summary: z.string().trim().min(1),
  state: z.enum(['done', 'partial']),
  files: z.array(z.string().min(1).max(1000)).max(20),
  sources: z.array(z.string().trim().min(1).max(500)).max(10).default([]),
  next: z.string().default('').transform((v) => v.slice(0, 600)),
});

/** `null`: the file is there but is no film. `'unavailable'`: this machine has no way to look. */
export type VideoFacts = { seconds: number; width: number; height: number } | null | 'unavailable';

export type NightResult =
  | {
      ok: true; state: 'done' | 'partial'; title: string; summary: string;
      files: string[]; sources: string[]; next: string;
      /** What could not be checked. */
      note: string;
    }
  | { ok: false; reason: string };

/** Length and format of a film as ffprobe reads it. */
export async function probeVideo(file: string): Promise<VideoFacts> {
  try {
    const { stdout } = await execFileHost('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-print_format', 'json', '-show_format', '-show_streams', file,
    ], { timeout: 60_000 });
    const data = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: { width?: number; height?: number; side_data_list?: { rotation?: number }[] }[];
    };
    const stream = data.streams?.[0];
    const seconds = Number(data.format?.duration);
    if (!stream?.width || !stream.height || !Number.isFinite(seconds)) return null;
    // A phone stores an upright film lying down and says how far to turn it.
    const turned = Math.abs(stream.side_data_list?.find((s) => s.rotation !== undefined)?.rotation ?? 0) % 180 === 90;
    return { seconds, width: turned ? stream.height : stream.width, height: turned ? stream.width : stream.height };
  } catch {
    try {
      await execFileHost('ffprobe', ['-version'], { timeout: 20_000 });
      return null;
    } catch {
      return 'unavailable';
    }
  }
}

/** Whether `file` lies below `root` (both already canonical or both as written). */
function below(root: string, file: string): boolean {
  const rest = relative(root, file);
  return rest !== '' && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

/**
 * The canonical path of one named file, or why it is not accepted. No link on the way from its root:
 * not a linked folder, not a linked file and not a second name (hard link) of a file elsewhere.
 */
export function checkNightFile(named: string, folder: string, roots: readonly string[]): { ok: true; path: string } | { ok: false; reason: string } {
  const full = resolve(folder, named);
  const shown = named.slice(0, 200);
  const root = roots.map((r) => resolve(r)).find((r) => below(r, full));
  if (!root) return { ok: false, reason: `${shown}: outside the night folder and the workspace` };
  let at = root;
  let stat;
  for (const part of relative(root, full).split(sep)) {
    at = join(at, part);
    try {
      stat = lstatSync(at);
    } catch {
      return { ok: false, reason: `${shown}: the file does not exist` };
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: `${shown}: a link is not accepted` };
  }
  if (!stat || !stat.isFile()) return { ok: false, reason: `${shown}: not a file` };
  if (stat.nlink > 1) return { ok: false, reason: `${shown}: a hard link is not accepted` };
  if (stat.size <= 0) return { ok: false, reason: `${shown}: the file is empty` };
  if (stat.size > FILE_MAX_BYTES) return { ok: false, reason: `${shown}: the file is too large` };
  try {
    const real = realpathSync.native(full);
    if (!below(realpathSync.native(root), real)) return { ok: false, reason: `${shown}: a link leads outside` };
    return { ok: true, path: real };
  } catch {
    return { ok: false, reason: `${shown}: the file could not be read` };
  }
}

const no = (reason: string): NightResult => ({ ok: false, reason });

/** At most two sentences reach the morning line. */
const twoSentences = (text: string): string => text.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').slice(0, 400);

export async function readNightResult(opts: {
  folder: string;
  /** The General's working folder; files may lie there too. */
  workspace: string | null;
  kind: NightKind;
  probe?: (file: string) => Promise<VideoFacts>;
}): Promise<NightResult> {
  const own = checkNightFile(RESULT_FILE, opts.folder, [opts.folder]);
  if (!own.ok) {
    return no(own.reason.endsWith('does not exist') ? `${RESULT_FILE} is missing` : own.reason);
  }
  let raw: unknown;
  try {
    if (lstatSync(own.path).size > RESULT_MAX_BYTES) return no(`${RESULT_FILE} is too large`);
    raw = JSON.parse(readFileSync(own.path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return no(`${RESULT_FILE} is not valid JSON`);
  }
  const parsed = Schema.safeParse(raw);
  if (!parsed.success) {
    return no(`${RESULT_FILE}: invalid ${[...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? 'content')))].join(', ')}`);
  }
  const data = parsed.data;
  if (data.kind !== opts.kind) return no(`${RESULT_FILE}: wrong kind "${data.kind}", tonight is "${opts.kind}"`);
  const roots = opts.workspace ? [opts.folder, opts.workspace] : [opts.folder];
  const files: string[] = [];
  for (const named of data.files) {
    const checked = checkNightFile(named, opts.folder, roots);
    if (!checked.ok) return no(checked.reason);
    files.push(checked.path);
  }
  let note = '';
  if (data.state === 'done') {
    if (files.length === 0) return no('a finished result names no file');
    if (opts.kind === 'video_question' && data.sources.length === 0) return no('the question names no source');
    if (isVideoKind(opts.kind)) {
      const film = files.find((f) => VIDEO_FILE.test(f));
      if (!film) return no('a finished video night has no video file');
      const facts = await (opts.probe ?? probeVideo)(film);
      if (facts === 'unavailable') note = 'length and format of the video not checked (no ffprobe)';
      else if (!facts) return no('the video could not be read');
      else if (facts.seconds < VIDEO_MIN_SECONDS || facts.seconds > VIDEO_MAX_SECONDS) {
        return no(`the video is ${Math.round(facts.seconds)} seconds long (${VIDEO_MIN_SECONDS} to ${VIDEO_MAX_SECONDS} wanted)`);
      } else if (facts.height <= facts.width) return no('the video is not in upright format');
    }
  }
  return {
    ok: true, state: data.state, title: data.title.replace(/\s+/g, ' '),
    summary: twoSentences(data.summary.replace(/\s+/g, ' ')), files, sources: data.sources, next: data.next, note,
  };
}
