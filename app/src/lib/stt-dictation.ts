/**
 * Grace window of the chat's dictation.
 *
 * The Web Speech engine ends its turn at the FIRST pause in speech: one second
 * of hesitation and `onend` fires, dictation stops, the microphone has to be
 * pressed again. This module holds the rule that decides, on `onend`, whether
 * listening restarts (the user is looking for words) or really closes.
 *
 * It lives here, outside React, because it is the only testable part of the
 * mechanism: the rest is only wiring of browser callbacks.
 */

import { isLocalDictationError } from './dictation/errors';
import { mergeSegments } from './stt-transcript';

/** Silence tolerated before dictation ends on its own. An ordinary hesitation
 *  lasts one to two seconds; four leave time to resume without making someone
 *  who has finished speaking wait forever. Single source: the inactivity timer
 *  AND the `onend` restart test read this value. */
export const DICTATION_GRACE_MS = 4_000;

/** The engine refuses `start()` until the previous instance is released
 *  (`InvalidStateError`): one tick passes before restarting. Same reason, same
 *  order of magnitude as the conversation mode. */
export const DICTATION_RESTART_DELAY_MS = 250;

/**
 * Errors on which restarting is pointless: the microphone is refused or taken
 * by another application. Without this filter, the grace window would loop on
 * `start()` every 250 ms until it expires.
 *
 * `network` is one too (TIM-0061): where the recognition service cannot be
 * reached — always the case in the desktop app — every relaunch fails the same
 * way, and the button stayed on "Listening…" while nothing was transcribed.
 *
 * `no-speech` and `aborted` are NOT: they are the ordinary turn ends of a
 * listening session that just went through a pause.
 */
export function isFatalDictationError(error: string): boolean {
  return (
    error === 'not-allowed' ||
    error === 'audio-capture' ||
    error === 'service-not-allowed' ||
    error === 'network' ||
    // The desktop's local engine (lib/dictation): every one of its failures is terminal.
    isLocalDictationError(error)
  );
}

/**
 * True in the Timon desktop app (Electron). Electron exposes Chromium's Web
 * Speech API but not the speech service behind it: the constructor exists,
 * the mic opens, and the first `start()` ends on `network` (TIM-0061). Both
 * signals are checked: the preload bridge is ours, the user agent token also
 * covers a window where the bridge failed to load.
 */
export function webSpeechWithoutEngine(env: { userAgent: string; desktopBridge: boolean }): boolean {
  return env.desktopBridge || /\bElectron\//.test(env.userAgent);
}

export type DictationEndState = {
  /** The user asked to stop (microphone button, unmount, silence expired). */
  stoppedByUser: boolean;
  /** A fatal error was received during the session. */
  fatalError: boolean;
  /** Milliseconds since the last recognised speech (or since the start when
   *  nothing has been said yet). */
  sinceLastActivity: number;
  graceMs?: number;
};

/** True when `onend` must restart listening instead of closing dictation. */
export function shouldRestartDictation(state: DictationEndState): boolean {
  if (state.stoppedByUser || state.fatalError) return false;
  return state.sinceLastActivity < (state.graceMs ?? DICTATION_GRACE_MS);
}

/** What a dictation run drives of a recognizer. */
export type DictationRecognizer = { start: () => void; stop: () => void; abort: () => void };

export type DictationRunDeps = {
  recognition: DictationRecognizer;
  /** Before a relaunch: keep what the ending session heard. */
  onRelaunch: () => void;
  /** Once: the dictation is over. */
  onClosed: () => void;
  clock?: () => number;
  /** A timer; returns its cancel. */
  schedule?: (fn: () => void, ms: number) => () => void;
};

/**
 * One dictation over as many recognition sessions as the engine needs. A phone
 * engine ends its turn every few seconds, which made two rules necessary:
 *
 * - A relaunch is not activity. Its `onstart` used to restart the grace window,
 *   so a silent dictation relaunched for ever.
 * - A stop between two sessions closes at once: `stop()` on a recognizer that
 *   is not listening fires no `onend`, and the button stayed on for good.
 */
export function createDictationRun(deps: DictationRunDeps) {
  const now = deps.clock ?? Date.now;
  const schedule = deps.schedule ?? ((fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  });
  const { recognition } = deps;
  let lastActivity = now();
  let started = false;
  let listening = false;
  let stopped = false;
  let fatal = false;
  let closed = false;
  let cancelSilence: (() => void) | null = null;
  let cancelRestart: (() => void) | null = null;

  const clear = (): void => {
    cancelSilence?.();
    cancelRestart?.();
    cancelSilence = cancelRestart = null;
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    clear();
    deps.onClosed();
  };
  const stop = (how: 'stop' | 'abort' = 'stop'): void => {
    if (stopped || closed) return;
    stopped = true;
    clear();
    recognition[how]();
    if (!listening) close();
  };
  /** Ends the dictation once the speaker has been quiet for the whole window. */
  const arm = (): void => {
    cancelSilence?.();
    cancelSilence = schedule(() => stop(), Math.max(0, DICTATION_GRACE_MS - (now() - lastActivity)));
  };

  return {
    /** True once a stop was asked for: the errors that follow are our own. */
    get stopped(): boolean { return stopped; },
    begin(): void {
      arm();
      listening = true;
      recognition.start();
    },
    /** `onstart`. Only the first one counts: the desktop's engine loads its model for ~2 s. */
    started(): void {
      if (stopped || closed) return;
      if (!started) lastActivity = now();
      started = true;
      arm();
    },
    /** `onresult`. */
    heard(): void {
      if (stopped || closed) return;
      lastActivity = now();
      arm();
    },
    /** An error after which relaunching is pointless. */
    fail(): void { fatal = true; },
    /** `onend`. `final`: never relaunch from here. */
    ended(final = false): void {
      listening = false;
      if (closed) return;
      const state = { stoppedByUser: stopped || final, fatalError: fatal, sinceLastActivity: now() - lastActivity };
      if (!shouldRestartDictation(state)) { close(); return; }
      deps.onRelaunch();
      cancelRestart?.();
      cancelRestart = schedule(() => {
        cancelRestart = null;
        if (stopped || closed) return;
        try {
          recognition.start();
          listening = true;
        } catch {
          // The engine still holds the previous instance: its own `onend`
          // comes back through here, or the silence timer closes.
        }
      }, DICTATION_RESTART_DELAY_MS);
    },
    stop,
  };
}

export type DictationRun = ReturnType<typeof createDictationRun>;

/**
 * Folds the text of one session into the dictation's base.
 *
 * Each restart starts again from an EMPTY `event.results`: without this fold,
 * the first `onresult` of the new session would rewrite the field with only
 * the sentence just spoken, erasing everything before it.
 */
export function composeDictation(base: string, text: string): string {
  const left = base ?? '';
  const right = (text ?? '').trim();
  if (!right) return left;
  if (!left) return right;
  return `${left}${left.endsWith(' ') ? '' : ' '}${right}`;
}

/** A result of the Web Speech engine, reduced to what the composition needs. */
export type DictationResult = {
  isFinal: boolean;
  transcript: string;
};

/**
 * Composes the text of ONE recognition session from the whole of
 * `event.results`.
 *
 * The trap this function exists to close: in continuous listening, a session
 * accumulates several results, and `event.resultIndex` moves to the only
 * segment that just changed. Composing from `resultIndex` therefore returns
 * only the last sentence — the field lost everything dictated since the start
 * of the session as soon as the speaker paused.
 *
 * It always starts again from index 0: finalised segments stay in place in the
 * array, the current interim fills the last slot and is replaced — by the
 * array itself — on every event.
 *
 * But index 0 is not enough: several Android engines re-emit the WHOLE
 * sentence on every event, each copy in its own slot ("hi / hi how / hi how
 * are"). Joining them as they are gives "hi hi how hi how are": the slots
 * therefore go through `mergeSegments`, which replaces a segment that
 * extends what precedes instead of appending it (see lib/stt-transcript).
 */
export function sessionText(results: ArrayLike<DictationResult>): string {
  const segments: string[] = [];
  for (let i = 0; i < results.length; i += 1) {
    segments.push(results[i]?.transcript ?? '');
  }
  return mergeSegments(segments);
}
