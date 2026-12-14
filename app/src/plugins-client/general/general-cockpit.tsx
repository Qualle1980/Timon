'use client';

import { useEffect } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import { t } from '@/lib/i18n';
import { generalRedirectHref } from '@/lib/board-project';

// The former P13 view, kept as it was and loaded only when asked for
// (docs/BUNDLE-SIZE.md).
const GeneralPage = dynamic(() => import('./general-page').then((m) => m.GeneralPage), { ssr: false });

/**
 * `/general` was the General's own board; the person talks to the General on
 * the cockpit now (the maintainer, 13/12/2026: no page of its own, as in the
 * original). The route stays so that an old link or a bookmark still lands,
 * on `/`. `?p13=1` still opens the former P13 page, which no menu links to.
 */
export function GeneralRedirect() {
  const router = useRouter();
  const params = useSearchParams();
  const p13 = params?.get('p13') === '1';
  const href = generalRedirectHref(params);
  useEffect(() => {
    if (!p13) router.replace(href);
  }, [p13, href, router]);
  if (p13) return <GeneralPage />;
  return <div className="p-7 text-sm text-muted-foreground">{t('common.loading')}</div>;
}
