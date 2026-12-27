/**
 * Makes the read-aloud of the day's briefing before anyone clicks: the owner opens the window long
 * after Timon started, and a click should play at once.
 *
 * The texts come from the web app (`/api/briefing-speech`), which builds them with the same code as
 * the button. One piece at a time. A piece the voice read wrongly is left out and tried again at the
 * next looks, at most `MAX_ROUNDS` times for a text; the other pieces are made all the same. Any other
 * failure (a refusal, a limit) ends the run for that text. A click then works as it always did.
 */
import { createHash } from 'node:crypto';
import { briefingReader, type BriefingReader } from '../../briefing-reader.js';
import { config } from '../../config/load.js';
import { latestBriefing, localDay, sectionsFor, type Briefing } from '../../daily-briefing.js';
import { settingBool, settingStr } from '../../settings.js';
import { ensureDaemonToken } from '../http/auth.js';
import { GEMINI_LIVE_SETTING, GEMINI_LIVE_VOICE_SETTING, geminiLiveVoice, readGeminiLiveKey, READ_ALOUD_MAX_CHARS, SampleIncompleteError } from './routes.js';
import type { ReadPieces } from './read-pieces.js';

/** The start (app, agents) goes first. */
export const PRELOAD_DELAY_MS = 2 * 60_000;
/** How often the briefing is looked at again: it is made later than the start, or gets a new section. */
export const PRELOAD_INTERVAL_MS = 2 * 60_000;
/** A summary is a handful of pieces; more means something else came back. */
const MAX_PIECES = 30;
/** Looks at one text while pieces of it are missing: each may cost three voice sessions a piece. */
export const MAX_ROUNDS = 3;

export type PreloadDeps = {
  pieces: ReadPieces;
  now?: () => number;
  briefing?: () => Briefing | null;
  reader?: () => BriefingReader | null;
  /** The texts a click would ask for, or null when the app cannot say yet. */
  speech?: (briefing: Briefing, locale: string) => Promise<string[] | null>;
  voice?: () => { key: string; voice: string | null } | null;
};

async function speechFromApp(briefing: Briefing, locale: string): Promise<string[] | null> {
  const { host, port } = config().app.listen;
  const loopback = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  try {
    const res = await fetch(`http://${loopback.includes(':') ? `[${loopback}]` : loopback}:${port}/api/briefing-speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ensureDaemonToken()}` },
      body: JSON.stringify({ briefing, locale }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return null;
    const { pieces } = (await res.json()) as { pieces?: unknown };
    return Array.isArray(pieces) && pieces.every((p) => typeof p === 'string') ? pieces : null;
  } catch {
    return null;
  }
}

function configuredVoice(): { key: string; voice: string | null } | null {
  if (!settingBool(GEMINI_LIVE_SETTING)) return null;
  const key = readGeminiLiveKey();
  return key ? { key, voice: geminiLiveVoice(settingStr(GEMINI_LIVE_VOICE_SETTING)) } : null;
}

/** One look: makes what is missing of today's briefing. Calls during a run do nothing. */
export function createBriefingPreload(deps: PreloadDeps): () => Promise<void> {
  const now = deps.now ?? Date.now;
  const briefingOf = deps.briefing ?? latestBriefing;
  const readerOf = deps.reader ?? briefingReader;
  const speech = deps.speech ?? speechFromApp;
  const voiceOf = deps.voice ?? configuredVoice;
  let running = false;
  /** Texts already made or given up, so neither is tried again. */
  const done = new Set<string>();
  /** Looks spent on a text that is not complete yet. */
  const rounds = new Map<string, number>();
  let saidNoText = false;

  return async () => {
    if (running) return;
    running = true;
    try {
      const voice = voiceOf();
      const briefing = briefingOf();
      const reader = readerOf();
      if (!voice || !reader || !briefing || briefing.day !== localDay(now())) return;
      const texts = await speech({ ...briefing, sections: sectionsFor(briefing.sections, reader.userId) }, reader.locale);
      if (!texts) {
        // The app may still be starting: it is asked again next time (no voice is spent), said once.
        if (!saidNoText) console.warn('[gemini-live] briefing preload: the web app gave no text');
        saidNoText = true;
        return;
      }
      const wanted = texts.map((t) => t.trim()).filter((t) => t.length > 0 && t.length <= READ_ALOUD_MAX_CHARS).slice(0, MAX_PIECES);
      const version = createHash('sha256').update(JSON.stringify([briefing.day, voice.voice, wanted])).digest('hex');
      if (done.has(version)) return;
      done.add(version);
      let missing = false;
      for (const text of wanted) {
        try {
          await deps.pieces.get({ key: voice.key, voice: voice.voice, text, keep: true, by: 'preload' });
        } catch (error) {
          if (!(error instanceof SampleIncompleteError)) throw error;
          missing = true;
        }
      }
      const spent = (rounds.get(version) ?? 0) + 1;
      rounds.set(version, spent);
      if (missing && spent < MAX_ROUNDS) done.delete(version);
    } catch {
      // The piece's own log line says what happened; the text stays marked as tried.
    } finally {
      running = false;
    }
  };
}

export function startBriefingPreload(deps: PreloadDeps): () => void {
  const tick = createBriefingPreload(deps);
  let interval: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    void tick();
    interval = setInterval(() => { void tick(); }, PRELOAD_INTERVAL_MS);
    interval.unref?.();
  }, PRELOAD_DELAY_MS);
  first.unref?.();
  return () => { clearTimeout(first); if (interval) clearInterval(interval); };
}
