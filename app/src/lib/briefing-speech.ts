/**
 * Read the morning briefing aloud.
 *
 * First with the Gemini Live voice the person chose for the chat (setting
 * `TIMON_GEMINI_LIVE_VOICE`), so Timon keeps one voice everywhere: the daemon
 * holds the key and turns one short piece at a time into WAV
 * (`/api/gemini-live/voice-sample`, at most 200 characters a piece). The next
 * piece is fetched while the current one plays. When the voice layer is off,
 * has no key, or the first piece fails, the browser's own speech takes over.
 */

/** The daemon's limit for one spoken piece. */
export const SPEECH_PIECE_MAX = 200;

export type SpeechHandle = {
  speaking: boolean;
  stop: () => void;
};

/**
 * Cuts a text into pieces of at most `max` characters, at sentence ends where
 * possible, else between words; a single word longer than `max` is cut hard.
 */
export function speechPieces(text: string, max: number = SPEECH_PIECE_MAX): string[] {
  const pieces: string[] = [];
  const sentences = text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?:;])\s+/);
  let current = '';
  const flush = () => { if (current.trim()) pieces.push(current.trim()); current = ''; };
  for (const sentence of sentences) {
    if (!sentence) continue;
    if ((current ? current.length + 1 : 0) + sentence.length <= max) {
      current = current ? `${current} ${sentence}` : sentence;
      continue;
    }
    flush();
    if (sentence.length <= max) { current = sentence; continue; }
    for (const word of sentence.split(' ')) {
      if ((current ? current.length + 1 : 0) + word.length <= max) {
        current = current ? `${current} ${word}` : word;
        continue;
      }
      flush();
      for (let i = 0; i < word.length; i += max) {
        const part = word.slice(i, i + max);
        if (part.length === max) pieces.push(part); else current = part;
      }
    }
  }
  flush();
  return pieces;
}

type GeminiStatus = { enabled?: boolean; hasKey?: boolean; voice?: string | null; voices?: readonly string[] };

/** The chosen Gemini voice, or null when the voice layer cannot speak. */
async function geminiVoice(): Promise<string | null> {
  try {
    const res = await fetch('/api/ui/gemini-live/status', { cache: 'no-store' });
    if (!res.ok) return null;
    const s = (await res.json()) as GeminiStatus;
    if (!s.enabled || !s.hasKey) return null;
    return s.voice || s.voices?.[0] || null;
  } catch {
    return null;
  }
}

async function geminiPiece(voice: string, text: string, signal: AbortSignal): Promise<Blob> {
  const res = await fetch('/api/ui/gemini-live/voice-sample', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ voice, text }),
    signal,
  });
  if (!res.ok) throw new Error(String(res.status));
  return res.blob();
}

function playBlob(blob: Blob, onAudio: (audio: HTMLAudioElement | null) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    const done = (ok: boolean) => {
      URL.revokeObjectURL(url);
      onAudio(null);
      if (ok) resolve(); else reject(new Error('playback'));
    };
    audio.addEventListener('ended', () => done(true), { once: true });
    audio.addEventListener('error', () => done(false), { once: true });
    onAudio(audio);
    audio.play().catch(() => done(false));
  });
}

function browserVoice(lang: string): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !window.speechSynthesis) return null;
  const voices = window.speechSynthesis.getVoices();
  const wanted = lang.toLowerCase().startsWith('de') ? 'de' : lang.slice(0, 2).toLowerCase();
  return voices.find((v) => v.lang.toLowerCase().startsWith(wanted))
    ?? voices.find((v) => v.lang.toLowerCase().startsWith('de'))
    ?? voices[0]
    ?? null;
}

/** The browser's own speech: the fallback when the Gemini voice cannot speak. */
function speakWithBrowser(text: string, lang: string, state: { speaking: boolean }): void {
  if (typeof window === 'undefined' || !window.speechSynthesis) { state.speaking = false; return; }
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = lang.startsWith('de') ? 'de-DE' : lang;
  const voice = browserVoice(lang);
  if (voice) utter.voice = voice;
  utter.onend = () => { state.speaking = false; };
  utter.onerror = () => { state.speaking = false; };
  window.speechSynthesis.speak(utter);
}

type Prefetched = { text: string; voice: Promise<string | null>; first: Promise<Blob | null> };
let prefetched: Prefetched | null = null;

/**
 * Warms the voice for `text` before anyone presses the button: asks for the
 * voice status and fetches only the first piece, so reading starts almost at
 * once. Does nothing for blank text and costs no request when the voice layer
 * is off. The result is kept for one `speakBriefing` call with the same text.
 */
export function prefetchBriefingSpeech(text: string): void {
  if (prefetched?.text === text) return;
  const first = speechPieces(text)[0];
  if (!first) { prefetched = null; return; }
  const voice = geminiVoice();
  const firstPiece = voice.then((v) => (v ? geminiPiece(v, first, new AbortController().signal) : null)).catch(() => null);
  prefetched = { text, voice, first: firstPiece };
}

/** Drops a warmed voice, for example when the card closes. */
export function clearBriefingSpeechPrefetch(): void {
  prefetched = null;
}

/** Speaks `text` and returns a handle that can stop it; `speaking` turns false when it is over. */
export function speakBriefing(text: string, lang: string = 'de-DE'): SpeechHandle {
  const state = { speaking: true, stopped: false };
  const abort = new AbortController();
  let audio: HTMLAudioElement | null = null;
  const setAudio = (a: HTMLAudioElement | null) => { audio = a; };

  void (async () => {
    const pieces = speechPieces(text);
    const warm = prefetched?.text === text ? prefetched : null;
    prefetched = null;
    const voice = pieces.length > 0 ? await (warm ? warm.voice : geminiVoice()) : null;
    let spoken = 0;
    if (voice) {
      try {
        const warmFirst = warm ? await warm.first : null;
        let next: Promise<Blob> | null = warmFirst ? Promise.resolve(warmFirst) : geminiPiece(voice, pieces[0]!, abort.signal);
        for (let i = 0; i < pieces.length && !state.stopped; i += 1) {
          const blob: Blob = await next!;
          next = i + 1 < pieces.length ? geminiPiece(voice, pieces[i + 1]!, abort.signal) : null;
          // An unhandled rejection of a piece fetched ahead must not escape when the reading stops early.
          next?.catch(() => undefined);
          if (state.stopped) break;
          await playBlob(blob, setAudio);
          spoken += 1;
        }
      } catch {
        // A piece failed (Gemini refused, did not read the whole piece, or playback broke): the browser's
        // speech reads everything not yet spoken, so the reading never stops silently half way.
        if (!state.stopped) {
          const rest = pieces.slice(spoken).join(' ');
          if (rest) { speakWithBrowser(rest, lang, state); return; }
        }
      }
      state.speaking = false;
      return;
    }
    if (!state.stopped) speakWithBrowser(text, lang, state);
  })();

  return {
    get speaking() { return state.speaking; },
    stop: () => {
      state.stopped = true;
      state.speaking = false;
      abort.abort();
      (audio as HTMLAudioElement | null)?.pause();
      if (typeof window !== 'undefined') window.speechSynthesis?.cancel();
    },
  };
}

/** Reading aloud is possible: by the Gemini voice through the daemon, or by the browser. */
export function speechSupported(): boolean {
  return typeof window !== 'undefined' && (typeof Audio !== 'undefined' || typeof window.speechSynthesis !== 'undefined');
}
