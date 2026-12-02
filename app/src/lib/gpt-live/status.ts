'use client';

import { useCallback, useEffect, useState } from 'react';

import { pickVoiceProvider, type VoiceProvider } from './voice-provider';

/** `preferred`: the voice conversation runs on GPT-Live instead of Gemini Live. */
export type GptLiveStatus = { enabled: boolean; hasKey: boolean; secretName: string; model: string; preferred?: boolean };
/** `voice`: the chosen prebuilt voice, null for Google's default. Older daemons send neither field. */
export type GeminiLiveStatus = { enabled: boolean; hasKey: boolean; secretName: string; model: string; voice?: string | null; voices?: string[] };

/** Fired after Settings changes a flag or a key of either voice, so the
 *  composer's button appears or leaves without a reload. */
export const GPT_LIVE_CHANGED = 'timon:gpt-live-changed';

export function notifyGptLiveChanged(): void {
  window.dispatchEvent(new Event(GPT_LIVE_CHANGED));
}

/** `null` while loading, and also when the module is off or the caller has no
 *  access: in every one of those cases there is nothing to show. */
export async function fetchGptLiveStatus(): Promise<GptLiveStatus | null> {
  try {
    const res = await fetch('/api/ui/gpt-live/status', { cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as GptLiveStatus;
  } catch {
    return null;
  }
}

export function useGptLiveStatus(): { status: GptLiveStatus | null; refresh: () => Promise<void> } {
  const [status, setStatus] = useState<GptLiveStatus | null>(null);
  const refresh = useCallback(async () => { setStatus(await fetchGptLiveStatus()); }, []);
  useEffect(() => {
    void refresh();
    const onChange = () => { void refresh(); };
    window.addEventListener(GPT_LIVE_CHANGED, onChange);
    return () => window.removeEventListener(GPT_LIVE_CHANGED, onChange);
  }, [refresh]);
  return { status, refresh };
}

/** Same as `fetchGptLiveStatus`, for `@timon/gemini-live`. */
export async function fetchGeminiLiveStatus(): Promise<GeminiLiveStatus | null> {
  try {
    const res = await fetch('/api/ui/gemini-live/status', { cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as GeminiLiveStatus;
  } catch {
    return null;
  }
}

export function useGeminiLiveStatus(): { status: GeminiLiveStatus | null; refresh: () => Promise<void> } {
  const [status, setStatus] = useState<GeminiLiveStatus | null>(null);
  const refresh = useCallback(async () => { setStatus(await fetchGeminiLiveStatus()); }, []);
  useEffect(() => {
    void refresh();
    const onChange = () => { void refresh(); };
    window.addEventListener(GPT_LIVE_CHANGED, onChange);
    return () => window.removeEventListener(GPT_LIVE_CHANGED, onChange);
  }, [refresh]);
  return { status, refresh };
}

/** The voice that carries the conversation right now, or null when none can run. */
export function useVoiceProvider(): VoiceProvider | null {
  const { status: gemini } = useGeminiLiveStatus();
  const { status: gptLive } = useGptLiveStatus();
  return pickVoiceProvider(gemini, gptLive);
}
