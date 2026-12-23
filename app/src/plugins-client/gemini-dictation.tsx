'use client';

import type { ReactElement } from 'react';

import { GEMINI_LIVE_WS_URL } from '@/lib/gpt-live/gemini-transport';
import { fetchGeminiLiveStatus, GPT_LIVE_CHANGED } from '@/lib/gpt-live/status';
import { t } from '@/lib/i18n';
import { createGeminiDictationEngine, GEMINI_DICTATION_ENGINE_ID } from './gemini-dictation/engine';
import { readDictationToken } from './gemini-dictation/token';
import type { BundledClientPlugin } from './types';

/** What a person should know before choosing it: Google's terms differ with the key's plan. */
function GeminiDictationPanel(): ReactElement {
  return <p className="px-4 text-[12px] leading-snug text-muted-foreground">{t('dictation.gemini.panel')}</p>;
}

/**
 * Dictation through Google Gemini, an occupant of `dictation.engine` beside
 * the desktop's own engine and after it: nobody's voice starts going to Google
 * because this module is on. It is chosen in Settings, and asks before the
 * first word (`lib/dictation/consent.ts`).
 */
export const geminiDictationClient: BundledClientPlugin = {
  module: '@timon/gemini-live',
  permissions: ['dictation:engine'],
  apply(ctx) {
    const register = () => ctx.register(
      {
        slot: 'dictation.engine',
        key: GEMINI_DICTATION_ENGINE_ID,
        dictation: createGeminiDictationEngine({
          label: () => t('dictation.gemini.label'),
          status: fetchGeminiLiveStatus,
          token: readDictationToken,
          socket: (token) => new WebSocket(`${GEMINI_LIVE_WS_URL}?access_token=${encodeURIComponent(token)}`),
        }),
      },
      GeminiDictationPanel,
    );
    let dispose = register();
    // The engine store remembers what an engine last said of itself: after the
    // key or the switch changed in Settings, a new one is asked again.
    const renew = () => { dispose(); dispose = register(); };
    window.addEventListener(GPT_LIVE_CHANGED, renew);
    ctx.onDispose(() => {
      window.removeEventListener(GPT_LIVE_CHANGED, renew);
      dispose();
    });
  },
};
