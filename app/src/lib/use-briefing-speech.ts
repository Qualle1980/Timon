'use client';

/**
 * Read-aloud of a briefing, shared by every place that shows one (the morning card, the archive
 * detail, the cockpit widget): the same short spoken text and the same Gemini voice as a chat
 * message's read-aloud button (`read-aloud.ts`).
 */
import { useEffect } from 'react';
import { markdownToSpeech } from '@/lib/read-aloud';
import { speechLabels, useReadAloud } from '@/lib/use-read-aloud';

export type BriefingSpeech = {
  /** Whether this browser can speak at all; the button is not shown when it cannot. */
  supported: boolean;
  /** Preparing or speaking: the button then offers to stop. */
  speaking: boolean;
  /** Waiting for the first sound. */
  loading: boolean;
  toggle: () => void;
  stop: () => void;
};

export function useBriefingSpeech(spoken: string): BriefingSpeech {
  const reader = useReadAloud();
  const { stop } = reader;
  // Another text (another briefing opened) or leaving the screen ends what is being read.
  useEffect(() => stop, [spoken, stop]);
  return {
    supported: reader.supported,
    speaking: reader.state !== 'idle',
    loading: reader.state === 'loading',
    toggle: () => reader.toggle(() => markdownToSpeech(spoken, speechLabels())),
    stop,
  };
}
