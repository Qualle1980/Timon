'use client';

/**
 * Read-aloud of a briefing, shared by every place that shows one (the morning card, the archive
 * detail, the cockpit widget): the same short spoken text, the same voice path
 * (`briefing-speech.ts`), warmed up while the text is on screen so "Read aloud" starts at once.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { clearBriefingSpeechPrefetch, prefetchBriefingSpeech, speakBriefing, speechSupported, type SpeechHandle } from '@/lib/briefing-speech';
import { getLocale } from '@/lib/i18n';

export type BriefingSpeech = {
  /** Whether this browser can speak at all; the button is not shown when it cannot. */
  supported: boolean;
  speaking: boolean;
  toggle: () => void;
  stop: () => void;
};

/**
 * `prefetch` warms the voice while the text is on screen. Only the morning card does: it is shown
 * once a day to be read aloud. The archive and the always-mounted cockpit widget fetch the voice on
 * the click, so a visit to the cockpit never spends a voice call nobody asked for.
 */
export function useBriefingSpeech(spoken: string, { prefetch = false }: { prefetch?: boolean } = {}): BriefingSpeech {
  const [speaking, setSpeaking] = useState(false);
  const handleRef = useRef<SpeechHandle | null>(null);
  const tickRef = useRef<number | null>(null);

  const stop = useCallback(() => {
    if (tickRef.current !== null) { window.clearInterval(tickRef.current); tickRef.current = null; }
    handleRef.current?.stop();
    handleRef.current = null;
    setSpeaking(false);
  }, []);

  // Another text (another briefing opened) or leaving the screen ends what is being read.
  useEffect(() => stop, [spoken, stop]);

  useEffect(() => {
    if (!prefetch || !spoken || !speechSupported()) return undefined;
    prefetchBriefingSpeech(spoken);
    return () => { clearBriefingSpeechPrefetch(); };
  }, [spoken, prefetch]);

  const toggle = useCallback(() => {
    if (handleRef.current) { stop(); return; }
    if (!spoken || !speechSupported()) return;
    const locale = getLocale();
    const lang = locale.toLowerCase().startsWith('de') ? 'de-DE' : locale;
    const handle = speakBriefing(spoken, lang);
    handleRef.current = handle;
    setSpeaking(true);
    tickRef.current = window.setInterval(() => {
      if (!handle.speaking) stop();
    }, 400);
  }, [spoken, stop]);

  return { supported: speechSupported(), speaking, toggle, stop };
}
