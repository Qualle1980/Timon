/**
 * The GPT-Live transport, shared by every voice surface: the WebRTC peer, the
 * microphone, the `oai-events` data channel and the SDP exchange through the
 * daemon (which holds the key). What a surface does with the events is its own
 * business: `useGptLive` delegates and relays, `useGeneralVoice` only forwards
 * the person's utterances.
 *
 * `close()` may come at any time, also in the middle of `connect()`: the
 * exchange then stops at its next step and `connect()` resolves `false`.
 */

import { getLocale, t } from '@/lib/i18n';
import { apiErrorMessage } from '@/lib/api-error';
import { settingsPath } from '@/lib/settings-path';

/** Past this, the session answer never came: better to say so than to hang. */
const ICE_TIMEOUT_MS = 10_000;

/** A chat message offered to GPT-Live as startup context. */
export type LiveHistoryMessage = { role: 'user' | 'assistant'; text: string };

/**
 * Why a voice session did not start. The settings cases keep this screen's
 * own sentences, which name where to fix them; any other code reads its
 * translated route error. The kebab-case codes are an older daemon's.
 */
export function sessionError(body: unknown, status: number): string {
  const code = body && typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
  if (code === 'gemini_live_disabled') return t('geminiLive.errorDisabled', { settingsPath: settingsPath('interface', 'voice') });
  if (code === 'gemini_live_no_key') return t('geminiLive.errorNoKey', { settingsPath: settingsPath('interface', 'voice') });
  if (code === 'gemini_live_bad_key') return t('geminiLive.errorBadKey');
  if (code === 'gemini_live_rate_limited') return t('geminiLive.errorRateLimited');
  if (code === 'gpt_live_disabled' || code === 'disabled') return t('gptLive.errorDisabled', { settingsPath: settingsPath('interface', 'voice') });
  if (code === 'gpt_live_no_key' || code === 'no-key') return t('gptLive.errorNoKey', { settingsPath: settingsPath('interface', 'voice') });
  if (code === 'gpt_live_bad_key' || code === 'bad-key') return t('gptLive.errorBadKey');
  if (code === 'gpt_live_rate_limited' || code === 'rate-limited') return t('gptLive.errorRateLimited');
  return t('gptLive.errorGeneric', { detail: apiErrorMessage(body, { status }) });
}

async function waitForIce(peer: RTCPeerConnection): Promise<void> {
  if (peer.iceGatheringState === 'complete') return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      peer.removeEventListener('icegatheringstatechange', onState);
      reject(new Error('ICE gathering timed out'));
    }, ICE_TIMEOUT_MS);
    function onState(): void {
      if (peer.iceGatheringState !== 'complete') return;
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', onState);
      resolve();
    }
    peer.addEventListener('icegatheringstatechange', onState);
  });
}

export type LiveTransportOptions = {
  /** `general`: the General's ear (and, with Gemini, its voice); `chat` by default. GPT-Live ignores it. */
  mode?: 'chat' | 'general';
  /** Appended to the daemon's own instructions, after the interface language. */
  instructions?: string;
  /** Read right before the session request, after the microphone permission and ICE: an answer given meanwhile is in. */
  history?: () => LiveHistoryMessage[];
  /** Every data channel message, raw. */
  onMessage: (raw: string) => void;
  /** The channel closed without `close()`: the session dropped. */
  onDropped: () => void;
  onMic?: (stream: MediaStream) => void;
  onRemote?: (stream: MediaStream) => void;
  /** GPT-Live's own voice stays silent (it is still received, for meters). */
  muted?: boolean;
  /** Reused across sessions, so the click that started the first one keeps unlocking playback. */
  audio?: HTMLAudioElement | null;
};

export class LiveTransport {
  private peer: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private mic: MediaStream | null = null;
  private audio: HTMLAudioElement | null = null;
  private seq = 0;
  private closed = false;

  get isClosed(): boolean {
    return this.closed;
  }

  get isOpen(): boolean {
    return !this.closed && this.channel?.readyState === 'open';
  }

  /** Opens the session. `false`: `close()` came first. Throws a message for the person. */
  async connect(opts: LiveTransportOptions): Promise<boolean> {
    const pc = new RTCPeerConnection();
    this.peer = pc;
    if (!opts.muted) {
      this.audio = opts.audio ?? new Audio();
      this.audio.autoplay = true;
    }
    pc.addEventListener('track', (event) => {
      const remote = new MediaStream([event.track]);
      opts.onRemote?.(remote);
      if (!this.audio || this.closed) return;
      this.audio.srcObject = remote;
      void this.audio.play().catch(() => { /* autoplay refused: the click that started us normally prevents it */ });
    });
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      throw new Error(t('gptLive.errorMic'));
    }
    if (this.closed) { this.close(); return false; }
    for (const track of this.mic.getAudioTracks()) pc.addTrack(track, this.mic);
    opts.onMic?.(this.mic);

    // The event channel must exist before the offer, or it is not negotiated.
    const dc = pc.createDataChannel('oai-events');
    this.channel = dc;
    dc.addEventListener('message', ({ data }) => { if (typeof data === 'string') opts.onMessage(data); });
    dc.addEventListener('close', () => {
      if (this.channel !== dc || this.closed) return;
      opts.onDropped();
    });

    await pc.setLocalDescription(await pc.createOffer());
    await waitForIce(pc);
    if (this.closed) return false;
    const sdp = pc.localDescription?.sdp;
    if (!sdp) throw new Error(t('gptLive.errorGeneric', { detail: 'no SDP offer' }));

    const language = `The user's interface language is ${getLocale()}.`;
    const res = await fetch('/api/ui/gpt-live/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sdp,
        instructions: opts.instructions ? `${language}\n\n${opts.instructions}` : language,
        history: opts.history?.() ?? [],
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { sdp?: unknown; code?: unknown };
    if (!res.ok || typeof body.sdp !== 'string') throw new Error(sessionError(body, res.status));
    // A close() during the exchange already tore the peer down.
    if (this.closed || this.peer !== pc) return false;
    await pc.setRemoteDescription({ type: 'answer', sdp: body.sdp });
    return true;
  }

  /** One client event; dropped while the channel is not open. */
  send(event: Record<string, unknown>): void {
    const dc = this.channel;
    if (this.closed || !dc || dc.readyState !== 'open') return;
    this.seq += 1;
    dc.send(JSON.stringify({ event_id: `timon_${this.seq}`, ...event }));
  }

  /** Pauses the microphone without ending the session (the device is speaking). */
  setMicEnabled(on: boolean): void {
    for (const track of this.mic?.getAudioTracks() ?? []) track.enabled = on;
  }

  /** Stops everything; safe to call twice and during `connect()`. */
  close(): void {
    this.closed = true;
    this.mic?.getTracks().forEach((track) => track.stop());
    this.mic = null;
    this.channel?.close();
    this.channel = null;
    this.peer?.close();
    this.peer = null;
    if (this.audio) this.audio.srcObject = null;
  }
}
