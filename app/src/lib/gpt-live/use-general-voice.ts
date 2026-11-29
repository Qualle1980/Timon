'use client';

/**
 * The General's voice adapter (P13 design 11.1). It shares only the transport
 * with `useGptLive` (WebRTC session, microphone): no delegation, no `inform`,
 * nothing GPT-Live would put in its own words.
 *
 * - Each finished utterance goes through `deliver`, the same `submit` path
 *   with idempotency key as the typed chat, retried with the same key until
 *   a receipt is known (`general-voice.ts`).
 * - The voice's own speech is muted and its delegations ignored; the session
 *   is told never to answer.
 * - The General's answers and plan briefs are read word for word: by Gemini
 *   Live's voice when it carries the session (the default), otherwise by the
 *   device itself (`speechSynthesis`). The microphone pauses meanwhile, so
 *   the voice does not hear itself.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { getLocale, t } from '@/lib/i18n';
import { newIdemKey } from '@/lib/general-view';
import { machineSessionStorage } from '@/lib/machines/machine-storage';
import {
  GENERAL_VOICE_INSTRUCTIONS, GeneralVoiceCore, LEGACY_VOICE_STORAGE_KEY, VerbatimReader, voiceStorageKey,
  type DeliverResult, type DeviceVoice, type GeneralBrief, type ReadItem, type VoiceStore, type VoiceUtterance,
} from './general-voice';
import { GeminiLiveTransport } from './gemini-transport';
import { createVoiceTransport, type VoiceProvider, type VoiceTransport } from './voice-provider';
import type { GptLiveState } from './use-gpt-live';

const TICK_MS = 300;
/** `session.close` lets the session settle; not forever. */
const CLOSE_TIMEOUT_MS = 5000;

/** The tab's outbox of one person (p13s7codex3 H1); none before the daemon named the person. */
function sessionStore(personId: string | null): VoiceStore | undefined {
  const key = voiceStorageKey(personId);
  if (!key) return undefined;
  return {
    read() {
      try { return machineSessionStorage()?.getItem(key) ?? null; } catch { return null; }
    },
    write(value) {
      try {
        const storage = machineSessionStorage();
        if (value === null) storage?.removeItem(key);
        else storage?.setItem(key, value);
      } catch {
        // Storage blocked: delivery still works for this visit.
      }
    },
  };
}

const speechApi = (): SpeechSynthesis | null =>
  typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined'
    ? window.speechSynthesis : null;

/** The device's speech synthesis. A failed utterance marks it unavailable: the text is then only shown. */
function browserVoice(onFailed: () => void): DeviceVoice {
  let failed = false;
  const api = speechApi;
  return {
    get available() { return !failed && api() !== null; },
    speak(chunks, done) {
      const synth = api();
      if (!synth || chunks.length === 0) { done(); return; }
      let left = chunks.length;
      let over = false;
      const finish = (): void => { if (!over) { over = true; done(); } };
      for (const chunk of chunks) {
        const utterance = new SpeechSynthesisUtterance(chunk);
        utterance.lang = getLocale();
        utterance.onend = () => { left -= 1; if (left === 0) finish(); };
        utterance.onerror = (event) => {
          // Cancelled by us or interrupted by a newer text: not a broken voice.
          if (event.error !== 'canceled' && event.error !== 'interrupted') { failed = true; onFailed(); }
          finish();
        };
        synth.speak(utterance);
      }
    },
    cancel() {
      api()?.cancel();
    },
  };
}

/**
 * Gemini's voice while its session is open, the device's otherwise: a read-out
 * started on one is also cancelled on it.
 */
function liveFirstVoice(live: () => GeminiLiveTransport | null, device: DeviceVoice): DeviceVoice {
  return {
    get available() { return (live()?.isOpen ?? false) || device.available; },
    speak(chunks, done) {
      const gemini = live();
      if (gemini?.isOpen) gemini.speak(chunks.join(' '), done);
      else device.speak(chunks, done);
    },
    cancel() {
      live()?.cancelSpeech();
      device.cancel();
    },
  };
}

export function useGeneralVoice(opts: {
  /** The page's `submit` with this key and surface `voice`, for `personId` (the person who spoke it). */
  deliver: (utterance: VoiceUtterance, personId: string) => Promise<DeliverResult>;
  /** A new (or restored) utterance to show in the chat. */
  onUtterance: (utterance: VoiceUtterance) => void;
  /**
   * False while the page cannot show the Stop button (off or access notice, chat hidden):
   * a running session ends at once and none starts (p13s7codex2 H1). Default true.
   */
  enabled?: boolean;
  /**
   * The person the daemon's state named (p13s7codex3 H1/H2). Null until then: nothing is restored,
   * sent or started. Another person: the session ends, the outbox and reader start anew for them,
   * and what the previous person said stays in their own outbox, never sent under this session.
   */
  personId: string | null;
  /** Read when a session starts; Gemini Live when absent. */
  provider?: VoiceProvider;
}): {
  state: GptLiveState;
  error: string;
  /** The person's words not sent yet. */
  hearing: string;
  /** Utterances still waiting for their receipt. */
  pending: number;
  reading: ReadItem | null;
  /** The last text taken up, for display when reading is not possible. */
  last: ReadItem | null;
  canRead: boolean;
  /** The words the device says for an item. */
  spokenText: (item: ReadItem) => string;
  start: () => Promise<void>;
  stop: () => void;
  readBrief: (brief: GeneralBrief) => void;
  readAnswer: (key: string, text: string) => void;
  skipAnswers: (keys: string[]) => void;
  stopReading: () => void;
} {
  const [state, setState] = useState<GptLiveState>('idle');
  const [error, setError] = useState('');
  const [, setRevision] = useState(0);
  // Without the API no error ever comes: the text fallback must show from the start (p13s7codex2 M6).
  const [canRead, setCanRead] = useState(() => speechApi() !== null);
  const callbacks = useRef(opts);
  callbacks.current = opts;
  const transport = useRef<VoiceTransport | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const active = useRef(false);
  const refresh = useCallback(() => setRevision((n) => n + 1), []);
  const personId = opts.personId;
  const personRef = useRef(personId);
  personRef.current = personId;

  const parts = useMemo(() => {
    // A core belongs to one person: once the page names another, it neither sends nor shows anything
    // (its pending words stay in that person's outbox for their next visit).
    const mine = (): boolean => personId !== null && personRef.current === personId;
    const core = new GeneralVoiceCore({
      deliver: (u) => (mine() ? callbacks.current.deliver(u, personId!) : Promise.resolve<DeliverResult>('retry')),
      onUtterance: (u) => { if (mine()) callbacks.current.onUtterance(u); },
      onChange: () => {
        // The person talking holds back any reading; it starts once they pause.
        reader.setHeld(core.hearing !== '');
        refresh();
      },
      store: sessionStore(personId),
      newKey: () => newIdemKey('voice'),
    });
    const reader: VerbatimReader = new VerbatimReader({
      voice: liveFirstVoice(
        () => (transport.current instanceof GeminiLiveTransport ? transport.current : null),
        browserVoice(() => setCanRead(false)),
      ),
      versionPrefix: (version) => t('generalPage.voice.versionPrefix', { version }),
      codeNote: t('generalPage.voice.codeInApp'),
      onChange: () => {
        const busy = reader.reading !== null;
        // After Stop the microphone stays off, whatever the reader does (p13s7codex2 M5).
        transport.current?.setMicEnabled(active.current && !busy);
        core.setPaused(busy);
        refresh();
      },
    });
    return { core, reader };
  }, [refresh, personId]);
  const { core, reader } = parts;

  // Unconfirmed utterances of an earlier visit go out again, with their keys; retries need the clock even without a session.
  // Only once the daemon named the person, and only that person's (p13s7codex3 H1).
  useEffect(() => {
    if (!personId) return;
    try { machineSessionStorage()?.removeItem(LEGACY_VOICE_STORAGE_KEY); } catch { /* storage blocked */ }
    core.restore();
    const timer = setInterval(() => core.tick(), TICK_MS);
    return () => clearInterval(timer);
  }, [core, personId]);

  const cleanup = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
    active.current = false;
    transport.current?.setMicEnabled(false);
    core.close();
    reader.stop();
    transport.current?.close();
    transport.current = null;
    setState('idle');
  }, [core, reader]);

  const enabled = (opts.enabled ?? true) && personId !== null;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const start = useCallback(async () => {
    if (transport.current || !enabledRef.current) return;
    setError('');
    setState('connecting');
    active.current = true;
    core.open();
    const provider = callbacks.current.provider ?? 'gemini';
    const live = createVoiceTransport(provider);
    transport.current = live;
    try {
      const opened = await live.connect({
        // Gemini's General setup is the daemon's own (`mode`); GPT-Live is told here.
        instructions: provider === 'gpt-live' ? GENERAL_VOICE_INSTRUCTIONS : undefined,
        mode: 'general',
        muted: true,
        onMessage: (raw) => {
          if (transport.current !== live) return;
          const signal = core.message(raw);
          if (signal === 'started') setState('live');
          else if (signal === 'closed') cleanup();
          else if (signal === 'error') console.warn('[general-voice] session error event');
        },
        onDropped: () => {
          if (transport.current !== live) return;
          setError(t('gptLive.errorDropped'));
          cleanup();
        },
      });
      if (!opened || transport.current !== live) return;
      live.setMicEnabled(active.current && reader.reading === null);
    } catch (e) {
      if (transport.current !== live) return;
      setError((e as Error).message);
      cleanup();
    }
  }, [cleanup, core, reader]);

  const stop = useCallback(() => {
    // Muted on the click; what was said so far goes out, anything heard later is dropped.
    active.current = false;
    transport.current?.setMicEnabled(false);
    core.close();
    reader.stop();
    const live = transport.current;
    if (!live?.isOpen) { cleanup(); return; }
    setState('closing');
    live.send({ type: 'session.close' });
    closeTimer.current = setTimeout(cleanup, CLOSE_TIMEOUT_MS);
  }, [cleanup, core, reader]);

  // Leaving the page must not leave a billed session (or a voice) running behind it.
  useEffect(() => () => cleanup(), [cleanup]);

  // No Stop button on screen: no session either.
  useEffect(() => {
    if (!enabled && (transport.current || active.current)) cleanup();
  }, [enabled, cleanup]);

  const readBrief = useCallback((brief: GeneralBrief) => {
    if (active.current) reader.brief(brief);
  }, [reader]);
  const readAnswer = useCallback((key: string, text: string) => {
    if (active.current) reader.answer(key, text);
  }, [reader]);
  const skipAnswers = useCallback((keys: string[]) => reader.skip(keys), [reader]);
  const stopReading = useCallback(() => reader.stop(), [reader]);
  const spokenText = useCallback((item: ReadItem) => reader.spokenText(item), [reader]);

  return {
    state, error, hearing: core.hearing, pending: core.pending, reading: reader.reading, last: reader.last,
    // Gemini reads aloud even on a device without speech synthesis.
    canRead: canRead || (state === 'live' && transport.current instanceof GeminiLiveTransport),
    spokenText, start, stop, readBrief, readAnswer, skipAnswers, stopReading,
  };
}
