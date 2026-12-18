/**
 * Read the morning briefing aloud with the browser Web Speech API.
 * Prefers a German voice when the UI language is German; no network, no dependency.
 */

export type SpeechHandle = {
  speaking: boolean;
  stop: () => void;
};

function pickVoice(lang: string): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !window.speechSynthesis) return null;
  const voices = window.speechSynthesis.getVoices();
  const wanted = lang.toLowerCase().startsWith('de') ? 'de' : lang.slice(0, 2).toLowerCase();
  return voices.find((v) => v.lang.toLowerCase().startsWith(wanted))
    ?? voices.find((v) => v.lang.toLowerCase().startsWith('de'))
    ?? voices[0]
    ?? null;
}

/** Speaks `text` and returns a handle that can stop it. Resolves when finished or stopped. */
export function speakBriefing(text: string, lang: string = 'de-DE'): SpeechHandle {
  if (typeof window === 'undefined' || !window.speechSynthesis) {
    return { speaking: false, stop: () => undefined };
  }
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = lang.startsWith('de') ? 'de-DE' : lang;
  const voice = pickVoice(lang);
  if (voice) utter.voice = voice;
  let speaking = true;
  utter.onend = () => { speaking = false; };
  utter.onerror = () => { speaking = false; };
  window.speechSynthesis.speak(utter);
  return {
    get speaking() { return speaking && window.speechSynthesis.speaking; },
    stop: () => {
      speaking = false;
      window.speechSynthesis.cancel();
    },
  };
}

export function speechSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined';
}
