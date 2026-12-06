import type { ClientRealtime } from './plugin-host/realtime';

/** Coalesce plan change batches into one reload per quiet window. */
export function subscribePlansChanged(realtime: ClientRealtime, reload: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = realtime.subscribe('plans.changed', () => {
    clearTimeout(timer);
    timer = setTimeout(reload, 150);
  });
  return () => {
    unsubscribe();
    clearTimeout(timer);
  };
}
