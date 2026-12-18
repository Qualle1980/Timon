/**
 * Read the briefing aloud the same way a chat message is read: the browser's
 * own voice, the whole text in one utterance, in the interface's language.
 *
 * Live test 2026-12-18: the Gemini Live voice used before is a conversation
 * model, not a reader. Given "Guten Morgen, Boss. …" it answered the greeting
 * and stopped, twice, while the chat's read-aloud button read whole messages.
 * One path for every read-aloud: what works in the chat works here.
 */

export type SpeechHandle = {
  speaking: boolean;
  stop: () => void;
};

/**
 * The utterance being spoken. Kept at module level, as the chat keeps it in a
 * ref: an utterance only referenced by the speech queue can be garbage
 * collected in Chromium, and then its end event never fires.
 */
let current: SpeechSynthesisUtterance | null = null;

/** Speaks `text` and returns a handle that can stop it; `speaking` turns false when it is over. */
export function speakBriefing(text: string, lang: string = 'de-DE'): SpeechHandle {
  const state = { speaking: false };
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined;
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!synth || !clean) return { get speaking() { return false; }, stop: () => undefined };

  const next = new SpeechSynthesisUtterance(clean);
  next.lang = lang;
  const done = () => {
    if (current === next) current = null;
    state.speaking = false;
  };
  next.onend = done;
  next.onerror = done;
  synth.cancel();
  current = next;
  state.speaking = true;
  synth.speak(next);

  return {
    get speaking() { return state.speaking; },
    stop: () => {
      state.speaking = false;
      if (current === next) {
        current = null;
        synth.cancel();
      }
    },
  };
}

/** Reading aloud is possible in this browser. */
export function speechSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined';
}
