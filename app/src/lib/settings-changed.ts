/**
 * Tells open views that a setting was saved (ring menu, Settings dialog, another
 * tab). Same pattern as `agents-changed.ts`: a same-document event, plus a
 * BroadcastChannel so a second tab refreshes without polling.
 */

export const SETTINGS_CHANGED_EVENT = 'timon:settings-changed';

const CHANNEL = 'timon-settings';

/** Distinguishes this document's posts so the BroadcastChannel does not double-fire here. */
const CLIENT_ID = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
  ? crypto.randomUUID()
  : `tab-${Math.random().toString(36).slice(2)}`;

export type SettingsChangedDetail = {
  /** The setting key that changed, or null when several / unknown. */
  key: string | null;
};

type ChannelPayload = SettingsChangedDetail & { origin: string };

function detailOf(key: string | null | undefined): SettingsChangedDetail {
  return { key: key ?? null };
}

/** Same-document listeners, and other tabs via BroadcastChannel. */
export function announceSettingsChanged(key?: string | null): void {
  if (typeof window === 'undefined') return;
  const detail = detailOf(key);
  window.dispatchEvent(new CustomEvent(SETTINGS_CHANGED_EVENT, { detail }));
  try {
    const Channel = globalThis.BroadcastChannel;
    if (!Channel) return;
    const channel = new Channel(CHANNEL);
    const payload: ChannelPayload = { ...detail, origin: CLIENT_ID };
    channel.postMessage(payload);
    channel.close();
  } catch {
    /* no BroadcastChannel (jsdom, private mode): the same-document event still runs */
  }
}

/**
 * Calls `listener` when a setting is announced here or in another tab.
 * Returns the unsubscribe.
 */
export function onSettingsChanged(listener: (key: string | null) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onLocal = (event: Event) => {
    const detail = (event as CustomEvent<SettingsChangedDetail>).detail;
    listener(detail?.key ?? null);
  };
  window.addEventListener(SETTINGS_CHANGED_EVENT, onLocal);

  let channel: BroadcastChannel | null = null;
  try {
    const Channel = globalThis.BroadcastChannel;
    if (Channel) {
      channel = new Channel(CHANNEL);
      channel.onmessage = (event: MessageEvent<ChannelPayload>) => {
        const data = event?.data;
        if (!data || typeof data !== 'object') return;
        // This document already handled the CustomEvent.
        if (data.origin === CLIENT_ID) return;
        listener(data.key ?? null);
      };
    }
  } catch {
    channel = null;
  }

  return () => {
    window.removeEventListener(SETTINGS_CHANGED_EVENT, onLocal);
    channel?.close();
  };
}
