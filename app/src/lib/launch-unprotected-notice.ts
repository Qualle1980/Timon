/**
 * P16a "Entscheidung Uebergang": the sentence rendered in the thread for a
 * persisted `launch_unprotected` event, an unattended run that started
 * without a fence (Windows, `TIMON_WINDOWS_UNATTENDED=warn`). The daemon's
 * reason comes in English, like `timon doctor`; the frame is translated.
 *
 * A pure module, like `turn-interrupted-notice.ts`: a test locks it.
 */
import { t as i18n } from './i18n';

/** Payload of the `launch_unprotected` event (orchestrator/src/launch-unprotected.ts). */
export type LaunchUnprotectedPayload = { label?: unknown; reason?: unknown };

export function launchUnprotectedNotice(p: LaunchUnprotectedPayload): string {
  const frame = i18n('chatPage.launchUnprotected');
  // The label is already in the frame: the reason goes on without it.
  const reason = typeof p.reason === 'string' ? p.reason.trim().replace(/^UNGESCHUETZT:\s*/, '') : '';
  return reason ? `${frame} — ${reason}` : frame;
}
