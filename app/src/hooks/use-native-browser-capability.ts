'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiErrorMessageOrNull } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { nativeBrowserRequest } from '@/lib/native-browser';

/** Whether this daemon offers the native browser; asked again by `retry`. */
export function useNativeBrowserCapability(): { available: boolean; error: string | null; retry: () => void } {
  const [provider, setProvider] = useState<'checking' | 'native'>('checking');
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void nativeBrowserRequest<{ available: boolean; reason?: string; refusal?: unknown }>('capabilities', undefined, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        if (value.available) setProvider('native');
        // The coded refusal says who should run the browser here (the app, or a server's browser host) in the reader's language.
        else { setProvider('checking'); setError(apiErrorMessageOrNull(value.refusal) || value.reason || t('browserPanel.native.unavailable')); }
      })
      .catch((err) => { if (!controller.signal.aborted) setError((err as Error).message); });
    return () => controller.abort();
  }, [attempt]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { available: provider === 'native', error, retry };
}
