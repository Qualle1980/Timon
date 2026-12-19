'use client';

/**
 * The read-aloud state of one button. All buttons share one reading (`read-aloud.ts`): starting a
 * reading anywhere stops the one before, and only the button that started it shows it as running.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { t } from '@/lib/i18n';
import { regionalTag } from '@/lib/intl';
import { readAloudSupported, sharedReadAloud, subscribeReadAloud, type ReadAloudState, type SpeechLabels } from '@/lib/read-aloud';

/** The words the speech uses for what cannot be read out, in the interface language. */
export function speechLabels(): SpeechLabels {
  return { code: t('chatPage.speechCode'), table: t('chatPage.speechTable'), link: t('chatPage.speechLink') };
}

/** The button that started the current reading. */
let owner: symbol | null = null;

export type ReadAloudButton = {
  supported: boolean;
  state: ReadAloudState;
  /** Starts reading `text()` (speech text), or stops this button's reading. */
  toggle: (text: () => string) => void;
  stop: () => void;
};

export function useReadAloud(): ReadAloudButton {
  const me = useRef(Symbol('read-aloud'));
  const [, rerender] = useState(0);
  const hinted = useRef(false);

  useEffect(() => {
    const own = me.current;
    const off = subscribeReadAloud(() => {
      rerender((n) => n + 1);
      const reader = sharedReadAloud(regionalTag);
      // A quiet note, once per reading, that the browser voice took over.
      if (owner === own && reader.usedFallback && !hinted.current) {
        hinted.current = true;
        toast.message(t('chatPage.readAloudFallback'));
      }
    });
    return () => {
      off();
      if (owner === own) { owner = null; sharedReadAloud(regionalTag).stop(); }
    };
  }, []);

  const stop = useCallback(() => {
    if (owner === me.current) { owner = null; sharedReadAloud(regionalTag).stop(); }
  }, []);

  const toggle = useCallback((text: () => string) => {
    const reader = sharedReadAloud(regionalTag);
    if (owner === me.current && reader.state !== 'idle') { stop(); return; }
    const spoken = text();
    if (!spoken) return;
    hinted.current = false;
    owner = me.current;
    reader.start(spoken);
  }, [stop]);

  const reader = typeof window === 'undefined' ? null : sharedReadAloud(regionalTag);
  const mine = owner === me.current && reader !== null;
  return { supported: readAloudSupported(), state: mine ? reader.state : 'idle', toggle, stop };
}
