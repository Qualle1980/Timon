/** The words the speech uses for what cannot be read out, in the interface language. */
import { t } from '@/lib/i18n';
import type { SpeechLabels } from '@/lib/read-aloud';

export function speechLabels(): SpeechLabels {
  return { code: t('chatPage.speechCode'), table: t('chatPage.speechTable'), link: t('chatPage.speechLink') };
}
