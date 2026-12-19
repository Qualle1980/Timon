'use client';

/**
 * "Read aloud" for a briefing shown anywhere but on the morning card (which has its own placement):
 * the same short spoken summary and the same voice path. Not shown where the browser cannot speak.
 */
import { useMemo, type ReactElement } from 'react';
import { Button } from '@/components/ui/button';
import { toDeleteItems, type Briefing } from '@/lib/briefing';
import { briefingSpokenSummary } from '@/lib/briefing-spoken';
import { t } from '@/lib/i18n';
import { useBriefingSpeech } from '@/lib/use-briefing-speech';

export function BriefingSpeakButton({ briefing, className }: { briefing: Briefing; className?: string }): ReactElement | null {
  const spoken = useMemo(() => briefingSpokenSummary(briefing.sections, toDeleteItems(briefing)), [briefing]);
  const speech = useBriefingSpeech(spoken);
  if (!speech.supported) return null;
  return (
    <Button type="button" variant="secondary" size="sm" className={className} onClick={speech.toggle} data-testid="briefing-speak">
      {speech.loading ? t('chatPage.readAloudLoading') : speech.speaking ? t('cockpit.briefing.morning.speakStop') : t('cockpit.briefing.morning.speak')}
    </Button>
  );
}
