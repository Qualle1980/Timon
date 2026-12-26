/**
 * Read aloud with the Gemini Live voice, for every read-aloud button: a chat message, the briefing
 * widget, the morning card and the briefing archive all go through this one module.
 *
 * The text is turned into natural speech (no markdown symbols, code, URLs or table grid), cut at
 * sentence ends into a very short first piece and small later ones, and the pieces are fetched as WAV
 * from the daemon several ahead of the one playing, so sound starts quickly and does not stop.
 * Only when Gemini is off, has no key, or a piece finally fails, the rest is read with the
 * browser's own voice and the caller is told, so it can show a quiet hint.
 *
 * Nothing is fetched before the person starts a reading: there is no prefetch on page visit.
 */

/** Words spoken for the parts that cannot be read out, from the interface language. */
export type SpeechLabels = { code: string; table: string; link: string };

const DEFAULT_LABELS: SpeechLabels = { code: 'Code block.', table: 'Table.', link: 'link' };

/**
 * Piece sizes. The daemon answers only with a finished piece, so small pieces mean short waits:
 * the first is little more than the greeting, the second is still small because it is made while
 * only the greeting plays. Below `MIN` a piece sounds choppy, as every piece is its own voice session.
 */
export const FIRST_PIECE_CHARS = 60;
export const SECOND_PIECE_CHARS = 120;
export const NEXT_PIECE_CHARS = 200;
const FIRST_SENTENCE_CHARS = 150;
const MIN_PIECE_CHARS = 40;

/** Pieces in the making at once: more would run into the voice service's limit on parallel sessions. */
export const PIECES_IN_FLIGHT = 3;
/** Pieces asked for beyond those already heard: a stop must not have paid for the whole text. */
export const PIECES_AHEAD = 5;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith('#')) {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Chat HTML to the text a reader would hear: code and tables are named or flattened, tags dropped. */
export function htmlToSpeechInput(html: string, labels: SpeechLabels = DEFAULT_LABELS): string {
  let out = html
    .replace(/<pre[\s\S]*?<\/pre>/gi, `\n${labels.code}\n`)
    .replace(/<table[\s\S]*?<\/table>/gi, (table) => {
      const rows = [...table.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((row) =>
        [...row[0].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)]
          .map((cell) => decodeEntities((cell[1] ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .join(', '));
      return `\n${labels.table}\n${rows.filter(Boolean).map((r) => `${r}.`).join('\n')}\n`;
    })
    .replace(/<(br|\/p|\/li|\/h[1-6]|\/div|\/blockquote)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  out = decodeEntities(out);
  return markdownToSpeech(out, labels);
}

/** Markdown (or plain) text to natural speech: symbols, code, URLs and table grids are not read out. */
export function markdownToSpeech(input: string, labels: SpeechLabels = DEFAULT_LABELS): string {
  const lines: string[] = [];
  let inFence = false;
  for (const raw of input.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      if (!inFence) lines.push(labels.code);
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    // A table: the separator row is dropped, a row reads as its cells in a sentence.
    if (line.startsWith('|')) {
      if (/^\|?[\s:|-]+\|?$/.test(line)) continue;
      const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
      if (cells.length > 0) lines.push(`${cells.join(', ')}.`);
      continue;
    }
    lines.push(line);
  }
  return lines
    .map((line) => line
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\bhttps?:\/\/\S+/gi, labels.link)
      .replace(/`+([^`]*)`+/g, '$1')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .replace(/(\*\*|__|~~)/g, '')
      .replace(/(^|[\s(])[*_]+([^*_\n]+)[*_]+(?=[\s).,;:!?]|$)/g, '$1$2')
      .trim())
    .filter(Boolean)
    // A line without a sentence end gets one, so a heading or a list item is its own phrase.
    .map((line) => (/[.!?\u2026:;]$/.test(line) ? line : `${line}.`))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Cuts an over-long sentence at a comma, else at a space, never inside a word. */
function cutLong(sentence: string, limit: number): string[] {
  const parts: string[] = [];
  let rest = sentence;
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    let at = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '));
    if (at < limit * 0.4) at = window.lastIndexOf(' ');
    if (at < 1) at = limit;
    parts.push(rest.slice(0, at + 1).trim());
    rest = rest.slice(at + 1).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Pieces for the voice, cut at sentence ends (see the sizes above). */
export function splitForSpeech(text: string): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const sentences = clean.split(/(?<=[.!?\u2026])\s+/);
  const pieces: string[] = [];
  let current = '';
  const limit = () => (pieces.length === 0 ? FIRST_PIECE_CHARS : pieces.length === 1 ? SECOND_PIECE_CHARS : NEXT_PIECE_CHARS);
  const roomForSmall = NEXT_PIECE_CHARS + MIN_PIECE_CHARS;
  for (const [n, sentence] of sentences.entries()) {
    for (const part of cutLong(sentence, n === 0 ? FIRST_SENTENCE_CHARS : NEXT_PIECE_CHARS)) {
      const joined = current ? `${current} ${part}` : part;
      // A tiny rest (not the greeting) takes the next sentence along instead of standing alone.
      const tiny = pieces.length > 0 && current.length < MIN_PIECE_CHARS && joined.length <= roomForSmall;
      if (current && joined.length > limit() && !tiny) {
        pieces.push(current);
        current = part;
      } else {
        current = joined;
      }
    }
  }
  if (current) {
    const before = pieces[pieces.length - 1];
    if (pieces.length > 1 && current.length < MIN_PIECE_CHARS && before!.length + 1 + current.length <= roomForSmall) {
      pieces[pieces.length - 1] = `${before} ${current}`;
    } else {
      pieces.push(current);
    }
  }
  return pieces;
}

export type ReadAloudState = 'idle' | 'loading' | 'speaking';

/** What a reading needs from its surroundings; the browser supplies real ones, tests fake ones. */
export type ReadAloudDeps = {
  /** Called synchronously in the click that starts a reading, so the audio device is created and resumed inside the user gesture. */
  prepare?: () => void;
  /** WAV bytes of one piece. Rejects when the voice is unavailable; must honour `signal`. */
  fetchPiece: (text: string, signal: AbortSignal) => Promise<ArrayBuffer>;
  /** Plays WAV bytes right after what was queued before; `onStart` fires when this piece's sound begins. Resolves when it ended. */
  play: (wav: ArrayBuffer, onStart: () => void) => Promise<void>;
  /** Stops and forgets everything queued. */
  stopPlayback: () => void;
  /** The browser's own voice: resolves when the text was spoken. */
  speakBrowser: (text: string) => Promise<void>;
  cancelBrowser: () => void;
};

export type ReadAloud = {
  /** Starts reading `text` (already speech text); a reading in progress is stopped first. */
  start: (text: string) => void;
  stop: () => void;
  readonly state: ReadAloudState;
  /** True once the Gemini voice failed and the browser voice took over. */
  readonly usedFallback: boolean;
};

export function createReadAloud(deps: ReadAloudDeps, onChange: () => void = () => undefined): ReadAloud {
  let state: ReadAloudState = 'idle';
  let usedFallback = false;
  let run = 0;
  let abort: AbortController | null = null;

  const set = (next: ReadAloudState, id: number) => {
    if (id !== run || state === next) return;
    state = next;
    onChange();
  };

  const stop = () => {
    run += 1;
    abort?.abort();
    abort = null;
    deps.stopPlayback();
    deps.cancelBrowser();
    if (state !== 'idle') { state = 'idle'; onChange(); }
  };

  const go = async (pieces: string[], id: number, control: AbortController) => {
    const { signal } = control;
    const made = pieces.map(() => {
      let resolve!: (wav: ArrayBuffer) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<ArrayBuffer>((res, rej) => { resolve = res; reject = rej; });
      promise.catch(() => undefined);
      return { promise, resolve, reject };
    });
    let asked = 0;
    let inFlight = 0;
    let heard = 0;
    let broken = false;
    // Asks for the next pieces in text order, as far as both limits allow.
    const pump = () => {
      while (id === run && !broken && !signal.aborted
        && asked < pieces.length && asked < heard + PIECES_AHEAD && inFlight < PIECES_IN_FLIGHT) {
        const i = asked;
        asked += 1;
        inFlight += 1;
        deps.fetchPiece(pieces[i]!, signal).then(
          (wav) => { inFlight -= 1; made[i]!.resolve(wav); pump(); },
          // Nothing after a failed piece is needed: the browser voice will read from there.
          (error: unknown) => { inFlight -= 1; broken = true; made[i]!.reject(error); },
        );
      }
    };
    // One entry per piece handed to the player, in order; it settles when that piece's sound ended.
    const ended: Array<Promise<void>> = [];
    // A piece that cannot play must be noticed while the next fetch is still pending, not at the end.
    let playFailed!: (e: unknown) => void;
    const playBroke = new Promise<never>((_, reject) => { playFailed = reject; });
    playBroke.catch(() => undefined);
    try {
      // Several pieces are asked for at the click: a later piece must not start being made late.
      pump();
      for (let i = 0; i < pieces.length; i += 1) {
        const wav = await Promise.race([made[i]!.promise, playBroke]);
        if (id !== run) return;
        const done = deps.play(wav, () => set('speaking', id));
        done.then(() => { heard += 1; pump(); }, playFailed);
        ended.push(done);
      }
      for (const done of ended) await done;
    } catch {
      if (id !== run) return;
      // Pieces still being made are of no use any more.
      control.abort();
      // The Gemini voice is gone for the rest. What was heard stays heard: the browser voice starts at
      // the first piece that did not play to its end, so nothing is said twice and nothing is skipped.
      usedFallback = true;
      onChange();
      let from = ended.length;
      for (let j = 0; j < ended.length; j += 1) {
        try { await ended[j]; } catch { from = j; deps.stopPlayback(); break; }
        if (id !== run) return;
      }
      if (id !== run) return;
      set('speaking', id);
      try { await deps.speakBrowser(pieces.slice(from).join(' ')); } catch { /* nothing more can be done */ }
    }
    if (id === run) {
      state = 'idle';
      abort = null;
      onChange();
    }
  };

  return {
    start(text) {
      stop();
      const pieces = splitForSpeech(text);
      if (pieces.length === 0) return;
      try { deps.prepare?.(); } catch { /* no audio device: the pieces will fail and the browser voice takes over */ }
      usedFallback = false;
      abort = new AbortController();
      const id = run;
      state = 'loading';
      onChange();
      void go(pieces, id, abort);
    },
    stop,
    get state() { return state; },
    get usedFallback() { return usedFallback; },
  };
}

// ---------------------------------------------------------------------------
// The browser's real seams.
// ---------------------------------------------------------------------------

export const READ_ALOUD_URL = '/api/ui/gemini-live/read-aloud';

/**
 * One piece from the daemon. A piece Google did not read to its end (502) is asked for once more: a
 * single bad reading must not hand the whole rest of a briefing to the browser voice.
 */
export async function fetchPieceFromDaemon(text: string, signal: AbortSignal, get: typeof fetch = fetch): Promise<ArrayBuffer> {
  const ask = () => get(READ_ALOUD_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal,
  });
  let res = await ask();
  if (res.status === 502) res = await ask();
  if (!res.ok) throw new Error(`read-aloud ${res.status}`);
  return res.arrayBuffer();
}

/** Web Audio plays the pieces back to back on one clock, so there is no gap between them. */
export function webAudioPlayer(create: () => AudioContext = () => new AudioContext()): Pick<ReadAloudDeps, 'prepare' | 'play' | 'stopPlayback'> {
  let ctx: AudioContext | null = null;
  let nextAt = 0;
  /** Counts the stops: a piece still being decoded when one comes must not start afterwards. */
  let stops = 0;
  /** The piece handed over last, until it is scheduled: pieces are decoded one after another, in order. */
  let scheduled: Promise<void> = Promise.resolve();
  const sources = new Set<AudioBufferSourceNode>();
  return {
    prepare() {
      // Inside the click: a context created later (after the first fetch) may be blocked from playing.
      ctx ??= create();
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    },
    async play(wav, onStart) {
      ctx ??= create();
      const context = ctx;
      const mine = stops;
      const before = scheduled;
      let release!: () => void;
      scheduled = new Promise<void>((resolve) => { release = resolve; });
      try {
        await before;
        if (mine !== stops) return;
        if (context.state === 'suspended') await context.resume();
        const buffer = await context.decodeAudioData(wav.slice(0));
        if (mine !== stops) return;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        const startAt = Math.max(context.currentTime + 0.02, nextAt);
        nextAt = startAt + buffer.duration;
        sources.add(source);
        // Not awaited here: the next piece may be decoded while this one sounds.
        return new Promise<void>((resolve) => {
          source.onended = () => { sources.delete(source); resolve(); };
          source.start(startAt);
          setTimeout(onStart, Math.max(0, (startAt - context.currentTime) * 1000));
        });
      } finally {
        release();
      }
    },
    stopPlayback() {
      for (const source of sources) { source.onended = null; try { source.stop(); } catch { /* not started yet */ } }
      sources.clear();
      nextAt = 0;
      stops += 1;
      scheduled = Promise.resolve();
    },
  };
}

function browserVoice(lang: () => string): Pick<ReadAloudDeps, 'speakBrowser' | 'cancelBrowser'> {
  // Kept referenced: an utterance only the speech queue holds can be collected before its end event.
  let current: SpeechSynthesisUtterance | null = null;
  return {
    speakBrowser(text) {
      const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined;
      if (!synth || !text.trim()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = lang();
        const done = () => { if (current === utterance) current = null; resolve(); };
        utterance.onend = done;
        utterance.onerror = done;
        synth.cancel();
        current = utterance;
        synth.speak(utterance);
      });
    },
    cancelBrowser() {
      current = null;
      if (typeof window !== 'undefined') window.speechSynthesis?.cancel();
    },
  };
}

/** Reading aloud is possible: the Gemini voice or, failing that, the browser's. */
export function readAloudSupported(): boolean {
  return typeof window !== 'undefined' && (typeof window.AudioContext !== 'undefined' || typeof window.speechSynthesis !== 'undefined');
}

let shared: ReadAloud | null = null;
const listeners = new Set<() => void>();

/** The one reading of the page: starting another stops the first. */
export function sharedReadAloud(lang: () => string): ReadAloud {
  shared ??= createReadAloud({ fetchPiece: fetchPieceFromDaemon, ...webAudioPlayer(), ...browserVoice(lang) }, () => { for (const l of listeners) l(); });
  return shared;
}

export function subscribeReadAloud(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
