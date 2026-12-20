'use client';

/**
 * "Pictures for <film>: 10 of 15, last looked at 08:14" under the cockpit's head
 * while the video studio waits for start pictures: the person sees that the
 * replies arrive without the General being woken for each of them. Nothing is
 * shown without an order.
 */
import { useEffect, useState } from 'react';
import { formatTime } from '@/lib/intl';
import { t } from '@/lib/i18n';
import { pictureOrderKey, pictureOrdersOf, type PictureOrder } from '@/lib/picture-orders';

const REFRESH_MS = 30_000;

export function BoardPictureOrders() {
  const [orders, setOrders] = useState<PictureOrder[]>([]);
  useEffect(() => {
    let alive = true;
    async function refresh() {
      if (document.visibilityState === 'hidden') return;
      try {
        const res = await fetch('/api/ui/video-factory/picture-orders', { cache: 'no-store' });
        if (alive && res.ok) setOrders(pictureOrdersOf(await res.json()));
      } catch { /* keep the last line */ }
    }
    const onVisible = () => { void refresh(); };
    void refresh();
    const poll = setInterval(() => { void refresh(); }, REFRESH_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => { alive = false; clearInterval(poll); document.removeEventListener('visibilitychange', onVisible); };
  }, []);
  if (orders.length === 0) return null;
  return (
    <ul className="shrink-0 space-y-1 px-2 pt-2 text-sm md:px-3" role="status" aria-live="polite" data-board-pictures="">
      {orders.map((order) => {
        const alarm = order.state !== 'waiting' && order.state !== 'complete';
        return (
          <li key={order.name} className="flex min-w-0 items-center gap-2" data-board-pictures-state={order.state}>
            <span aria-hidden className={`size-2 shrink-0 rounded-full ${alarm ? 'bg-destructive' : 'bg-primary'}`} />
            <span className="min-w-0 truncate text-foreground">
              {t(pictureOrderKey(order), { name: order.name, got: order.got, of: order.of, time: order.looked_at === null ? '' : formatTime(order.looked_at) })}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
