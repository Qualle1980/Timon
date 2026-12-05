'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import { chatHref } from '@/lib/chat-island-params';
import type { GeneralSlotOffer } from '@/lib/places';
import { refreshPlaces } from '@/lib/places-store';

/**
 * Said above the composer when a message to the General was refused because its own slot is
 * held by another conversation (Ahmad, 05/12/2026): an idle one is ended in one click and the
 * message goes again; one that works or waits on its workers is only named, with a way to it.
 * Ending goes through the mission's own stop (`DELETE /api/missions/:id`).
 */
export function GeneralSlotOfferBar({ offer, onRetry, onDismiss }: {
  offer: GeneralSlotOffer;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const holder = offer.holder;
  const endAndRetry = async () => {
    setBusy(true);
    try {
      const r = await fetch(`/api/ui/missions/${encodeURIComponent(holder.id)}`, { method: 'DELETE' });
      // Gone already is as good as ended: the slot is what matters.
      if (r.ok || r.status === 404) {
        onDismiss();
        onRetry();
      }
    } finally {
      setBusy(false);
      void refreshPlaces();
    }
  };
  const text = offer.kind === 'end_and_retry'
    ? t('cockpit.places.offer.endAndRetry')
    : offer.working ? t('cockpit.places.offer.busyWorking') : t('cockpit.places.offer.busyWaiting');
  return (
    <div role="alert" className="mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-amber-500/15 px-3 py-2 text-sm">
      <span className="min-w-0 flex-1">{text}</span>
      {offer.kind === 'end_and_retry' ? (
        <Button size="sm" disabled={busy} onClick={() => { void endAndRetry(); }}>{t('cockpit.places.offer.endAndRetryAction')}</Button>
      ) : (
        <Button size="sm" variant="secondary" onClick={() => router.push(chatHref(holder.agent, holder.id))}>{t('cockpit.places.offer.open')}</Button>
      )}
      <Button size="sm" variant="ghost" onClick={onDismiss}>{t('cockpit.places.offer.dismiss')}</Button>
    </div>
  );
}
