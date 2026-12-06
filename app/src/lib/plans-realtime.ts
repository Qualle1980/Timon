import type { ClientRealtime } from './plugin-host/realtime';

const PLANS_CHANGED = 'timon:plans-changed';

/** Fan out a plans reload to hooks that have no plugin realtime (e.g. Git stack). */
export function notifyPlansChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(PLANS_CHANGED));
}

/** Listen for plan changes announced by a realtime subscriber. */
export function onPlansChanged(reload: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const listener = () => { reload(); };
  window.addEventListener(PLANS_CHANGED, listener);
  return () => window.removeEventListener(PLANS_CHANGED, listener);
}

/** Coalesce plan change batches into one reload per quiet window. */
export function subscribePlansChanged(realtime: ClientRealtime, reload: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = realtime.subscribe('plans.changed', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      notifyPlansChanged();
      reload();
    }, 150);
  });
  return () => {
    unsubscribe();
    clearTimeout(timer);
  };
}
