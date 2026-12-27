/**
 * Whether the assistant beside Timon is writing in this conversation. The daemon names it on the
 * global stream, which an ended conversation keeps hearing; a window opened meanwhile asks once.
 * The daemon gives the time left rather than an hour, so a phone's clock does not matter.
 */
import { useEffect, useState } from 'react';
import { sseOn } from '@/lib/sse-stream';

export function useAssistantWriting(missionId: string | null, offered: boolean): boolean {
  const [writing, setWriting] = useState(false);
  useEffect(() => {
    setWriting(false);
    if (!missionId || !offered) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let heard = false;
    let closed = false;
    const show = (left: unknown) => {
      if (closed) return;
      clearTimeout(timer);
      const ms = typeof left === 'number' && left > 0 ? left : 0;
      setWriting(ms > 0);
      if (ms > 0) timer = setTimeout(() => setWriting(false), ms);
    };
    const off = sseOn('assistant_writing', (ev) => {
      try {
        const frame = JSON.parse(String(ev.data)) as { missionId?: unknown; leftMs?: unknown } | null;
        if (frame?.missionId !== missionId) return;
        heard = true;
        show(frame.leftMs);
      } catch { /* not a frame of ours */ }
    });
    fetch(`/api/ui/missions/${encodeURIComponent(missionId)}/writing`)
      .then(async (res) => (res.ok ? (await res.json() as { left_ms?: unknown }) : null))
      // What the stream said meanwhile is newer.
      .then((state) => { if (!heard) show(state?.left_ms); })
      .catch(() => { /* the next frame tells */ });
    return () => { closed = true; clearTimeout(timer); off(); };
  }, [missionId, offered]);
  return writing;
}
