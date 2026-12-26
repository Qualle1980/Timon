'use client';

import { Play, Square, X } from 'lucide-react';
import { t } from '@/lib/i18n';
import { markdownToSpeech } from '@/lib/read-aloud';
import { speechLabels, useReadAloud } from '@/lib/use-read-aloud';

/**
 * A spoken answer the person did not hear: the browser refused to play it, no
 * audio came, or the session was gone by then. Said in one line, with a button:
 * its click is the gesture a phone asks for before it plays anything.
 */
export function VoiceUnheard({ text, onClose }: { text: string; onClose: () => void }) {
  const reader = useReadAloud();
  const reading = reader.state !== 'idle';
  return (
    // `z-30`: the voice sphere below rises over its own anchor.
    <div role="status" className="relative z-30 mb-2 flex items-center gap-2 rounded-2xl bg-muted px-3 py-2 text-sm">
      <span className="min-w-0 flex-1">{t('gptLive.unheard')}</span>
      <button
        type="button"
        onClick={() => reader.toggle(() => markdownToSpeech(text, speechLabels()))}
        className="flex h-10 shrink-0 items-center gap-2 rounded-full bg-primary px-4 font-medium text-primary-foreground"
      >
        {reading ? <Square className="size-4" /> : <Play className="size-4" />}
        {reading ? t('chatPage.stopReading') : t('gptLive.play')}
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label={t('common.close')}
        title={t('common.close')}
        className="grid size-10 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-foreground/[0.07]"
      >
        <X className="size-4" />
      </button>
    </div>
  );
}
