/**
 * Which voice carries the spoken conversation, and the transport surface both
 * voices share. Gemini Live is the default (the owner's decision, 2026-11-29);
 * GPT-Live runs only when its own setting (`TIMON_VOICE_USE_GPT_LIVE`) selects
 * it. The hooks talk to either through `VoiceTransport` and the same
 * normalized events, so the chat and the General's screen do not care which.
 */

import { GeminiLiveTransport } from './gemini-transport';
import { LiveTransport, type LiveTransportOptions } from './transport';

export type VoiceProvider = 'gemini' | 'gpt-live';

/** What a voice surface needs from a transport: `LiveTransport` and `GeminiLiveTransport` both have it. */
export interface VoiceTransport {
  readonly isOpen: boolean;
  readonly isClosed: boolean;
  connect(opts: LiveTransportOptions): Promise<boolean>;
  send(event: Record<string, unknown>): void;
  setMicEnabled(on: boolean): void;
  close(): void;
}

export type ProviderStatus = { enabled: boolean; hasKey: boolean; secretName: string; model: string };

/** Gemini by default; GPT-Live only when selected. Null when the chosen voice cannot run: no silent fallback. */
export function pickVoiceProvider(
  gemini: ProviderStatus | null,
  gptLive: (ProviderStatus & { preferred?: boolean }) | null,
): VoiceProvider | null {
  const usable = (status: ProviderStatus | null): boolean => !!status?.enabled && status.hasKey;
  if (gptLive?.preferred) return usable(gptLive) ? 'gpt-live' : null;
  return usable(gemini) ? 'gemini' : null;
}

export function createVoiceTransport(provider: VoiceProvider): VoiceTransport {
  return provider === 'gpt-live' ? new LiveTransport() : new GeminiLiveTransport();
}
